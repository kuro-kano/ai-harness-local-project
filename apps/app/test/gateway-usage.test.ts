import { describe, expect, it } from 'vitest';
import { ZERO_USAGE } from '@harness/shared';
import type { ModelEntry } from '@harness/shared';
import { estimateInputTokens } from '../src/gateway/count-tokens.ts';
import { SseParser } from '../src/gateway/sse.ts';
import { createUsageMeter, meterBody } from '../src/gateway/usage.ts';
import type { MeteredUsage } from '../src/gateway/usage.ts';
import { findPricedModel } from '../src/services/usage.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

/** Every way to cut `input` into chunks of `size` bytes gives the same events. */
function parse(input: string, size: number) {
  const parser = new SseParser();
  const all = bytes(input);
  const out = [];
  for (let i = 0; i < all.length; i += size) out.push(...parser.push(all.subarray(i, i + size)));
  return [...out, ...parser.end()];
}

describe('SseParser', () => {
  const expected = [
    { event: 'a', data: '{"text":"สวัสดี 👋"}' },
    { event: '', data: 'line 1\nline 2' },
    { event: 'b', data: 'x' },
  ];
  const lf = ': comment\nevent: a\ndata: {"text":"สวัสดี 👋"}\nid: 7\n\ndata: line 1\ndata:line 2\n\n\nevent: ignored\n\nevent: b\ndata: x\n\n';

  it.each([1, 2, 3, 5, 7, 16, 10_000])('reads chunks of %i bytes, cut inside lines and characters', (size) => {
    expect(parse(lf, size)).toEqual(expected);
  });

  it.each([1, 2, 3, 10_000])('reads CRLF and CR line ends in chunks of %i bytes', (size) => {
    expect(parse(lf.replaceAll('\n', '\r\n'), size)).toEqual(expected);
    expect(parse(lf.replaceAll('\n', '\r'), size)).toEqual(expected);
  });

  it('gives an event as soon as its blank line arrives', () => {
    const parser = new SseParser();
    expect(parser.push(bytes('event: a\ndata: 1\n'))).toEqual([]);
    expect(parser.push(bytes('\nevent: b\nda'))).toEqual([{ event: 'a', data: '1' }]);
    expect(parser.push(bytes('ta: 2'))).toEqual([]);
    expect(parser.end()).toEqual([{ event: 'b', data: '2' }]);
  });
});

const sse = (...events: Record<string, unknown>[]) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const start = {
  type: 'message_start',
  message: {
    model: 'claude-sonnet-5-5',
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
      cache_read_input_tokens: 4000,
      output_tokens: 1,
    },
  },
};
const delta = {
  type: 'message_delta',
  delta: { stop_reason: 'end_turn' },
  usage: { input_tokens: 12, cache_read_input_tokens: null, output_tokens: 250, server_tool_use: { web_search_requests: 2 } },
};

describe('usage meters', () => {
  it('takes message_start, then lets message_delta win', () => {
    const meter = createUsageMeter('text/event-stream; charset=utf-8');
    meter.push(bytes(sse(start)));
    expect(meter.usage).toEqual({
      model: 'claude-sonnet-5-5',
      tokens: { input: 10, cacheWrite5m: 100, cacheWrite1h: 200, cacheRead: 4000, output: 1, webSearches: 0 },
    });
    meter.push(bytes(sse({ type: 'content_block_delta', delta: { text: 'hi' } }, delta)));
    expect(meter.complete).toBe(false);
    meter.push(bytes(sse({ type: 'message_stop' })));
    expect(meter.complete).toBe(true);
    expect(meter.usage).toEqual({
      model: 'claude-sonnet-5-5',
      tokens: { input: 12, cacheWrite5m: 100, cacheWrite1h: 200, cacheRead: 4000, output: 250, webSearches: 2 },
    });
  });

  it('reads a JSON message, and nothing from an error or broken JSON', () => {
    const read = (text: string) => {
      const meter = createUsageMeter('application/json');
      for (const b of bytes(text)) meter.push(Uint8Array.of(b));
      meter.end();
      return meter.usage;
    };
    expect(read(JSON.stringify(start.message))).toMatchObject({ model: 'claude-sonnet-5-5', tokens: { input: 10, cacheWrite1h: 200 } });
    expect(read('{"type":"error","error":{"type":"api_error","message":"x"}}')).toBeNull();
    expect(read('{"usage":{"input_tok')).toBeNull();
    expect(read('null')).toBeNull();
  });

  it('settles once, before the client can see message_stop', async () => {
    const log: string[] = [];
    async function* body() {
      yield bytes(sse(start));
      yield bytes(sse(delta, { type: 'message_stop' }));
      yield bytes('\n');
    }
    const settle = (u: MeteredUsage | null) => log.push(`settled ${u?.tokens.output}`);
    for await (const chunk of meterBody(body(), createUsageMeter('text/event-stream'), settle)) {
      log.push(new TextDecoder().decode(chunk).includes('message_stop') ? 'stop' : 'chunk');
    }
    expect(log).toEqual(['chunk', 'settled 250', 'stop', 'chunk']);
  });

  it('settles with what it has seen when the response breaks', async () => {
    async function* body() {
      yield bytes(sse(start));
      throw new Error('reset');
    }
    const settled: (MeteredUsage | null)[] = [];
    const read = async () => {
      for await (const _ of meterBody(body(), createUsageMeter('text/event-stream'), (u) => settled.push(u))) void _;
    };
    await expect(read()).rejects.toThrow('reset');
    expect(settled).toMatchObject([{ tokens: { input: 10, output: 1 } }]);
  });
});

describe('findPricedModel', () => {
  const price = { input: 1, output: 1, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 };
  const models = ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5'].map(
    (id): ModelEntry => ({ id, provider: 'anthropic', context: 1, price }),
  );
  const find = (reported: string | null, session = 'claude-sonnet-5-5') => {
    const { entry, matchedReported } = findPricedModel(models, reported, session);
    return [entry?.id ?? null, matchedReported];
  };

  it('takes the exact id, then the longest prefix, then the session model', () => {
    expect(find('claude-opus-5')).toEqual(['claude-opus-5', true]);
    expect(find('claude-opus-5-5-20261101')).toEqual(['claude-opus-5-5', true]);
    expect(find('claude-other-9')).toEqual(['claude-sonnet-5-5', false]);
    expect(find(null)).toEqual(['claude-sonnet-5-5', false]);
    expect(find('x', 'y')).toEqual([null, false]);
  });
});

describe('estimateInputTokens', () => {
  it('is characters ÷ 4, rounded up, over system, messages and tools', () => {
    expect(estimateInputTokens({ messages: [{ role: 'user', content: 'abcde' }] })).toBe(2);
    const tools = [{ name: 't', input_schema: { type: 'object' } }];
    expect(
      estimateInputTokens({
        system: [{ type: 'text', text: 'abcd' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'abcd' }] }],
        tools,
      }),
    ).toBe(Math.ceil((8 + JSON.stringify(tools).length) / 4));
    expect(estimateInputTokens({})).toBe(ZERO_USAGE.input);
  });

  it('does not count base64 data', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(40_000) } };
    expect(estimateInputTokens({ messages: [{ role: 'user', content: [image, { type: 'text', text: 'abcd' }] }] })).toBe(1);
  });
});
