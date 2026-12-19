import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { JsonRpcPeer, appApi, runnerApi } from '@harness/shared';
import type { AppApi, RunnerApi, RunnerHello } from '@harness/shared';

export const SECRET = 'r'.repeat(64);

export type AppPeer = JsonRpcPeer<AppApi, RunnerApi>;
export type ServerConn = { socket: WebSocket; auth: string | undefined; hellos: RunnerHello[]; peer: AppPeer };

/**
 * A stand-in for app's /internal: checks the secret, records hellos, can call the runner. Like
 * RunnerHub it pings every 30 s and drops a socket that did not answer the ping before: the runner
 * gives up a connection without pings after 75 s, in the middle of a long test file too.
 */
export async function fakeApp(options: { secret?: string; accept?: () => boolean; onPeer?: (peer: AppPeer) => void; heartbeatMs?: number } = {}) {
  const conns: ServerConn[] = [];
  let refused = 0;
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (info, done) => {
      const ok = info.req.headers.authorization === `Bearer ${options.secret ?? SECRET}` && (options.accept?.() ?? true);
      if (!ok) refused++;
      done(ok, 401);
    },
  });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', (socket, req) => {
    const conn: ServerConn = {
      socket,
      auth: req.headers.authorization,
      hellos: [],
      peer: new JsonRpcPeer({ local: appApi, remote: runnerApi, send: (text) => socket.send(text) }),
    };
    conn.peer.on('runner.hello', (hello) => {
      conn.hellos.push(hello);
    });
    options.onPeer?.(conn.peer);
    socket.on('message', (data: Buffer) => void conn.peer.receive(data.toString('utf8')));
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, options.heartbeatMs ?? 30_000);
    heartbeat.unref();
    socket.on('pong', () => {
      alive = true;
    });
    socket.on('close', () => {
      clearInterval(heartbeat);
      conn.peer.close();
    });
    conns.push(conn);
  });
  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/internal`,
    conns,
    refused: () => refused,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}

export async function until(check: () => boolean, timeoutMs = 3000, what = 'timed out'): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
