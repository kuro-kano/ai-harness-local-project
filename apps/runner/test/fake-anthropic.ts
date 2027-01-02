import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import path from 'node:path';
import { NO_RETRY } from '../../app/src/gateway/errors.ts';
import { isConversation } from '../../app/src/gateway/usage.ts';

type Block = Record<string, unknown> & { type: string };
export type ApiMessage = { role: string; content: string | Block[] };
export type ApiTool = { name: string; input_schema?: unknown; strict?: boolean; defer_loading?: boolean };
export type ApiCall = {
  /** `gateway` = ANTHROPIC_BASE_URL, `anthropic` = https://api.anthropic.com through the proxy. */
  via: 'gateway' | 'anthropic';
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  /** What the gateway would make of its bytes. */
  conversation: boolean;
  body: {
    messages?: ApiMessage[];
    tools?: ApiTool[];
    stream?: boolean;
    model?: string;
    max_tokens?: number;
    system?: Block[];
    tool_choice?: unknown;
    output_config?: Record<string, unknown>;
    thinking?: unknown;
    safeguards?: Block[];
  } | null;
};

const ANTHROPIC_HOST = 'api.anthropic.com';

/**
 * Plays the Anthropic API on loopback, twice: as ANTHROPIC_BASE_URL over HTTP, and as
 * api.anthropic.com behind an HTTPS proxy that refuses every other host. The proxy ends TLS
 * with a throwaway certificate, so plan sessions run unchanged without reaching the network.
 *
 * A user message `CALL {"name":…,"input":…}` makes the "model" say something and call that tool once; after the
 * tool's result, and for anything else, it answers with text. Several `CALL` lines in one message
 * are calls of one answer. While `hold.until` is set, answers wait for it. Structured output (the Planner) works
 * the same way: Claude Code offers a StructuredOutput tool, so `CALL {"name":"StructuredOutput",
 * "input":<plan>}` answers through it. `THINK <text>` puts a thinking block in front of the answer,
 * with the text only when the request asks for summaries, as the 5.5 models do. `FAIL <status> <message>` makes the API call fail, until a
 * message `WORK`. `plan` sets the rate limit headers of plan sessions, and
 * whether their calls are refused. A request of a session in `auto` mode asks the API to check its
 * tool calls (`safeguards`): the answer flags a call whose input has `DANGER` in it, and no other.
 * Every call to a model in `modelFailures` fails.
 * `review.silent` leaves the check out, as a proxy that drops the field would.
 */
export async function fakeAnthropic(dir: string) {
  const calls: ApiCall[] = [];
  const refusedHosts: string[] = [];
  const plan: { headers: Record<string, string>; refuse: boolean } = { headers: {}, refuse: false };
  const review = { silent: false };
  const modelFailures = new Map<string, { status: number; message: string }>();
  const hold: { until: Promise<void> | null } = { until: null };
  const answer = (via: ApiCall['via']) => (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bytes = Buffer.concat(chunks);
      const text = bytes.toString('utf8');
      let body: ApiCall['body'] = null;
      try {
        body = JSON.parse(text) as ApiCall['body'];
      } catch {
        // Not JSON: recorded without a body.
      }
      const path = (req.url ?? '').split('?', 1)[0]!;
      calls.push({ via, method: req.method ?? '', path, headers: req.headers, conversation: isConversation(bytes), body });
      if (via === 'anthropic' && path === '/v1/messages') {
        for (const [name, value] of Object.entries(plan.headers)) res.setHeader(name, value);
        if (plan.refuse) return sendJson(res, 429, { type: 'error', error: { type: 'rate_limit_error', message: 'Over the limit' } });
      }
      const failure = body && (modelFailures.get(body.model ?? '') ?? failureOf(body));
      // The gateway adds this to a refused API key.
      if (failure?.status === 401 && via === 'gateway') for (const [name, value] of Object.entries(NO_RETRY)) res.setHeader(name, value);
      if (failure) return sendJson(res, failure.status, { type: 'error', error: { type: 'fake_error', message: failure.message } });
      // Without an answer Claude Code leaves out the tools an organization could forbid.
      if (path === '/api/claude_code/policy_limits') return sendJson(res, 200, { restrictions: {} });
      if (req.method === 'POST' && path === '/v1/messages' && body) {
        const message = review.silent ? { ...body, safeguards: undefined } : body;
        return void Promise.resolve(hold.until).then(() => sendMessage(res, message));
      }
      if (req.method === 'POST' && path === '/v1/messages/count_tokens') return sendJson(res, 200, { input_tokens: 10 });
      return sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
    });
  };

  const cert = makeCertificate(dir);
  const gateway = createHttpServer(answer('gateway'));
  const tls = createHttpsServer({ key: readFileSync(cert.key), cert: readFileSync(cert.cert) }, answer('anthropic'));
  const proxy = createHttpServer((req, res) => {
    refusedHosts.push(req.headers.host ?? '');
    res.writeHead(403).end();
  });
  proxy.on('connect', (req, socket) => {
    socket.on('error', () => {});
    if (req.url !== `${ANTHROPIC_HOST}:443`) {
      refusedHosts.push(req.url ?? '');
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const target = connect(portOf(tls), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.pipe(target).pipe(socket);
    });
    target.on('error', () => socket.destroy());
    socket.on('close', () => target.destroy());
  });
  for (const server of [gateway, tls, proxy]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const proxyUrl = `http://127.0.0.1:${portOf(proxy)}`;
  return {
    calls,
    refusedHosts,
    plan,
    review,
    modelFailures,
    hold,
    gatewayUrl: `http://127.0.0.1:${portOf(gateway)}`,
    /** Environment that sends all other traffic to the proxy. */
    env: { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: '127.0.0.1', NODE_EXTRA_CA_CERTS: cert.cert },
    close: () => {
      for (const server of [gateway, tls, proxy]) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}

const portOf = (server: Server) => (server.address() as AddressInfo).port;

function makeCertificate(dir: string): { key: string; cert: string } {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const args = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2'];
  execFileSync(
    'openssl',
    [...args, '-subj', `/CN=${ANTHROPIC_HOST}`, '-addext', `subjectAltName=DNS:${ANTHROPIC_HOST}`, '-keyout', key, '-out', cert],
    { stdio: 'ignore' },
  );
  return { key, cert };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

export const blocksOf = (message: ApiMessage | undefined): Block[] =>
  typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : (message?.content ?? []);

function failureOf(body: NonNullable<ApiCall['body']>): { status: number; message: string } | null {
  // Claude Code joins the messages of failed turns into one, so only the last instruction counts.
  const texts = blocksOf(body.messages?.findLast((m) => m.role === 'user')).map((b) => (typeof b.text === 'string' ? b.text : ''));
  const last = [...texts.join('\n').matchAll(/^(?:FAIL (\d{3}) (.*)|WORK)$/gm)].at(-1);
  return last?.[1] ? { status: Number(last[1]), message: last[2]! } : null;
}

let nextId = 0;

function sendMessage(res: ServerResponse, body: NonNullable<ApiCall['body']>): void {
  const id = `msg_${++nextId}`;
  const blocks = [...thinkingBlocks(body), ...nextBlocks(body)];
  const stopReason = blocks.at(-1)!.type === 'tool_use' ? 'tool_use' : 'end_turn';
  const message = { id, type: 'message', role: 'assistant', model: body.model, stop_sequence: null };
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  if (!body.stream) return sendJson(res, 200, { ...message, content: blocks, stop_reason: stopReason, usage });

  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
    ...blocks.flatMap((block, index): Block[] => {
      const isTool = block.type === 'tool_use';
      if (block.type === 'thinking') {
        return [
          { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
          { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } },
          { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } },
          { type: 'content_block_stop', index },
        ];
      }
      return [
        { type: 'content_block_start', index, content_block: isTool ? { ...block, input: {} } : { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index,
          delta: isTool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text },
        },
        { type: 'content_block_stop', index },
      ];
    }),
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null, ...(body.safeguards && { safeguard_results: reviewOf(blocks) }) }, usage },
    { type: 'message_stop' },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
}

/** The shape Claude Code 2.1.337 reads; the API's documentation does not describe it. */
function reviewOf(blocks: Block[]): Block[] {
  const calls = blocks.filter((b) => b.type === 'tool_use');
  const verdict = (block: Block) =>
    JSON.stringify(block.input).includes('DANGER')
      ? { type: 'evaluated', outcome: 'flagged', explanation: 'The fake API flags DANGER.' }
      : { type: 'evaluated', outcome: 'not_flagged' };
  return [{ type: 'dangerous_tool_use', status: { type: 'available', tool_uses: Object.fromEntries(calls.map((b) => [b.id, verdict(b)])) } }];
}

function thinkingBlocks(body: NonNullable<ApiCall['body']>): Block[] {
  const texts = blocksOf(body.messages?.findLast((m) => m.role === 'user')).map((b) => (typeof b.text === 'string' ? b.text : ''));
  const text = /^THINK (.*)$/m.exec(texts.join('\n'))?.[1];
  if (!text) return [];
  const { display } = (body.thinking ?? {}) as { display?: string };
  return [{ type: 'thinking', thinking: display === 'summarized' ? text : '', signature: 'c2lnbmF0dXJl' }];
}

function nextBlocks(body: NonNullable<ApiCall['body']>): Block[] {
  const last = blocksOf(body.messages?.findLast((m) => m.role === 'user'));
  const commands = last.map((b) => (typeof b.text === 'string' ? [...b.text.matchAll(/^CALL (\{.*\})$/gm)].map((m) => m[1]!) : [])).find((found) => found.length > 0);
  // Only the main conversation has tools; background calls (titles and so on) get text.
  if (!commands || !body.tools?.length) return [{ type: 'text', text: 'All done.' }];
  const calls = commands.map((command) => ({ type: 'tool_use', id: `toolu_${++nextId}`, ...(JSON.parse(command) as { name: string; input: unknown }) }));
  return [{ type: 'text', text: 'On it.' }, ...calls];
}
