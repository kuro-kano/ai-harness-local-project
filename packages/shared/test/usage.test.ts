import { describe, expect, it } from 'vitest';
import { ZERO_USAGE, costUsd, normalizeAnthropicUsage, promptTokens, toPercent } from '../src/index.ts';
import type { UsageTokens } from '../src/index.ts';

// Prices from DESIGN.md "Defaults & configuration", USD per 1M tokens.
const SONNET = { price: { input: 2, cache_write_5m: 2.5, cache_write_1h: 4, cache_read: 0.1, output: 10 } };
const HAIKU = {
  price: { input: 0.1, cache_write_5m: 0.125, cache_write_1h: 0.2, cache_read: 0.01, output: 0.5 },
  price_over_100k: { input: 0.5, cache_write_5m: 0.625, cache_write_1h: 1, cache_read: 0.05, output: 2.5 },
};
const OLLAMA = { price: { input: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, output: 0 } };
const WEB_SEARCH = 10;

const tokens = (t: Partial<UsageTokens>): UsageTokens => ({ ...ZERO_USAGE, ...t });

describe('normalizeAnthropicUsage', () => {
  it('reads every field and splits 5m and 1h cache writes', () => {
    expect(
      normalizeAnthropicUsage({
        input_tokens: 12,
        cache_creation_input_tokens: 700,
        cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 200 },
        cache_read_input_tokens: 3000,
        output_tokens: 45,
        server_tool_use: { web_search_requests: 3, web_fetch_requests: 1 },
      }),
    ).toEqual({ input: 12, cacheWrite5m: 500, cacheWrite1h: 200, cacheRead: 3000, output: 45, webSearches: 3 });
  });

  it('counts cache writes without a split as 5m', () => {
    expect(normalizeAnthropicUsage({ input_tokens: 1, cache_creation_input_tokens: 700, cache_creation: null })).toEqual(
      tokens({ input: 1, cacheWrite5m: 700 }),
    );
  });

  it('does not lose cache writes when the split adds up to less than the total', () => {
    expect(
      normalizeAnthropicUsage({ cache_creation_input_tokens: 700, cache_creation: { ephemeral_1h_input_tokens: 200 } }),
    ).toMatchObject({ cacheWrite5m: 500, cacheWrite1h: 200 });
  });

  it('keeps the message_start values a message_delta leaves out or sets to null', () => {
    const start = tokens({ input: 10, cacheWrite5m: 5, cacheWrite1h: 20, cacheRead: 30, output: 1 });
    expect(
      normalizeAnthropicUsage(
        {
          input_tokens: null,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          output_tokens: 99,
          server_tool_use: null,
        },
        start,
      ),
    ).toEqual({ ...start, output: 99 });
  });

  it('keeps the 1h part when a message_delta repeats or raises only the total', () => {
    const start = tokens({ cacheWrite5m: 5, cacheWrite1h: 20 });
    expect(normalizeAnthropicUsage({ cache_creation_input_tokens: 25 }, start)).toEqual(start);
    expect(normalizeAnthropicUsage({ cache_creation_input_tokens: 40 }, start)).toEqual(tokens({ cacheWrite5m: 20, cacheWrite1h: 20 }));
  });

  it.each([null, undefined, 'x', [], { input_tokens: -5, output_tokens: Number.NaN, cache_creation: 'x' }])(
    'reads %j as zero',
    (raw) => {
      expect(normalizeAnthropicUsage(raw)).toEqual(ZERO_USAGE);
    },
  );
});

describe('costUsd', () => {
  it('prices each kind of token, with 1h cache writes at their own price', () => {
    const million = 1_000_000;
    expect(costUsd(tokens({ input: million }), SONNET, WEB_SEARCH)).toBeCloseTo(2, 10);
    expect(costUsd(tokens({ cacheWrite5m: million }), SONNET, WEB_SEARCH)).toBeCloseTo(2.5, 10);
    expect(costUsd(tokens({ cacheWrite1h: million }), SONNET, WEB_SEARCH)).toBeCloseTo(4, 10);
    expect(costUsd(tokens({ cacheRead: million }), SONNET, WEB_SEARCH)).toBeCloseTo(0.1, 10);
    expect(costUsd(tokens({ output: million }), SONNET, WEB_SEARCH)).toBeCloseTo(10, 10);
  });

  it('adds $10 per 1,000 web searches', () => {
    expect(costUsd(tokens({ webSearches: 1000 }), SONNET, WEB_SEARCH)).toBeCloseTo(10, 10);
    expect(costUsd(tokens({ output: 1000, webSearches: 2 }), SONNET, WEB_SEARCH)).toBeCloseTo(0.01 + 0.02, 10);
  });

  it('uses the long-prompt price of Haiku 5.5 only above 100,000 prompt tokens', () => {
    const at = tokens({ input: 10_000, cacheWrite5m: 20_000, cacheWrite1h: 10_000, cacheRead: 60_000, output: 1000 });
    const above = { ...at, input: at.input + 1 };
    expect(promptTokens(at)).toBe(100_000);
    expect(promptTokens(above)).toBe(100_001);
    // (10,000 × 0.1 + 20,000 × 0.125 + 10,000 × 0.2 + 60,000 × 0.01 + 1,000 × 0.5) / 1M
    expect(costUsd(at, HAIKU, WEB_SEARCH)).toBeCloseTo(0.0066, 10);
    // The whole call moves to the higher price: five times the price, plus one input token.
    expect(costUsd(above, HAIKU, WEB_SEARCH)).toBeCloseTo(0.0066 * 5 + 0.5 / 1_000_000, 10);
  });

  it('does not count output towards the 100,000, and ignores the limit for models without a second price', () => {
    expect(costUsd(tokens({ input: 100_000, output: 50_000 }), HAIKU, WEB_SEARCH)).toBeCloseTo(0.01 + 0.025, 10);
    expect(costUsd(tokens({ input: 500_000 }), SONNET, WEB_SEARCH)).toBeCloseTo(1, 10);
  });

  it('is zero for Ollama', () => {
    expect(costUsd(tokens({ input: 5000, output: 900 }), OLLAMA, WEB_SEARCH)).toBe(0);
  });
});

describe('toPercent', () => {
  it('reads fractions and percentages, and keeps missing values apart from 0', () => {
    expect(toPercent(0.38)).toBe(38);
    expect(toPercent(38)).toBe(38);
    expect(toPercent(1)).toBe(100);
    expect(toPercent(0)).toBe(0);
    expect(toPercent(140)).toBe(100);
    expect(toPercent(null)).toBeNull();
    expect(toPercent(undefined)).toBeNull();
  });
});
