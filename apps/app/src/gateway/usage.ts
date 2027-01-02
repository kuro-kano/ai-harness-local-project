import { normalizeAnthropicUsage } from '@harness/shared';
import type { UsageTokens } from '@harness/shared';
import { SseParser } from './sse.ts';
import type { ServerSentEvent } from './sse.ts';

export type MeteredUsage = {
  /** The model the response names. */
  model: string | null;
  tokens: UsageTokens;
};

/** Reads usage from a Messages response while its bytes pass through. */
export interface UsageMeter {
  push(chunk: Uint8Array): void;
  /** After the last chunk, or when the response was cut. */
  end(): void;
  /** The response said it is finished: `usage` is final although the stream may still be open. */
  readonly complete: boolean;
  /** What is known so far; null when the response has not given any usage. */
  readonly usage: MeteredUsage | null;
}

type Json = Record<string, unknown>;

function parseObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

/** `usage` and `model` of a whole message: a JSON response, or the one in message_start. */
export function messageUsage(message: unknown): MeteredUsage | null {
  const m = message as Json | null | undefined;
  if (typeof m !== 'object' || m === null || typeof m.usage !== 'object' || m.usage === null) return null;
  return { model: typeof m.model === 'string' && m.model ? m.model : null, tokens: normalizeAnthropicUsage(m.usage) };
}

/**
 * Whether a call of a session goes on with its conversation. Those have tools. What Claude Code asks beside it has
 * none, such as the one token that it checks a model with, and says nothing about how long the conversation is. In
 * the bytes, because a body can be megabytes: inside a text of the conversation the quotes would be escaped.
 */
export const isConversation = (body: Buffer | undefined): boolean => body?.includes('"tools":[{') ?? false;

const METERED_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', '']);

/** message_start gives the input side; message_delta's counts are cumulative, so they win. */
export class SseUsageMeter implements UsageMeter {
  readonly #parser = new SseParser();
  complete = false;
  usage: MeteredUsage | null = null;

  push(chunk: Uint8Array): void {
    for (const event of this.#parser.push(chunk)) this.#read(event);
  }

  end(): void {
    for (const event of this.#parser.end()) this.#read(event);
  }

  #read(event: ServerSentEvent): void {
    // Most events are text deltas; there is no need to parse their JSON.
    if (!METERED_EVENTS.has(event.event)) return;
    const data = parseObject(event.data);
    if (data?.type === 'message_start') {
      this.usage = messageUsage(data.message) ?? this.usage;
    } else if (data?.type === 'message_delta' && typeof data.usage === 'object' && data.usage !== null) {
      this.usage = { model: this.usage?.model ?? null, tokens: normalizeAnthropicUsage(data.usage, this.usage?.tokens) };
    } else if (data?.type === 'message_stop') {
      this.complete = true;
    }
  }
}

/** A JSON body can only be read once it is whole, so it is collected while it passes. */
export class JsonUsageMeter implements UsageMeter {
  #chunks: Uint8Array[] = [];
  readonly complete = false;
  usage: MeteredUsage | null = null;

  push(chunk: Uint8Array): void {
    this.#chunks.push(chunk);
  }

  end(): void {
    this.usage = messageUsage(parseObject(Buffer.concat(this.#chunks).toString('utf8')));
    this.#chunks = [];
  }
}

export function createUsageMeter(contentType: string | null): UsageMeter {
  return contentType?.toLowerCase().startsWith('text/event-stream') ? new SseUsageMeter() : new JsonUsageMeter();
}

/**
 * Passes `body` on chunk by chunk and calls `settle` exactly once with the usage seen: when
 * the message is complete (before the client can read that, so its next request already
 * meets the new totals), or when the response ends or breaks.
 */
export async function* meterBody(
  body: AsyncIterable<Uint8Array>,
  meter: UsageMeter,
  settle: (usage: MeteredUsage | null) => void,
): AsyncGenerator<Uint8Array> {
  let settled = false;
  try {
    for await (const chunk of body) {
      meter.push(chunk);
      if (meter.complete && !settled) {
        settled = true;
        settle(meter.usage);
      }
      yield chunk;
    }
  } finally {
    if (!settled) {
      meter.end();
      settle(meter.usage);
    }
  }
}
