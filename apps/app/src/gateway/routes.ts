import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { matchGatewayRoute } from '@harness/shared';
import type { GatewayRoute, SessionStatus } from '@harness/shared';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import type { AppContext } from '../context.ts';
import { describeExceeded } from '../services/budget.ts';
import { errorMessage } from '../services/ollama.ts';
import { estimateInputTokens } from './count-tokens.ts';
import { BUDGET_EXCEEDED_PREFIX, NO_RETRY, sendAnthropicError } from './errors.ts';
import { callUpstream, clientHeaders, ollamaDispatcher, upstreamHeaders, upstreamUrl, withOllamaModel } from './forward.ts';
import { MOCK_USAGE, formatSse, mockMessage, mockStreamEvents } from './mock-provider.ts';
import { extractToken, findSessionByToken } from './session-auth.ts';
import type { GatewaySession } from './session-auth.ts';
import { createUsageMeter, meterBody } from './usage.ts';
import type { MeteredUsage } from './usage.ts';

/** What the mock provider needs from a request. Real providers validate their own. */
const MessagesBody = z.looseObject({
  model: z.string().min(1),
  messages: z.array(z.unknown()),
  max_tokens: z.number().int().positive(),
  stream: z.boolean().optional(),
});

/** A session's token works while the session is working, waits for a card or is idle between turns. */
const SERVED_STATUSES: readonly SessionStatus[] = ['running', 'waiting', 'idle'];

/** Ollama answers one of these when it has no count_tokens. */
const NOT_SUPPORTED = new Set([404, 405, 501]);

type GatewayCall = { session: GatewaySession; route: GatewayRoute };

declare module 'fastify' {
  interface FastifyRequest {
    gatewayCall?: GatewayCall;
  }
}

/**
 * Model Gateway on the internal port (DESIGN.md "Model Gateway"). Each request passes, in
 * this order: session token, auth mode, allowlist, budget (POST /v1/messages only), provider.
 */
export async function gatewayRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  // Bodies stay the bytes the client sent: the anthropic provider forwards them unchanged.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  // A stream can run for minutes. On shutdown it is cut, so that its usage is still recorded.
  const inFlight = new Set<AbortController>();
  app.addHook('preClose', async () => {
    for (const controller of inFlight) controller.abort();
  });
  const ollamaPool = ollamaDispatcher();
  app.addHook('onClose', () => ollamaPool.destroy());

  /**
   * A token that is known but may not be used now (DESIGN.md "อายุของ token"). Claude Code is told
   * not to retry, so the turn ends at once; the log says whose token it was and why.
   */
  function refuse(request: FastifyRequest, reply: FastifyReply, session: GatewaySession, reason: string): FastifyReply {
    request.log.warn({ sessionId: session.id, taskId: session.taskId, status: session.status, reason }, 'gateway: refused a known token');
    return sendAnthropicError(reply.headers(NO_RETRY), 403, 'permission_error', reason);
  }

  // Before the body is read: a refused request never makes app buffer it.
  app.addHook('onRequest', async (request, reply) => {
    const token = extractToken(request);
    if (!token) return sendAnthropicError(reply.headers(NO_RETRY), 401, 'authentication_error', 'Missing session token.');
    const session = findSessionByToken(ctx.db, token);
    if (!session) return sendAnthropicError(reply.headers(NO_RETRY), 401, 'authentication_error', 'Unknown session token.');

    // A token is cleared when its process ends, so a known token belongs to an open process.
    if (!SERVED_STATUSES.includes(session.status)) {
      return refuse(request, reply, session, `The session is ${session.status}, so the harness gateway does not serve it.`);
    }
    if (session.provider === 'anthropic' && ctx.settings.get('claude.auth_mode') === 'subscription') {
      return refuse(
        request,
        reply,
        session,
        'Claude auth is set to subscription, so the harness gateway does not serve Claude sessions. Resume the session to continue on the plan.',
      );
    }

    const path = rawUrl(request).split('?', 1)[0] ?? '';
    const route = matchGatewayRoute(request.method, path);
    if (!route) {
      request.log.warn({ sessionId: session.id, method: request.method, path }, 'gateway: call outside the allowlist refused');
      return sendAnthropicError(reply, 404, 'not_found_error', `The harness gateway does not serve ${request.method} ${path}.`);
    }
    request.gatewayCall = { session, route };
  });

  app.all('/*', async (request, reply) => {
    const call = request.gatewayCall!;
    if (call.route === 'messages') {
      // A models.yaml that cannot be read fails here, before a call that could not be priced.
      ctx.models.load();
      const exceeded = ctx.budget.check(call.session.id);
      if (exceeded.length > 0) {
        ctx.budget.raiseCard(call.session.id, exceeded);
        return sendAnthropicError(reply, 400, 'invalid_request_error', `${BUDGET_EXCEEDED_PREFIX}: ${describeExceeded(exceeded)}`);
      }
    }
    switch (call.session.provider) {
      case 'anthropic':
        return anthropic(request, reply, call);
      case 'ollama':
        return ollama(request, reply, call);
      case 'mock':
        return mock(request, reply, call);
    }
  });

  async function anthropic(request: FastifyRequest, reply: FastifyReply, call: GatewayCall): Promise<FastifyReply> {
    const apiKey = ctx.config.anthropicApiKey;
    if (!apiKey) return sendAnthropicError(reply.headers(NO_RETRY), 401, 'authentication_error', 'ANTHROPIC_API_KEY is not set in .env.');
    const upstream = await forward(request, reply, ctx.config.anthropicApiUrl, rawBody(request), { apiKey });
    return upstream ? relay(request, reply, call, upstream) : reply;
  }

  async function ollama(request: FastifyRequest, reply: FastifyReply, call: GatewayCall): Promise<FastifyReply> {
    let json: Record<string, unknown> | null = null;
    let body: Buffer | undefined;
    if (call.route !== 'models') {
      json = jsonBody(request);
      if (!json) return sendAnthropicError(reply, 400, 'invalid_request_error', 'body: not a JSON object');
      body = withOllamaModel(json, call.session.model);
    }
    const upstream = await forward(request, reply, ctx.config.ollamaUrl, body, { dispatcher: ollamaPool });
    if (!upstream) return reply;
    if (call.route === 'count_tokens' && json && NOT_SUPPORTED.has(upstream.status)) {
      await upstream.body?.cancel();
      return reply.send({ input_tokens: estimateInputTokens(json) });
    }
    return relay(request, reply, call, upstream);
  }

  async function mock(request: FastifyRequest, reply: FastifyReply, call: GatewayCall): Promise<FastifyReply> {
    if (call.route === 'models') return sendAnthropicError(reply, 404, 'not_found_error', 'The mock provider lists no models.');
    if (call.route === 'count_tokens') return reply.send({ input_tokens: MOCK_USAGE.input_tokens });
    const body = MessagesBody.safeParse(jsonBody(request));
    if (!body.success) {
      const issue = body.error.issues[0];
      return sendAnthropicError(reply, 400, 'invalid_request_error', `${issue?.path.join('.') || 'body'}: ${issue?.message}`);
    }
    const { model, stream } = body.data;
    return relay(
      request,
      reply,
      call,
      stream
        ? new Response(mockStreamEvents(model).map(formatSse).join(''), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
        : Response.json(mockMessage(model)),
    );
  }

  /** Calls the provider. Null when it could not be reached; the 502 has then been sent. */
  async function forward(
    request: FastifyRequest,
    reply: FastifyReply,
    baseUrl: string,
    body: Buffer | undefined,
    { apiKey, dispatcher }: { apiKey?: string; dispatcher?: Dispatcher },
  ): Promise<Response | null> {
    const url = upstreamUrl(baseUrl, request.method, rawUrl(request));
    if (!url) {
      sendAnthropicError(reply, 404, 'not_found_error', 'Not found.');
      return null;
    }
    const controller = new AbortController();
    inFlight.add(controller);
    // 'close' also fires after a complete response, when there is nothing left to abort.
    reply.raw.once('close', () => {
      inFlight.delete(controller);
      controller.abort();
    });
    try {
      const headers = upstreamHeaders(request.headers, apiKey);
      return await callUpstream(ctx.fetch, { url, method: request.method, headers, body, signal: controller.signal, dispatcher });
    } catch (error) {
      if (!controller.signal.aborted) request.log.warn({ err: error, host: url.host }, 'gateway: provider unreachable');
      sendAnthropicError(reply, 502, 'api_error', `Cannot reach ${url.host}: ${errorMessage(error)}`);
      return null;
    }
  }

  /** Streams the provider's answer back as it arrives and records its usage. */
  function relay(request: FastifyRequest, reply: FastifyReply, { session, route }: GatewayCall, upstream: Response): FastifyReply {
    reply.code(upstream.status).headers(clientHeaders(upstream.headers));
    if (session.provider === 'anthropic' && upstream.status === 401) {
      request.log.warn({ sessionId: session.id }, 'gateway: Anthropic refused the API key');
      reply.headers(NO_RETRY);
    }
    if (!upstream.body) return reply.send();
    const body = upstream.body as AsyncIterable<Uint8Array>;
    if (route !== 'messages' || !upstream.ok) return reply.send(Readable.from(body));

    const settle = (metered: MeteredUsage | null) => {
      if (!metered) {
        request.log.warn({ sessionId: session.id }, 'gateway: the response had no usage');
        return;
      }
      try {
        ctx.usage.record({
          taskId: session.taskId,
          sessionId: session.id,
          source: 'gateway',
          provider: session.provider,
          // Ollama names its model without the "ollama:" prefix of models.yaml.
          reportedModel: session.provider === 'ollama' ? session.model : metered.model,
          sessionModel: session.model,
          tokens: metered.tokens,
        });
      } catch (error) {
        // The answer is already on its way to the client, so it is not cut for this.
        request.log.error({ err: error, sessionId: session.id, ...metered }, 'gateway: usage was not recorded');
      }
    };
    return reply.send(Readable.from(meterBody(body, createUsageMeter(upstream.headers.get('content-type')), settle)));
  }
}

/** Path and query exactly as sent; request.url could have been rewritten. */
function rawUrl(request: FastifyRequest): string {
  return request.raw.url ?? '';
}

function rawBody(request: FastifyRequest): Buffer | undefined {
  return Buffer.isBuffer(request.body) ? request.body : undefined;
}

function jsonBody(request: FastifyRequest): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(rawBody(request)?.toString('utf8') ?? '');
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
