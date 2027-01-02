import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { OLLAMA_SILENCE_TIMEOUT_MS, upstreamUrl } from '../src/gateway/forward.ts';
import { insertSession, startHarness, usageRows, waitUntil } from './helpers.ts';
import type { SessionSeed, TestHarness } from './helpers.ts';

const API_KEY = 'sk-ant-test-real-key';

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };
type Answer = (req: Seen, res: ServerResponse) => unknown;

let h: TestHarness | undefined;
const servers: Server[] = [];
afterEach(async () => {
  await h?.dispose();
  h = undefined;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** A loopback server that plays Anthropic or Ollama and records what reaches it. */
async function upstream(answer: Answer): Promise<{ url: string; seen: Seen[]; aborted: () => boolean }> {
  const seen: Seen[] = [];
  let aborted = false;
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    res.on('close', () => (aborted ||= !res.writableFinished));
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const call = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(call);
      void answer(call, res);
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, aborted: () => aborted };
}

/** Starts the harness on real ports against `url` for both providers. */
async function gateway(url: string, options: { mode?: 'api_key' | 'subscription'; apiKey?: string | undefined } = {}) {
  h = await startHarness({
    fetch: globalThis.fetch,
    config: { anthropicApiUrl: url, anthropicApiKey: 'apiKey' in options ? options.apiKey : API_KEY, ollamaUrl: url },
  });
  await h.ctx.settings.update({ 'claude.auth_mode': options.mode ?? 'api_key' });
  await h.listen();
  return `http://127.0.0.1:${(h.internalServer.server.address() as AddressInfo).port}`;
}

const session = (seed: SessionSeed) => insertSession(h!, seed);
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
const event = (data: Record<string, unknown>) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;
const START = event({
  type: 'message_start',
  message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1000, cache_read_input_tokens: 10_000, output_tokens: 1 } },
});
const END = event({ type: 'message_delta', delta: {}, usage: { output_tokens: 500 } }) + event({ type: 'message_stop' });
const MESSAGE = { type: 'message', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 1000, output_tokens: 100 } };

/** Resolves when `resolve` is called from outside. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe('gateway → Anthropic', () => {
  it('forwards method, path, query and body bytes, and swaps the session token for the real key', async () => {
    const up = await upstream((_req, res) => json(res, 200, MESSAGE, { 'request-id': 'req_1', 'anthropic-x': 'y', 'set-cookie': 'a=b', server: 's' }));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    // Odd spacing, key order and an escape: re-serializing would change these bytes.
    const body = '{ "stream":false,\n  "model" : "claude-sonnet-5-5", "messages":[{"role":"user","content":"\\u0e2a 1.0"}], "n": 1.0 }';
    const res = await fetch(`${base}/v1/messages?beta=true&x=%20a`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.token}`,
        'x-api-key': s.token,
        cookie: 'harness_session=secret',
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'a,b',
        'x-other': 'no',
      },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(MESSAGE);
    expect(res.headers.get('request-id')).toBe('req_1');
    expect(res.headers.get('anthropic-x')).toBe('y');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('server')).toBeNull();

    const [call] = up.seen;
    expect(call).toMatchObject({ method: 'POST', url: '/v1/messages?beta=true&x=%20a' });
    expect(call!.body.toString('utf8')).toBe(body);
    expect(call!.headers).toMatchObject({
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'a,b',
      'content-type': 'application/json',
      'accept-encoding': 'identity',
    });
    expect(call!.headers).not.toHaveProperty('authorization');
    expect(call!.headers).not.toHaveProperty('cookie');
    expect(call!.headers).not.toHaveProperty('x-other');
    expect(JSON.stringify(call!.headers)).not.toContain(s.token);

    // 1,000 × $2 + 100 × $10 per 1M
    expect(usageRows(h!)).toMatchObject([
      { sessionId: s.sessionId, taskId: s.taskId, source: 'gateway', provider: 'anthropic', model: 'claude-sonnet-5-5', input: 1000, output: 100 },
    ]);
    expect(h!.ctx.usage.sessionTotal(s.sessionId)).toBeCloseTo(0.003, 10);
  });

  it('tells the conversation of a session from what Claude Code asks beside it, and counts the cost of both', async () => {
    const up = await upstream((_req, res) => json(res, 200, MESSAGE));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const ask = async (content: string, more: object = {}) => {
      const body = JSON.stringify({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content }], ...more });
      expect((await fetch(`${base}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' }, body })).status).toBe(200);
      return usageRows(h!).at(-1)!.kind;
    };
    // The check of a model.
    expect(await ask('Hi', { max_tokens: 1 })).toBe('helper');
    expect(await ask('This body has "tools":[{"name":"Read"}] in a text', { tools: [] })).toBe('helper');
    expect(await ask('Fix it', { tools: [{ name: 'Read' }] })).toBe('session');
    expect(h!.ctx.usage.sessionTotal(s.sessionId)).toBeCloseTo(0.009, 10);
  });

  it('streams chunks before the upstream ends, with the cost stored by message_stop', async () => {
    const rest = gate();
    const close = gate();
    const up = await upstream(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(START);
      await rest.opened;
      res.write(END);
      await close.opened;
      res.end();
    });
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{"stream":true}' });
    const reader = res.body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toBe(START);
    expect(usageRows(h!)).toEqual([]);
    rest.open();
    expect(await read()).toBe(END);
    // The upstream connection is still open here.
    expect(usageRows(h!)).toMatchObject([{ input: 1000, cacheRead: 10_000, output: 500, costUsd: expect.closeTo(0.008, 10) }]);
    close.open();
    expect((await reader.read()).done).toBe(true);
    expect(usageRows(h!)).toHaveLength(1);
  });

  it('prices the model the response names', async () => {
    const up = await upstream((_req, res) => json(res, 200, { ...MESSAGE, model: 'claude-opus-5-5-20261101' }));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    await (await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}' })).text();
    expect(usageRows(h!)).toMatchObject([{ model: 'claude-opus-5-5', costUsd: expect.closeTo(0.006, 10) }]);
  });

  it('passes Anthropic errors through unchanged and records nothing', async () => {
    const error = { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } };
    const up = await upstream((_req, res) => json(res, 429, error, { 'retry-after': '7', 'x-should-retry': 'true' }));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('7');
    expect(res.headers.get('x-should-retry')).toBe('true');
    expect(await res.json()).toEqual(error);
    expect(usageRows(h!)).toEqual([]);
  });

  it('tells Claude Code not to retry when Anthropic refuses the key', async () => {
    const error = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } };
    const up = await upstream((_req, res) => json(res, 401, error, { 'x-should-retry': 'true' }));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('x-should-retry')).toBe('false');
    expect(await res.json()).toEqual(error);
  });

  it('never follows a redirect with the key', async () => {
    const elsewhere = await upstream((_req, res) => json(res, 200, MESSAGE));
    const up = await upstream((_req, res) => res.writeHead(307, { location: `${elsewhere.url}/v1/messages` }).end());
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}', redirect: 'manual' });
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBeNull();
    expect(elsewhere.seen).toEqual([]);
  });

  it('aborts the upstream call when the client disconnects and records the usage seen so far', async () => {
    const up = await upstream((_req, res) => void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(START));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const controller = new AbortController();
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}', signal: controller.signal });
    await res.body!.getReader().read();
    controller.abort();
    await waitUntil(() => up.aborted() && usageRows(h!).length > 0);
    expect(usageRows(h!)).toMatchObject([{ input: 1000, cacheRead: 10_000, output: 1 }]);
  });

  it('cuts open streams on shutdown instead of waiting for them, after recording their usage', async () => {
    const up = await upstream((_req, res) => void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(START));
    const base = await gateway(up.url);
    const s = session({ provider: 'anthropic' });
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}' });
    const reader = res.body!.getReader();
    await reader.read();
    const rest = expect(reader.read()).rejects.toThrow();
    await h!.internalServer.close();
    await rest;
    expect(usageRows(h!)).toHaveLength(1);
  });

  it('answers 502 when Anthropic cannot be reached, and 401 without an API key', async () => {
    const base = await gateway('http://127.0.0.1:9');
    const s = session({ provider: 'anthropic' });
    const post = () => fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': s.token }, body: '{}' });
    const res = await post();
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'api_error' } });
    h!.ctx.config.anthropicApiKey = undefined;
    const noKey = await post();
    expect(noKey.status).toBe(401);
    expect(noKey.headers.get('x-should-retry')).toBe('false');
    expect(await noKey.json()).toMatchObject({ error: { type: 'authentication_error' } });
  });

  it('refuses Claude sessions in subscription mode, but still serves Ollama', async () => {
    const up = await upstream((_req, res) => json(res, 200, MESSAGE));
    const base = await gateway(up.url, { mode: 'subscription' });
    const post = (token: string) => fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': token }, body: '{}' });
    const res = await post(session({ provider: 'anthropic' }).token);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'permission_error' } });
    expect(up.seen).toEqual([]);
    expect((await post(session({ provider: 'ollama' }).token)).status).toBe(200);
  });
});

describe('gateway allowlist', () => {
  /** Sends the path as written: fetch would normalise `..` before sending. */
  function raw(base: string, method: string, path: string, token: string): Promise<number> {
    const { hostname, port } = new URL(base);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ hostname, port, method, path, headers: { 'x-api-key': token } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('answers 404 for every other path without calling the provider', async () => {
    const up = await upstream((_req, res) => json(res, 200, {}));
    const base = await gateway(up.url);
    for (const provider of ['anthropic', 'ollama'] as const) {
      const { token } = session({ provider });
      for (const [method, path] of [
        ['POST', '/v1/messages/batches'],
        ['GET', '/v1/messages'],
        ['HEAD', '/v1/models'],
        ['DELETE', '/v1/models/claude-opus-5-5'],
        ['POST', '/v1/chat/completions'],
        ['GET', '/v1/models/../organizations'],
        ['GET', '/v1/models/%2e%2e/%2e%2e/api/tags'],
        ['POST', '/v1/../api/generate'],
        ['POST', 'http://evil.test/v1/messages'],
      ] as const) {
        expect([path, await raw(base, method, path, token)]).toEqual([path, 404]);
      }
    }
    expect(up.seen).toEqual([]);
  });

  it('forwards GET /v1/models and count_tokens without writing to the ledger', async () => {
    const up = await upstream((req, res) => json(res, 200, { path: req.url }));
    const base = await gateway(up.url);
    const { token } = session({ provider: 'anthropic' });
    const headers = { 'x-api-key': token };
    expect(await (await fetch(`${base}/v1/models?limit=5`, { headers })).json()).toEqual({ path: '/v1/models?limit=5' });
    expect(await (await fetch(`${base}/v1/models/claude-opus-5-5`, { headers })).json()).toEqual({ path: '/v1/models/claude-opus-5-5' });
    const count = await fetch(`${base}/v1/messages/count_tokens?beta=true`, { method: 'POST', headers, body: '{}' });
    expect(await count.json()).toEqual({ path: '/v1/messages/count_tokens?beta=true' });
    expect(usageRows(h!)).toEqual([]);
  });

  it('builds URLs that stay on the provider', () => {
    const url = (base: string, path: string) => upstreamUrl(base, 'POST', path)?.href ?? null;
    expect(url('https://api.anthropic.com', '/v1/messages?beta=true')).toBe('https://api.anthropic.com/v1/messages?beta=true');
    expect(url('http://host:11434/ollama/', '/v1/messages')).toBe('http://host:11434/ollama/v1/messages');
    for (const path of ['@evil.test/v1/messages', '.evil.test/v1/messages', ':80@evil.test/v1/messages', '/v1/x/../../v2', '/v1/messages/../files', '']) {
      expect(url('https://api.anthropic.com', path)).toBeNull();
    }
  });
});

describe('gateway → Ollama', () => {
  it("rewrites the model to the session's local model and never sends a key", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(event({ type: 'message_start', message: { model: 'qwen3:8b', usage: { input_tokens: 70, output_tokens: 0 } } }) + END);
    });
    const base = await gateway(up.url);
    const s = session({ provider: 'ollama' });
    const res = await fetch(`${base}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', stream: true, messages: [{ role: 'user', content: 'สวัสดี' }] }),
    });
    expect(await res.text()).toContain('message_stop');
    const [call] = up.seen;
    expect(call!.url).toBe('/v1/messages?beta=true');
    expect(JSON.parse(call!.body.toString('utf8'))).toEqual({ model: 'qwen3:8b', stream: true, messages: [{ role: 'user', content: 'สวัสดี' }] });
    expect(call!.headers).not.toHaveProperty('x-api-key');
    expect(call!.headers).not.toHaveProperty('authorization');
    expect(usageRows(h!)).toMatchObject([{ provider: 'ollama', model: 'ollama:qwen3:8b', source: 'gateway', input: 70, output: 500, costUsd: 0 }]);
  });

  it.each([404, 405, 501])('estimates count_tokens when Ollama answers %i', async (status) => {
    const up = await upstream((_req, res) => json(res, status, { error: 'no' }));
    const base = await gateway(up.url);
    const { token } = session({ provider: 'ollama' });
    const res = await fetch(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'x-api-key': token },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'a'.repeat(41) }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ input_tokens: 11 });
    expect(up.seen.map((c) => c.url)).toEqual(['/v1/messages/count_tokens']);
  });

  it("uses Ollama's own count when it has one, and passes other errors on", async () => {
    let status = 200;
    const up = await upstream((_req, res) => json(res, status, { input_tokens: 3 }));
    const base = await gateway(up.url);
    const { token } = session({ provider: 'ollama' });
    const count = () => fetch(`${base}/v1/messages/count_tokens`, { method: 'POST', headers: { 'x-api-key': token }, body: '{}' });
    expect(await (await count()).json()).toEqual({ input_tokens: 3 });
    status = 500;
    expect((await count()).status).toBe(500);
  });

  it('waits for a slow Ollama longer than fetch does by default', { timeout: 20_000 }, async () => {
    // Longer than undici's timers need to notice a limit: they tick about once a second.
    const pause = () => new Promise((r) => setTimeout(r, 2500));
    const up = await upstream(async (req, res) => {
      if (!req.url.includes('headers-first')) await pause();
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(START);
      await pause();
      res.end(END);
    });
    const base = await gateway(up.url);
    // fetch's own 5 minutes, shortened to less than either pause. The test's client waits longer.
    const original = getGlobalDispatcher();
    const impatient = new Agent({ headersTimeout: 200, bodyTimeout: 200 });
    const client = new Agent();
    setGlobalDispatcher(impatient);
    try {
      const post = async (provider: 'ollama' | 'anthropic', query = '') => {
        const headers = { 'x-api-key': session({ provider }).token };
        const res = await fetch(`${base}/v1/messages${query}`, { method: 'POST', headers, body: '{"stream":true}', dispatcher: client });
        return { status: res.status, text: await res.text().catch(() => 'cut') };
      };
      const [ollama, noHeaders, noBody] = await Promise.all([post('ollama'), post('anthropic'), post('anthropic', '?headers-first')]);
      expect(ollama).toEqual({ status: 200, text: START + END });
      // Controls: without the dispatcher, the same two waits fail.
      expect(noHeaders.status).toBe(502);
      expect(noBody).toEqual({ status: 200, text: 'cut' });
    } finally {
      setGlobalDispatcher(original);
      await Promise.all([impatient.destroy(), client.destroy()]);
    }
    // Claude Code 2.1.337: API_TIMEOUT_MS is 600,000 unless set.
    expect(OLLAMA_SILENCE_TIMEOUT_MS).toBeGreaterThan(600_000);
  });

  it('refuses a body that is not a JSON object', async () => {
    const up = await upstream((_req, res) => json(res, 200, {}));
    const base = await gateway(up.url);
    const { token } = session({ provider: 'ollama' });
    for (const body of ['[]', '{', '']) {
      expect((await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'x-api-key': token }, body })).status).toBe(400);
    }
    expect(up.seen).toEqual([]);
  });
});
