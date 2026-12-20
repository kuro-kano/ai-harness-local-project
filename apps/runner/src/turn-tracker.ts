import { randomUUID } from 'node:crypto';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

export type TurnListener = {
  /** Claude Code is done with everything it was sent. */
  over(): void;
  /** It does not work any more, or was interrupted, and has not said how the turn ended. */
  unclear(unfinished: number): void;
};

/** How long an end may take that is due now. Claude Code needs a few milliseconds. */
const END_DUE_MS = 30_000;

/** What Claude Code says about one message. Only the tracker needs it. */
export const isLifecycle = (message: SDKMessage): boolean => (message as { type: string }).type === 'command_lifecycle';

type MessageId = NonNullable<SDKUserMessage['uuid']>;

/**
 * Whether a session is in a turn (DESIGN.md "Write lock"): over at an `idle` once every message that it
 * was sent is `completed` or `cancelled`. An `idle` alone can belong to the turn before. The SDK has no
 * type for `command_lifecycle`, so a contract test fails when it changes ("ความต่างของ SDK" row 40).
 * When an end is missing, a timer says so. It never ends the turn.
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
    if (this.#working === false) this.#expectEnd();
    return id;
  }

  /** Takes every message of Claude Code, in order. */
  read(message: SDKMessage): void {
    const { type, subtype, state, command_uuid: id } = message as { type: string; subtype?: string; state?: string; command_uuid?: string };
    if (isLifecycle(message)) {
      if (id !== undefined && (state === 'completed' || state === 'cancelled')) {
        this.#unfinished.delete(id);
        // `idle` comes next, unless another message is in line.
        this.#settle(this.#unfinished.size === 0);
      } else if (state === 'started') this.#goesOn();
    } else if (type === 'system' && subtype === 'session_state_changed') {
      this.#working = state !== 'idle';
      if (this.#working) {
        this.#inTurn = true;
        this.#goesOn();
      } else this.#settle(true);
    }
  }

  /** Claude Code has answered an interrupt, so the turn ends now, or the next message in line starts. */
  interrupted(): void {
    if (this.#inTurn) this.#expectEnd();
  }

  /** The process is gone, and the turn with it. */
  end(): void {
    clearTimeout(this.#timer);
    this.#inTurn = this.#unclear = false;
  }

  #settle(endIsDue: boolean): void {
    if (this.#working === false && this.#unfinished.size === 0) {
      const was = this.#inTurn;
      this.end();
      if (was) this.#listener.over();
    } else if (endIsDue) this.#expectEnd();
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
