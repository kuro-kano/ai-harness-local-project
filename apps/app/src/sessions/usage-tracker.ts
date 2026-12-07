import type { UsageTokens } from '@harness/shared';
import { normalizeAnthropicUsage } from '@harness/shared';
import { messageUsage } from '../gateway/usage.ts';
import { isRecord } from './messages.ts';
import type { SdkMessage } from './messages.ts';

/** One API message: the counts seen so far, and its ledger row once it is stored. */
export type TrackedMessage = { model: string | null; tokens: UsageTokens; rowId: number | null };

/** The model name of messages Claude Code writes itself, for example about a failed call. */
const SYNTHETIC = '<synthetic>';

/**
 * Usage of one plan session from its SDK messages (DESIGN.md "Ledger ในโหมด subscription"). The
 * SDK repeats an API message once per content block with counts that are not final, so counts
 * are kept per message id and only grow.
 */
export class UsageTracker {
  readonly #messages = new Map<string, TrackedMessage>();
  #open: { id: string; message: TrackedMessage } | null = null;

  /** The API message whose ledger row must be written because of this SDK message, if any. */
  read(message: SdkMessage): TrackedMessage | null {
    if (message.type === 'stream_event') return isRecord(message.event) ? this.#readEvent(message.event) : null;
    if (message.type === 'assistant') return this.#sight(message.message)?.changed ?? null;
    if (message.type === 'result') {
      this.#messages.clear();
      this.#open = null;
    }
    return null;
  }

  /** Events may be missing from here on: a message_delta must not land on an older message. */
  gap(): void {
    this.#open = null;
  }

  #readEvent(event: Record<string, unknown>): TrackedMessage | null {
    if (event.type === 'message_start') {
      this.#open = null;
      const seen = this.#sight(event.message);
      if (seen) this.#open = { id: seen.id, message: seen.message };
      return seen?.changed ?? null;
    }
    if (event.type === 'message_stop') this.#open = null;
    // It carries no id, so it belongs to the open message.
    if (event.type !== 'message_delta' || !this.#open || !isRecord(event.usage)) return null;
    const { message } = this.#open;
    return grow(message, normalizeAnthropicUsage(event.usage, message.tokens));
  }

  #sight(raw: unknown): { id: string; message: TrackedMessage; changed: TrackedMessage | null } | null {
    const usage = messageUsage(raw);
    const id = isRecord(raw) ? raw.id : null;
    if (typeof id !== 'string' || !usage || usage.model === SYNTHETIC) return null;
    if (this.#open && this.#open.id !== id) this.#open = null;
    const known = this.#messages.get(id);
    if (known) return { id, message: known, changed: grow(known, usage.tokens) };
    const message = { ...usage, rowId: null };
    this.#messages.set(id, message);
    return { id, message, changed: message };
  }
}

/** Raises each count to the larger value. Null when nothing changed and the row exists. */
function grow(message: TrackedMessage, next: UsageTokens): TrackedMessage | null {
  const { tokens } = message;
  // The 5m and 1h parts belong together: only one of the two messages may know the split.
  const writes = next.cacheWrite5m + next.cacheWrite1h >= tokens.cacheWrite5m + tokens.cacheWrite1h ? next : tokens;
  const larger: UsageTokens = {
    input: Math.max(tokens.input, next.input),
    cacheWrite5m: writes.cacheWrite5m,
    cacheWrite1h: writes.cacheWrite1h,
    cacheRead: Math.max(tokens.cacheRead, next.cacheRead),
    output: Math.max(tokens.output, next.output),
    webSearches: Math.max(tokens.webSearches, next.webSearches),
  };
  const same = (Object.keys(larger) as (keyof UsageTokens)[]).every((k) => larger[k] === tokens[k]);
  message.tokens = larger;
  return same && message.rowId !== null ? null : message;
}
