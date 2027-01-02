import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RPC_ERROR } from '@harness/shared';
import type { RunnerHello } from '@harness/shared';
import { AppChannel } from '../src/app-channel.ts';
import type { ExecFn } from '../src/claude-cli.ts';
import { RunnerConnection } from '../src/connection.ts';
import { registerHandlers } from '../src/handlers.ts';
import type { HandlerDeps } from '../src/handlers.ts';
import { SessionService } from '../src/sessions.ts';
import { SECRET, fakeApp, until } from './fake-app.ts';
import { fakeQuery, sessionConfig } from './fake-query.ts';

const log = pino({ level: 'silent' });

const hello = (): RunnerHello => ({ liveSessionIds: [], runnerVersion: '0.0.0', sdkVersion: '0.3.337', workspacesDir: '/workspaces', sessionsDir: '/sessions' });
const fastBackoff = { baseMs: 10, maxMs: 200, jitter: 0 };

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function setup(options: Parameters<typeof fakeApp>[0] & { exec?: ExecFn; idleTimeoutMs?: number; sessions?: HandlerDeps['sessions'] } = {}) {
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
      registerHandlers(peer, {
        config: { workspacesDir: '/nonexistent', claudeConfigDir: '/nonexistent', oauthToken: 'plan-token' },
        exec,
        claudeExecutable: () => '/fake/claude',
        env: {},
        checkLimits: vi.fn(),
        listModels: vi.fn(),
        checkModel: vi.fn(),
        sessions: options.sessions ?? { start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), close: vi.fn(), setPermissionMode: vi.fn(), setModel: vi.fn() },
        snapshots: { take: vi.fn(), list: vi.fn(), compare: vi.fn(), restore: vi.fn() },
      }),
  });
  cleanup.push(app.close, () => connection.stop());
  return { app, connection, exec };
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
    expect(exec).toHaveBeenCalledWith('/fake/claude', ['auth', 'status', '--json'], expect.objectContaining({ env: {}, oauthToken: 'plan-token' }));
  });

  it('reconnects with backoff after the socket drops, and says hello again', async () => {
    const { app, connection } = await setup();
    connection.start();
    await until(() => app.conns.length === 1 && app.conns[0]!.hellos.length === 1);
    app.conns[0]!.socket.terminate();
    await until(() => app.conns.length === 2 && app.conns[1]!.hellos.length === 1);
    expect(connection.connectCount).toBe(2);
  });

  it('a message that it took right before the socket dropped reaches Claude Code once, and app hears that it was taken', async () => {
    const workspacesDir = mkdtempSync(path.join(tmpdir(), 'harness-connection-'));
    mkdirSync(path.join(workspacesDir, 'demo'));
    cleanup.push(async () => rmSync(workspacesDir, { recursive: true, force: true }));
    const { query, queries } = fakeQuery();
    const service = new SessionService({ query, channel: new AppChannel({ log }), workspacesDir, sessionsDir: '/sessions', claudeExecutable: () => '/fake/claude', env: {}, log });
    let drop = true;
    const { app, connection } = await setup({
      sessions: {
        start: (config) => service.start(config),
        send: (...message) => {
          const answer = service.send(...message);
          if (drop) app.conns[0]!.socket.terminate();
          drop = false;
          return answer;
        },
        interrupt: vi.fn(),
        close: vi.fn(),
        setPermissionMode: vi.fn(),
        setModel: vi.fn(),
      },
    });
    connection.start();
    await until(() => app.conns[0]?.hellos.length === 1);
    await app.conns[0]!.peer.request('session.start', { config: sessionConfig({ cwd: path.join(workspacesDir, 'demo') }) });
    const message = { id: 's1', message: 'one', ids: ['7'] };
    await expect(app.conns[0]!.peer.request('session.send', message)).rejects.toMatchObject({ code: RPC_ERROR.NOT_CONNECTED });
    await until(() => app.conns[1]?.hellos.length === 1);
    expect(await app.conns[1]!.peer.request('session.send', message)).toEqual({ ok: true, again: { inTurn: true } });
    expect(await app.conns[1]!.peer.request('session.send', { id: 's1', message: 'two', ids: ['8'] })).toEqual({ ok: true });
    await until(() => queries[0]!.received.length === 2);
    expect(queries[0]!.received).toEqual(['one', 'two']);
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
    // The fake app's first ping would come after 30 s, so the runner presumes a half-open socket and reconnects.
    await until(() => app.conns.length >= 2, 3000);
  });

  it('keeps a connection that goes on sending pings', async () => {
    const { app, connection } = await setup({ idleTimeoutMs: 400, heartbeatMs: 100 });
    connection.start();
    await until(() => app.conns.length === 1);
    await new Promise((r) => setTimeout(r, 1000));
    expect(app.conns).toHaveLength(1);
    expect(connection.connected).toBe(true);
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
