import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client.ts';
import { sendAnthropicError } from './errors.ts';
import { MOCK_USAGE, formatSse, mockMessage, mockStreamEvents } from './mock-provider.ts';
import { extractToken, findSessionByToken } from './session-auth.ts';
import type { GatewaySession } from './session-auth.ts';

/** The fields the gateway itself looks at; everything else passes through untouched. */
const MessagesBody = z.looseObject({
  model: z.string().min(1),
  messages: z.array(z.unknown()),
  max_tokens: z.number().int().positive(),
  stream: z.boolean().optional(),
});

declare module 'fastify' {
  interface FastifyRequest {
    gatewaySession?: GatewaySession;
  }
}

/**
 * Model Gateway on the internal port (DESIGN.md "Model Gateway"). P0 ships the session
 * token check and the mock provider; anthropic and ollama forwarding, the usage ledger
 * and budgets come in P1.
 */
export async function gatewayRoutes(app: FastifyInstance, opts: { db: Db }): Promise<void> {
  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    const token = extractToken(request);
    if (!token) return sendAnthropicError(reply, 401, 'authentication_error', 'Missing session token.');
    const session = findSessionByToken(opts.db, token);
    if (!session) return sendAnthropicError(reply, 401, 'authentication_error', 'Unknown session token.');
    request.gatewaySession = session;
  });

  app.post('/messages', async (request, reply) => {
    const session = request.gatewaySession!;
    const body = MessagesBody.safeParse(request.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      return sendAnthropicError(reply, 400, 'invalid_request_error', `${issue?.path.join('.') || 'body'}: ${issue?.message}`);
    }
    if (session.provider !== 'mock') return notYet(reply, session);

    if (body.data.stream) {
      const events = mockStreamEvents(body.data.model);
      reply.header('content-type', 'text/event-stream; charset=utf-8');
      reply.header('cache-control', 'no-cache');
      return reply.send(Readable.from(events.map(formatSse)));
    }
    return reply.send(mockMessage(body.data.model));
  });

  app.post('/messages/count_tokens', async (request, reply) => {
    const session = request.gatewaySession!;
    if (session.provider !== 'mock') return notYet(reply, session);
    return reply.send({ input_tokens: MOCK_USAGE.input_tokens });
  });
}

function notYet(reply: FastifyReply, session: GatewaySession): FastifyReply {
  return sendAnthropicError(reply, 501, 'api_error', `The ${session.provider} provider is not available before Phase 1.`);
}
