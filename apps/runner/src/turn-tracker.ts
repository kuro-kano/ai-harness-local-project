import { randomUUID } from 'node:crypto';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

export type TurnListener = {
  /** Claude Code is done with everything it was sent. */
  over(): void;
  /** It has been idle for a while with messages that have no end. */
  unclear(unfinished: number): void;
};

/** How long Claude Code may be idle with a message that has no end. It needs a few milliseconds. */
const END_DUE_MS = 30_000;

/** What Claude Code says about one message. Only the tracker needs it. */
export const isLifecycle = (message: SDKMessage): boolean => (message as { type: string }).type === 'command_lifecycle';

type MessageId = NonNullable<SDKUserMessage['uuid']>;

/**
 * Whether a session is in a turn (DESIGN.md "Write lock"): over at an `idle` once every message that it
 * was sent is `completed` or `cancelled`. An `idle` alone can belong to the turn before. The SDK has no
 * type for `command_lifecycle`, so a contract test fails when it changes ("ความต่างของ SDK" row 40).
 * When Claude Code stays idle and an end is still missing, a timer says so. It never ends the turn, and it
 * never runs while Claude Code works, however long that takes: a long turn, a compaction, or an interrupt
 * that has not stopped it yet.
 */
export class TurnTracker {
  readonly #listener: TurnListener;
  readonly #endDueMs: number;
  /** Messages without an end. */
  readonly #unfinished = new Set<string>();
  /** The last `session_state_changed`. Null before the first: Claude Code is starting. */
  #working: boolean | null = null;
  #inTurn = false;
  #unclear = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(listener: TurnListener, endDueMs = END_DUE_MS) {
    this.#listener = listener;
    this.#endDueMs = endDueMs;
  }

  get inTurn(): boolean {
    return this.#inTurn;
  }

  /** The listener has been told that the end is missing, and nothing has happened since. */
  get unclear(): boolean {
    return this.#unclear;
  }

  /** The id for the next message. */
  sent(): MessageId {
    const id = randomUUID();
    this.#unfinished.add(id);
    this.#inTurn = true;
    // An idle Claude Code starts on it at once. One that is starting may take its time.
    this.#settle();
    return id;
  }

  /** Takes every message of Claude Code, in order. */
  read(message: SDKMessage): void {
    const { type, subtype, state, command_uuid: id } = message as { type: string; subtype?: string; state?: string; command_uuid?: string };
    if (isLifecycle(message)) {
      if (id !== undefined && (state === 'completed' || state === 'cancelled')) {
        this.#unfinished.delete(id);
        // With another one missing, the time goes on from the `idle`.
        if (this.#unfinished.size === 0) this.#settle();
      } else if (state === 'started') this.#goesOn();
    } else if (type === 'system' && subtype === 'session_state_changed') {
      this.#working = state !== 'idle';
      if (this.#working) {
        this.#inTurn = true;
        this.#goesOn();
      } else this.#settle();
    }
  }

  /** The process is gone, and the turn with it. */
  end(): void {
    clearTimeout(this.#timer);
    this.#inTurn = this.#unclear = false;
  }

  #settle(): void {
    if (this.#working !== false) return;
    if (this.#unfinished.size > 0) return this.#expectEnd();
    const was = this.#inTurn;
    this.end();
    if (was) this.#listener.over();
  }

  #goesOn(): void {
    clearTimeout(this.#timer);
    this.#unclear = false;
  }

  #expectEnd(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#unclear = true;
      this.#listener.unclear(this.#unfinished.size);
    }, this.#endDueMs);
  }
}
