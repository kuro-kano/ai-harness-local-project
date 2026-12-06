import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_TEXT, MOCK_USAGE } from '../src/gateway/mock-provider.ts';
import { browser, insertGatewaySession, startHarness } from './helpers.ts';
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
    expect(none.json()).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'Missing session token.' } });
    const unknown = await h.internalServer.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: 'Bearer hst_not_a_session' },
      payload: body(),
    });
    expect(unknown.statusCode).toBe(401);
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

  it('answers 501 for real providers until Phase 1, without reaching the network', async () => {
    h = await startHarness();
    for (const provider of ['anthropic', 'ollama'] as const) {
      const token = insertGatewaySession(h, provider);
      const res = await h.internalServer.inject({ method: 'POST', url: '/v1/messages', headers: { 'x-api-key': token }, payload: body() });
      expect(res.statusCode).toBe(501);
      expect(res.json()).toMatchObject({ type: 'error', error: { type: 'api_error' } });
    }
    expect(h.ollama.calls).toEqual([]);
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
