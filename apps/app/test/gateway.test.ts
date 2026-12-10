import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_TEXT, MOCK_USAGE } from '../src/gateway/mock-provider.ts';
import { browser, insertGatewaySession, insertSession, recordBroadcasts, startHarness, usageRows } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const body = (extra: Record<string, unknown> = {}) => ({
  model: 'mock-model',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'Hi' }],
  ...extra,
});

function parseSse(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1] ?? '';
      const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? '{}') as Record<string, unknown>;
      return { event, data };
    });
}

describe('Model Gateway (mock provider)', () => {
  it('refuses a missing or unknown session token with an Anthropic-style error', async () => {
    h = await startHarness();
    const none = await h.internalServer.inject({ method: 'POST', url: '/v1/messages', payload: body() });
    expect(none.statusCode).toBe(401);
    expect(none.headers['x-should-retry']).toBe('false');
    expect(none.json()).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'Missing session token.' } });
    const unknown = await h.internalServer.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: 'Bearer hst_not_a_session' },
      payload: body(),
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.headers['x-should-retry']).toBe('false');
  });

  it('answers a non-streaming request with the fixed message and usage', async () => {
    h = await startHarness();
    const token = insertGatewaySession(h);
    const res = await h.internalServer.inject({ method: 'POST', url: '/v1/messages', headers: { 'x-api-key': token }, payload: body() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'mock-model',
      content: [{ type: 'text', text: MOCK_TEXT }],
      stop_reason: 'end_turn',
      usage: { input_tokens: MOCK_USAGE.input_tokens, output_tokens: MOCK_USAGE.output_tokens },
    });
  });

  it('streams deterministic SSE with usage in message_start and message_delta', async () => {
    h = await startHarness();
    const token = insertGatewaySession(h);
    const send = () =>
      h!.internalServer.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: { authorization: `Bearer ${token}` },
        payload: body({ stream: true }),
      });
    const res = await send();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    const events = parseSse(res.body);
    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'ping',
      'content_block_delta',
      'content_block_delta',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    const text = events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => (e.data.delta as { text: string }).text)
      .join('');
    expect(text).toBe(MOCK_TEXT);
    const start = events[0]?.data.message as { usage: { input_tokens: number } };
    expect(start.usage.input_tokens).toBe(MOCK_USAGE.input_tokens);
    expect(events.find((e) => e.event === 'message_delta')?.data.usage).toMatchObject({ output_tokens: MOCK_USAGE.output_tokens });
    // Deterministic: the same request streams the same bytes.
    expect((await send()).body).toBe(res.body);
  });

  it('counts tokens', async () => {
    h = await startHarness();
    const token = insertGatewaySession(h);
    const res = await h.internalServer.inject({
      method: 'POST',
      url: '/v1/messages/count_tokens',
      headers: { 'x-api-key': token },
      payload: body(),
    });
    expect(res.json()).toEqual({ input_tokens: MOCK_USAGE.input_tokens });
  });

  it('rejects a malformed body', async () => {
    h = await startHarness();
    const token = insertGatewaySession(h);
    const res = await h.internalServer.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': token },
      payload: { model: 'mock-model', messages: [] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
  });

  it('writes every call to the ledger, streamed or not', async () => {
    h = await startHarness();
    const { token, sessionId, taskId } = insertSession(h);
    const events = recordBroadcasts(h);
    for (const stream of [false, true]) {
      await h.internalServer.inject({ method: 'POST', url: '/v1/messages', headers: { 'x-api-key': token }, payload: body({ stream }) });
    }
    const row = { sessionId, taskId, source: 'gateway', provider: 'mock', model: 'mock-model', input: 25, output: 12, costUsd: 0 };
    expect(usageRows(h)).toMatchObject([row, row]);
    expect(events).toEqual([
      { type: 'usage.updated', taskId },
      { type: 'usage.updated', taskId },
    ]);
  });

  it('lives only on the internal port; the internal port has no /api', async () => {
    h = await startHarness();
    const token = insertGatewaySession(h);
    const pub = await h.publicServer.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { ...browser(), 'x-api-key': token },
      payload: body(),
    });
    expect(pub.statusCode).toBe(404);
    const internal = await h.internalServer.inject({ method: 'GET', url: '/api/health' });
    expect(internal.statusCode).toBe(404);
    expect(internal.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } });
  });
});
