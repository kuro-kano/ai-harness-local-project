import WebSocket from 'ws';
import type { RawData } from 'ws';
import type { Logger } from 'pino';
import { JsonRpcPeer, RPC_ERROR, RpcError, appApi, runnerApi } from '@harness/shared';
import type { AppApi, RunnerApi, RunnerHello } from '@harness/shared';
import { backoffDelay } from './backoff.ts';
import type { BackoffOptions } from './backoff.ts';

export type RunnerPeer = JsonRpcPeer<RunnerApi, AppApi>;

export type ConnectionOptions = {
  url: string;
  secret: string;
  log: Logger;
  /** Registers the runner's request handlers on each new peer. */
  register: (peer: RunnerPeer) => void;
  hello: () => RunnerHello;
  /** After runner.hello went out: whatever waited for app can be sent now. */
  onReady?: (peer: RunnerPeer) => void;
  onClosed?: () => void;
  backoff?: BackoffOptions;
  /**
   * app pings every 30 s; with no ping for this long the socket is presumed half-open
   * and dropped so the runner reconnects.
   */
  idleTimeoutMs?: number;
};

/** Close code app uses when a newer runner connection replaced this one. */
const CLOSE_REPLACED = 4000;

/**
 * The runner's side of the channel: connects to APP_INTERNAL_URL with RUNNER_SECRET,
 * speaks JSON-RPC 2.0 both ways, sends runner.hello on every connect and reconnects
 * with exponential backoff.
 */
export class RunnerConnection {
  readonly #opts: ConnectionOptions;
  #socket: WebSocket | null = null;
  #peer: RunnerPeer | null = null;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #stopped = true;
  #connects = 0;

  constructor(options: ConnectionOptions) {
    this.#opts = options;
  }

  get connected(): boolean {
    return this.#peer !== null && !this.#peer.closed;
  }

  /** Number of successful connections so far (useful in tests and logs). */
  get connectCount(): number {
    return this.#connects;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#idleTimer);
    const socket = this.#socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
      socket.close(1000, 'runner stopping');
      setTimeout(() => {
        socket.terminate();
        resolve();
      }, 2000).unref();
    });
  }

  #connect(): void {
    const { url, secret, log } = this.#opts;
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${secret}` }, handshakeTimeout: 10_000 });
    this.#socket = socket;
    let nextDelay: number | undefined;

    socket.on('open', () => {
      this.#attempt = 0;
      this.#connects += 1;
      const peer: RunnerPeer = new JsonRpcPeer({
        local: runnerApi,
        remote: appApi,
        send: (text) => {
          // ws drops the text without an error when the socket is closing.
          if (socket.readyState !== WebSocket.OPEN) throw new RpcError(RPC_ERROR.NOT_CONNECTED, 'The socket is not open');
          socket.send(text);
        },
        onError: (error, context) => log.warn({ err: error }, `app channel: ${context}`),
      });
      this.#peer = peer;
      this.#opts.register(peer);
      this.#armIdleTimer(socket);
      log.info({ url }, 'connected to app');
      try {
        peer.notify('runner.hello', this.#opts.hello());
      } catch (error) {
        log.error({ err: error }, 'could not send runner.hello');
        socket.terminate();
        return;
      }
      this.#opts.onReady?.(peer);
    });

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      void this.#peer?.receive(rawDataToString(data));
    });

    socket.on('ping', () => this.#armIdleTimer(socket));

    socket.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) log.error('app refused RUNNER_SECRET; check that app and runner use the same value');
      else log.warn({ status: res.statusCode }, 'app refused the runner channel');
      res.resume();
      socket.terminate();
    });

    socket.on('error', (error) => {
      log.debug({ err: error }, 'runner channel error');
    });

    socket.on('close', (code) => {
      clearTimeout(this.#idleTimer);
      this.#peer?.close(`connection closed (${code})`);
      this.#peer = null;
      this.#opts.onClosed?.();
      if (this.#socket === socket) this.#socket = null;
      if (this.#stopped) return;
      if (code === CLOSE_REPLACED) {
        // Another runner took over; wait the longest delay rather than fight over the slot.
        log.warn('app replaced this connection with another runner');
        nextDelay = this.#opts.backoff?.maxMs ?? 30_000;
      }
      this.#scheduleReconnect(nextDelay);
    });
  }

  #scheduleReconnect(delayOverride?: number): void {
    const delay = delayOverride ?? backoffDelay(this.#attempt, this.#opts.backoff);
    this.#attempt += 1;
    this.#opts.log.info({ delayMs: delay, attempt: this.#attempt }, 'reconnecting to app');
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (!this.#stopped) this.#connect();
    }, delay);
  }

  #armIdleTimer(socket: WebSocket): void {
    clearTimeout(this.#idleTimer);
    const timeout = this.#opts.idleTimeoutMs ?? 75_000;
    this.#idleTimer = setTimeout(() => {
      this.#opts.log.warn('no heartbeat from app; dropping the connection');
      socket.terminate();
    }, timeout);
    this.#idleTimer.unref();
  }
}

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
