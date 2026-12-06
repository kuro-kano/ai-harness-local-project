import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { RUNNER_CHANNEL_PATH } from '@harness/shared';
import { CLOSE_REPLACED } from '../src/services/runner-hub.ts';
import { OAUTH_STATUS, TEST_RUNNER_SECRET, browser, connectRunner, login, startHarness, waitUntil } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

describe('WS /ws (browser events)', () => {
  it('needs the session cookie and the page Origin', async () => {
    h = await startHarness();
    await h.publicServer.ready();
    const cookie = await login(h);
    await expect(h.publicServer.injectWS('/ws', { headers: browser() })).rejects.toThrow('401');
    await expect(
      h.publicServer.injectWS('/ws', { headers: { host: 'localhost:3000', origin: 'http://evil.example', cookie } }),
    ).rejects.toThrow('403');
    await expect(h.publicServer.injectWS('/ws', { headers: { host: 'localhost:3000', cookie } })).rejects.toThrow('403');
    await expect(
      h.publicServer.injectWS('/ws', { headers: { host: 'evil.example', origin: 'http://evil.example', cookie } }),
    ).rejects.toThrow('403');
    expect(h.ctx.events.size).toBe(0);
  });

  it('delivers events to a logged-in tab', async () => {
    h = await startHarness();
    await h.publicServer.ready();
    const cookie = await login(h);
    const ws = await h.publicServer.injectWS('/ws', { headers: { ...browser(), cookie } });
    const received = new Promise<string>((resolve) => ws.once('message', (data: Buffer) => resolve(data.toString())));
    await waitUntil(() => h!.ctx.events.size === 1);
    h.ctx.events.broadcast({ type: 'usage.updated', taskId: null });
    expect(JSON.parse(await received)).toEqual({ type: 'usage.updated', taskId: null });
    ws.terminate();
  });
});

describe('runner channel on /internal', () => {
  it('refuses a missing or wrong RUNNER_SECRET', async () => {
    h = await startHarness();
    await h.internalServer.ready();
    await expect(h.internalServer.injectWS(RUNNER_CHANNEL_PATH, { headers: {} })).rejects.toThrow('401');
    await expect(connectRunner(h, { secret: 'x'.repeat(64) })).rejects.toThrow('401');
    expect(h.ctx.runner.status.connected).toBe(false);
  });

  it('is not served on the public port', async () => {
    h = await startHarness();
    await h.publicServer.ready();
    await expect(h.publicServer.injectWS(RUNNER_CHANNEL_PATH, { headers: browser() })).rejects.toThrow('404');
  });

  it('records runner.hello and answers requests', async () => {
    h = await startHarness();
    const runner = await connectRunner(h, { runnerVersion: '1.2.3' });
    expect(h.ctx.runner.status).toMatchObject({ connected: true, runnerVersion: '1.2.3', sdkVersion: '0.0.0-sdk' });
    await expect(h.ctx.runner.request('auth.status', {})).resolves.toEqual(OAUTH_STATUS);
    expect(runner.authStatusCalls).toBe(1);
  });

  it('replaces the old connection when a runner reconnects, closing it with 4000', async () => {
    h = await startHarness();
    const old = await connectRunner(h, { runnerVersion: 'old', authStatus: () => ({ ...OAUTH_STATUS, authMethod: 'old' }) });
    const fresh = await connectRunner(h, { runnerVersion: 'new', authStatus: () => ({ ...OAUTH_STATUS, authMethod: 'new' }) });

    expect(await old.closed).toMatchObject({ code: CLOSE_REPLACED });
    expect(h.ctx.runner.status).toMatchObject({ connected: true, runnerVersion: 'new' });
    const status = await h.ctx.runner.request('auth.status', {});
    expect(status.authMethod).toBe('new');
    expect(old.authStatusCalls).toBe(0);
    expect(fresh.authStatusCalls).toBe(1);
  });

  it('marks the runner offline when its socket closes (real loopback socket)', async () => {
    // injectWS's in-memory streams never emit the TCP close that ws waits for, so this
    // one connects over 127.0.0.1 like the real runner does.
    h = await startHarness();
    await h.internalServer.listen({ host: '127.0.0.1', port: 0 });
    const { port } = h.internalServer.server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}${RUNNER_CHANNEL_PATH}`, {
      headers: { authorization: `Bearer ${TEST_RUNNER_SECRET}` },
    });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    await waitUntil(() => h!.ctx.runner.status.connected);
    socket.close(1000);
    await waitUntil(() => !h!.ctx.runner.status.connected);
    await expect(h.ctx.runner.request('auth.status', {})).rejects.toThrow('not connected');
  });

  it('drops a runner that stops answering pings', async () => {
    h = await startHarness({ heartbeatMs: 20 });
    const runner = await connectRunner(h);
    // A half-open socket: the client stops reading, so pongs never come back.
    (runner.socket as unknown as { _socket: { pause(): void } })._socket.pause();
    await waitUntil(() => !h!.ctx.runner.status.connected, 3000);
  });
});
