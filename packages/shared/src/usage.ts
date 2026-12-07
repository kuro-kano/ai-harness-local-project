import type { ModelEntry } from './models.ts';

/**
 * Token counts of one API call and what they cost. Used by the gateway (API responses)
 * and by the subscription ledger (SDK messages), so both price a call the same way.
 */

/** Field names follow the `usage` table. */
export type UsageTokens = {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
  webSearches: number;
};

export const ZERO_USAGE: Readonly<UsageTokens> = Object.freeze({
  input: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  output: 0,
  webSearches: 0,
});

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** A token count, or undefined when the field is missing, null or not a count. */
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;

/**
 * Reads an Anthropic `usage` object. Fields it does not carry keep their value from
 * `previous`: pass the usage of `message_start` when reading a `message_delta`, whose
 * counts are cumulative but may be null.
 *
 * `message_delta` gives cache writes as one total without the 5m/1h split, so the 1h part
 * already known is kept and the rest counts as 5m (the API's default TTL).
 */
export function normalizeAnthropicUsage(raw: unknown, previous: Readonly<UsageTokens> = ZERO_USAGE): UsageTokens {
  const usage = record(raw);
  const split = record(usage.cache_creation);
  const split5m = count(split.ephemeral_5m_input_tokens);
  const split1h = count(split.ephemeral_1h_input_tokens);
  const hasSplit = split5m !== undefined || split1h !== undefined;
  const splitTotal = (split5m ?? 0) + (split1h ?? 0);

  const reported = count(usage.cache_creation_input_tokens);
  const written = hasSplit
    ? Math.max(reported ?? 0, splitTotal)
    : (reported ?? previous.cacheWrite5m + previous.cacheWrite1h);
  const cacheWrite1h = hasSplit ? (split1h ?? 0) : Math.min(previous.cacheWrite1h, written);

  return {
    input: count(usage.input_tokens) ?? previous.input,
    cacheWrite5m: written - cacheWrite1h,
    cacheWrite1h,
    cacheRead: count(usage.cache_read_input_tokens) ?? previous.cacheRead,
    output: count(usage.output_tokens) ?? previous.output,
    webSearches: count(record(usage.server_tool_use).web_search_requests) ?? previous.webSearches,
  };
}

/** Prompts above this size use `price_over_100k` when the model has one (Haiku 5.5). */
export const LONG_PROMPT_TOKENS = 100_000;

/** Everything the model read: what `price_over_100k` is decided on. */
export function promptTokens(tokens: Readonly<UsageTokens>): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h;
}

/** Cost in USD from models.yaml prices. Not rounded: rows are summed before they are shown. */
export function costUsd(
  tokens: Readonly<UsageTokens>,
  model: Pick<ModelEntry, 'price' | 'price_over_100k'>,
  webSearchPer1000: number,
): number {
  const price = model.price_over_100k && promptTokens(tokens) > LONG_PROMPT_TOKENS ? model.price_over_100k : model.price;
  const perMillion =
    tokens.input * price.input +
    tokens.cacheWrite5m * price.cache_write_5m +
    tokens.cacheWrite1h * price.cache_write_1h +
    tokens.cacheRead * price.cache_read +
    tokens.output * price.output;
  return perMillion / 1_000_000 + (tokens.webSearches * webSearchPer1000) / 1000;
}

/** utilization from the SDK: a fraction (0.38) or a percentage (38); both read as 38%. */
export function toPercent(utilization: number | null | undefined): number | null {
  if (utilization == null || !Number.isFinite(utilization)) return null;
  const pct = utilization <= 1 ? utilization * 100 : utilization;
  return Math.max(0, Math.min(100, Math.round(pct)));
}
