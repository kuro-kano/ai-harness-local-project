import type { Logger } from 'pino';
import type { RawData, WebSocket } from 'ws';
import type { z } from 'zod';
import { JsonRpcPeer, RPC_ERROR, RpcError, appApi, runnerApi } from '@harness/shared';
import type {
  AppApi,
  HarnessCallParams,
  HarnessCallResult,
  PermissionCancelledParams,
  PermissionRequestParams,
  PermissionResult,
  RequestOptions,
  RunnerApi,
  RunnerHello,
  RunnerTurnsParams,
  SessionEndedParams,
} from '@harness/shared';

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

/** What sessions in the runner tell app. Set once, by the session core. */
export type SessionTraffic = {
  hello(hello: RunnerHello): void;
  /** Once per connection, after everything that the runner had kept for app. */
  turns(params: RunnerTurnsParams): void;
  turnOver(id: string): void;
  turnUnclear(id: string): void;
  event(id: string, message: unknown): void;
  ended(params: SessionEndedParams): void;
  permissionRequest(params: PermissionRequestParams): Promise<PermissionResult>;
  permissionCancelled(params: PermissionCancelledParams): void;
  harnessCall(params: HarnessCallParams): Promise<HarnessCallResult>;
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
  #traffic: SessionTraffic | null = null;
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

  /** What the connected runner said about itself; null until its runner.hello. */
  get hello(): RunnerHello | null {
    return this.#current?.hello ?? null;
  }

  serve(traffic: SessionTraffic): void {
    this.#traffic = traffic;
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
      this.#traffic?.hello(hello);
      this.#emit();
    });
    peer.on('runner.turns', (p) => this.#traffic?.turns(p));
    peer.on('session.turnOver', (p) => this.#traffic?.turnOver(p.id));
    peer.on('session.turnUnclear', (p) => this.#traffic?.turnUnclear(p.id));
    peer.on('session.event', (p) => this.#traffic?.event(p.id, p.message));
    peer.on('session.ended', (p) => this.#traffic?.ended(p));
    peer.on('permission.cancelled', (p) => this.#traffic?.permissionCancelled(p));
    peer.handle('permission.request', (p) => {
      if (!this.#traffic) throw new Error('no session core');
      return this.#traffic.permissionRequest(p);
    });
    peer.handle('harness.call', (p) => {
      if (!this.#traffic) throw new Error('no session core');
      return this.#traffic.harnessCall(p);
    });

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
