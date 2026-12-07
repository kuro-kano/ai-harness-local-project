import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { JsonRpcPeer, appApi, runnerApi } from '@harness/shared';
import type { AppApi, RunnerApi, RunnerHello } from '@harness/shared';
import type { ExecFn } from '../src/claude-cli.ts';
import { RunnerConnection } from '../src/connection.ts';
import { registerHandlers } from '../src/handlers.ts';

const SECRET = 'r'.repeat(64);
const log = pino({ level: 'silent' });

type ServerConn = { socket: WebSocket; auth: string | undefined; hellos: RunnerHello[]; peer: JsonRpcPeer<AppApi, RunnerApi> };

/** A stand-in for app's /internal: checks the secret, records hellos, can call the runner. */
async function fakeApp(options: { accept?: () => boolean } = {}) {
  const conns: ServerConn[] = [];
  let refused = 0;
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (info, done) => {
      const ok = info.req.headers.authorization === `Bearer ${SECRET}` && (options.accept?.() ?? true);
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
    socket.on('message', (data: Buffer) => void conn.peer.receive(data.toString('utf8')));
    socket.on('close', () => conn.peer.close());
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

const hello = (): RunnerHello => ({ liveSessionIds: [], runnerVersion: '0.0.0', sdkVersion: '0.3.337', workspacesDir: '/workspaces' });
const fastBackoff = { baseMs: 10, maxMs: 200, jitter: 0 };

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function setup(options: Parameters<typeof fakeApp>[0] & { exec?: ExecFn; idleTimeoutMs?: number } = {}) {
  const app = await fakeApp(options);
  const exec =
    options.exec ?? vi.fn<ExecFn>(async () => ({ stdout: '{"loggedIn":true,"authMethod":"oauth_token"}', stderr: '', exitCode: 0 }));
  const connection = new RunnerConnection({
    url: app.url,
    secret: SECRET,
    log,
    hello,
    backoff: fastBackoff,
    idleTimeoutMs: options.idleTimeoutMs,
    register: (peer) =>
      registerHandlers(peer, { config: { workspacesDir: '/nonexistent' }, exec, claudeExecutable: () => '/fake/claude', env: {} }),
  });
  cleanup.push(app.close, () => connection.stop());
  return { app, connection, exec };
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('RunnerConnection', () => {
  it('authenticates with the secret, says hello and serves requests', async () => {
    const { app, connection, exec } = await setup();
    connection.start();
    await until(() => app.conns[0]?.hellos.length === 1);
    expect(app.conns[0]?.auth).toBe(`Bearer ${SECRET}`);
    expect(app.conns[0]?.hellos[0]).toEqual(hello());
    expect(connection.connected).toBe(true);

    const status = await app.conns[0]!.peer.request('auth.status', {});
    expect(status).toEqual({ loggedIn: true, authMethod: 'oauth_token', apiProvider: null, apiKeySource: null });
    expect(exec).toHaveBeenCalledWith('/fake/claude', ['auth', 'status', '--json'], expect.objectContaining({ env: {} }));
  });

  it('reconnects with backoff after the socket drops, and says hello again', async () => {
    const { app, connection } = await setup();
    connection.start();
    await until(() => app.conns.length === 1 && app.conns[0]!.hellos.length === 1);
    app.conns[0]!.socket.terminate();
    await until(() => app.conns.length === 2 && app.conns[1]!.hellos.length === 1);
    expect(connection.connectCount).toBe(2);
  });

  it('keeps retrying while app refuses the secret, then connects', async () => {
    let accept = false;
    const { app, connection } = await setup({ accept: () => accept });
    connection.start();
    await until(() => app.refused() >= 3);
    expect(connection.connected).toBe(false);
    accept = true;
    await until(() => app.conns[0]?.hellos.length === 1);
  });

  it('backs off to the longest delay when app replaces it (close 4000)', async () => {
    const { app, connection } = await setup();
    connection.start();
    await until(() => app.conns.length === 1 && app.conns[0]!.hellos.length === 1);
    const closedAt = Date.now();
    app.conns[0]!.socket.close(4000, 'replaced by a new connection');
    await until(() => app.conns.length === 2, 3000);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(fastBackoff.maxMs - 20);
  });

  it('drops a connection that stops sending pings', async () => {
    const { app, connection } = await setup({ idleTimeoutMs: 80 });
    connection.start();
    await until(() => app.conns.length === 1);
    // The fake app never pings, so the runner presumes a half-open socket and reconnects.
    await until(() => app.conns.length >= 2, 3000);
  });

  it('stops cleanly and does not reconnect', async () => {
    const { app, connection } = await setup();
    connection.start();
    await until(() => app.conns[0]?.hellos.length === 1);
    await connection.stop();
    expect(connection.connected).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(app.conns).toHaveLength(1);
  });
});
