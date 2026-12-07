import type { Logger } from 'pino';
import type { RawData, WebSocket } from 'ws';
import type { z } from 'zod';
import { JsonRpcPeer, RPC_ERROR, RpcError, appApi, runnerApi } from '@harness/shared';
import type { AppApi, RequestOptions, RunnerApi, RunnerHello } from '@harness/shared';

type Connection = {
  id: number;
  socket: WebSocket;
  peer: JsonRpcPeer<AppApi, RunnerApi>;
  connectedAt: number;
  hello: RunnerHello | null;
  alive: boolean;
  heartbeat: ReturnType<typeof setInterval>;
};

export type RunnerStatus = {
  connected: boolean;
  connectedAt: number | null;
  runnerVersion: string | null;
  sdkVersion: string | null;
};

/** WebSocket close code sent to a runner connection that a newer one replaced. */
export const CLOSE_REPLACED = 4000;

/**
 * Holds the one runner connection on /internal. A new connection with a valid secret
 * replaces the current one (its socket is closed), so a runner that reconnects after a
 * half-open socket is never locked out. A ping every `heartbeatMs` drops sockets that
 * stopped answering.
 */
export class RunnerHub {
  readonly #log: Logger;
  readonly #heartbeatMs: number;
  readonly #listeners = new Set<() => void>();
  #current: Connection | null = null;
  #nextId = 1;

  constructor(log: Logger, options: { heartbeatMs?: number } = {}) {
    this.#log = log;
    this.#heartbeatMs = options.heartbeatMs ?? 30_000;
  }

  get status(): RunnerStatus {
    const c = this.#current;
    return {
      connected: c !== null,
      connectedAt: c?.connectedAt ?? null,
      runnerVersion: c?.hello?.runnerVersion ?? null,
      sdkVersion: c?.hello?.sdkVersion ?? null,
    };
  }

  /** Called on every connect, disconnect and hello. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  attach(socket: WebSocket): void {
    const id = this.#nextId++;
    const log = this.#log.child({ runnerConnection: id });
    const peer: JsonRpcPeer<AppApi, RunnerApi> = new JsonRpcPeer({
      local: appApi,
      remote: runnerApi,
      send: (text) => {
        if (socket.readyState !== socket.OPEN) throw new Error('runner socket is not open');
        socket.send(text);
      },
      onError: (error, context) => log.warn({ err: error }, `runner channel: ${context}`),
    });
    const conn: Connection = {
      id,
      socket,
      peer,
      connectedAt: Date.now(),
      hello: null,
      alive: true,
      heartbeat: setInterval(() => {
        if (!conn.alive) {
          log.warn('runner missed a heartbeat; dropping the connection');
          socket.terminate();
          return;
        }
        conn.alive = false;
        socket.ping();
      }, this.#heartbeatMs),
    };
    conn.heartbeat.unref();

    peer.on('runner.hello', (hello) => {
      conn.hello = hello;
      log.info({ liveSessions: hello.liveSessionIds.length, sdkVersion: hello.sdkVersion }, 'runner hello');
      this.#emit();
    });
    // Session traffic arrives from Phase 1 on.
    peer.on('session.event', (p) => log.debug({ session: p.id }, 'session.event (not handled before P1)'));
    peer.on('session.ended', (p) => log.debug({ session: p.id }, 'session.ended (not handled before P1)'));
    peer.on('permission.cancelled', (p) => log.debug({ session: p.id }, 'permission.cancelled (not handled before P1)'));

    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      void peer.receive(rawDataToString(data));
    });
    socket.on('pong', () => {
      conn.alive = true;
    });
    socket.on('close', (code) => this.#detach(conn, `runner disconnected (${code})`));
    socket.on('error', (error) => log.warn({ err: error }, 'runner socket error'));

    const previous = this.#current;
    this.#current = conn;
    log.info('runner connected');
    if (previous) {
      log.info({ replaced: previous.id }, 'replacing the previous runner connection');
      this.#detach(previous, 'replaced by a new runner connection');
      previous.socket.close(CLOSE_REPLACED, 'replaced by a new connection');
    }
    this.#emit();
  }

  request<M extends keyof RunnerApi['requests'] & string>(
    method: M,
    params: z.input<RunnerApi['requests'][M]['params']>,
    options?: RequestOptions,
  ): Promise<z.output<RunnerApi['requests'][M]['result']>> {
    const conn = this.#current;
    if (!conn) return Promise.reject(new RpcError(RPC_ERROR.NOT_CONNECTED, 'The runner is not connected'));
    return conn.peer.request(method, params, options);
  }

  close(): void {
    const conn = this.#current;
    if (!conn) return;
    this.#detach(conn, 'app is shutting down');
    conn.socket.close(1001, 'app is shutting down');
  }

  #detach(conn: Connection, reason: string): void {
    clearInterval(conn.heartbeat);
    conn.peer.close(reason);
    if (this.#current === conn) {
      this.#current = null;
      this.#log.info({ runnerConnection: conn.id, reason }, 'runner connection closed');
      this.#emit();
    }
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

export function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
