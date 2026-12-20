import type { Logger } from 'pino';
import type { z } from 'zod';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { AppApi, HarnessCallParams, HarnessCallResult, PermissionRequestParams, PermissionResult, RunnerTurnsParams, SessionEndedParams } from '@harness/shared';
import type { RunnerPeer } from './connection.ts';

type Notification =
  | { method: 'session.event'; params: { id: string; message: unknown } }
  | { method: 'session.ended'; params: SessionEndedParams }
  | { method: 'session.turnOver' | 'session.turnUnclear'; params: { id: string } }
  | { method: 'permission.cancelled'; params: { id: string; toolUseId: string } };

type Buffered = { note: Notification; bytes: number };

const isStreamEvent = ({ note }: Buffered): boolean =>
  note.method === 'session.event' && (note.params.message as { type?: unknown } | null)?.type === 'stream_event';
const isEvent = ({ note }: Buffered): boolean => note.method === 'session.event';

/**
 * What sessions say to app, across reconnects. While app is unreachable, notifications wait
 * in a bounded buffer and are sent in order after the next runner.hello. When the buffer is
 * full, stream_events go first, then the oldest other events. The other notifications are
 * small and always kept.
 */
export class AppChannel {
  readonly #log: Logger;
  readonly #maxBytes: number;
  #peer: RunnerPeer | null = null;
  #buffer: Buffered[] = [];
  #bytes = 0;
  #dropped = { streamEvents: 0, events: 0 };
  readonly #waiting = new Set<() => void>();

  constructor(options: { log: Logger; maxBufferBytes?: number }) {
    this.#log = options.log;
    this.#maxBytes = options.maxBufferBytes ?? 16 * 1024 * 1024;
  }

  /**
   * Sessions that ended while app was away. runner.hello still lists them: otherwise app
   * would mark them interrupted before it reads the result waiting in the buffer.
   */
  get unreportedEndedIds(): string[] {
    return this.#buffer.flatMap(({ note }) => (note.method === 'session.ended' ? [note.params.id] : []));
  }

  /**
   * The connection is up and runner.hello has been sent. `turns` goes out behind what waited: app would
   * otherwise hear that a turn is over before it has read its result. Not through the buffer, where it
   * would be out of date by the next connection.
   */
  attach(peer: RunnerPeer, turns: RunnerTurnsParams): void {
    this.#peer = peer;
    const { streamEvents, events } = this.#dropped;
    if (streamEvents + events > 0) this.#log.warn({ streamEvents, events }, 'events were dropped while app was unreachable');
    this.#dropped = { streamEvents: 0, events: 0 };
    const queued = this.#buffer;
    this.#buffer = [];
    this.#bytes = 0;
    for (const { note } of queued) this.notify(note);
    // A socket that is closing has taken the peer away. The next hello says it again.
    if (this.#peer === peer) {
      try {
        peer.notify('runner.turns', turns);
      } catch (error) {
        this.#log.debug({ err: error }, 'the connection closed before runner.turns');
      }
    }
    for (const wake of [...this.#waiting]) wake();
  }

  detach(): void {
    this.#peer = null;
  }

  notify(note: Notification): void {
    const peer = this.#peer;
    if (peer && !peer.closed) {
      try {
        peer.notify(note.method, note.params);
        return;
      } catch (error) {
        if (error instanceof RpcError && error.code !== RPC_ERROR.NOT_CONNECTED) {
          this.#log.error({ err: error, method: note.method }, 'notification refused');
          return;
        }
        // The socket is closing. Nothing more goes out before the next hello, so the order holds.
        this.#peer = null;
      }
    }
    this.#hold(note);
  }

  /**
   * Asks app about a call; app matches a request that comes again to its card by toolUseId. Once
   * `signal` aborts, the answer no longer matters: app is told to drop the card.
   */
  async requestPermission(params: PermissionRequestParams, signal: AbortSignal): Promise<PermissionResult> {
    try {
      const { answer, asked } = await this.#ask('permission.request', params, signal);
      if (answer) return answer;
      if (asked) this.notify({ method: 'permission.cancelled', params: { id: params.id, toolUseId: params.toolUseId } });
      return { behavior: 'deny', message: 'The call was cancelled.' };
    } catch (error) {
      this.#log.error({ err: error, session: params.id, tool: params.toolName }, 'permission.request failed; denying the call');
      return { behavior: 'deny', message: 'The harness could not ask the user for approval.' };
    }
  }

  /** Passes a call of a harness tool to app, which knows one that comes again by its toolUseId. The model reads the answer. */
  async harnessCall(params: HarnessCallParams, signal: AbortSignal): Promise<HarnessCallResult> {
    try {
      return (await this.#ask('harness.call', params, signal)).answer ?? { content: 'The call was cancelled.', isError: true };
    } catch (error) {
      this.#log.error({ err: error, session: params.id, tool: params.tool }, 'harness.call failed');
      return { content: 'The harness could not handle this call.', isError: true };
    }
  }

  /**
   * Waits for an answer as long as it takes. If the connection drops, the same request is sent again
   * after the next hello. No answer once `signal` aborts; `asked` says whether app has heard of it.
   */
  async #ask<M extends 'permission.request' | 'harness.call'>(
    method: M,
    params: z.input<AppApi['requests'][M]['params']>,
    signal: AbortSignal,
  ): Promise<{ answer: z.output<AppApi['requests'][M]['result']> | null; asked: boolean }> {
    let asked = false;
    let onAbort = () => {};
    const aborted = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted');
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      for (;;) {
        if (!(await this.#connected(aborted))) return { answer: null, asked };
        const peer = this.#peer;
        if (!peer) continue;
        asked = true;
        try {
          const answer = await Promise.race([peer.request(method, params, { timeoutMs: null }), aborted]);
          return { answer: answer === 'aborted' ? null : answer, asked };
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== RPC_ERROR.NOT_CONNECTED) throw error;
          if (this.#peer === peer) this.#peer = null;
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Waits for a connection; false when the request was aborted first. */
  async #connected(aborted: Promise<'aborted'>): Promise<boolean> {
    let wake = () => {};
    const ready = new Promise<'ready'>((resolve) => (wake = () => resolve('ready')));
    if (this.#peer && !this.#peer.closed) wake();
    else this.#waiting.add(wake);
    try {
      // `aborted` comes first, so it wins when both are already settled.
      return (await Promise.race([aborted, ready])) === 'ready';
    } finally {
      this.#waiting.delete(wake);
    }
  }

  #hold(note: Notification): void {
    const item = { note, bytes: Buffer.byteLength(JSON.stringify(note.params)) };
    this.#buffer.push(item);
    this.#bytes += item.bytes;
    if (this.#bytes <= this.#maxBytes) return;
    this.#dropped.streamEvents += this.#drop(isStreamEvent, Infinity);
    this.#dropped.events += this.#drop(isEvent, this.#bytes - this.#maxBytes);
  }

  /** Drops matching items, oldest first, until `excess` bytes are gone. Returns how many. */
  #drop(match: (item: Buffered) => boolean, excess: number): number {
    if (excess <= 0) return 0;
    const before = this.#buffer.length;
    let freed = 0;
    this.#buffer = this.#buffer.filter((item) => {
      if (freed >= excess || !match(item)) return true;
      freed += item.bytes;
      return false;
    });
    this.#bytes -= freed;
    return before - this.#buffer.length;
  }
}
