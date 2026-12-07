import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonRpcPeer, RPC_ERROR, RpcError, appApi, runnerApi } from '../src/index.ts';
import type { AppApi, RunnerApi } from '../src/index.ts';

/** Two peers wired back to back, delivering frames asynchronously like a socket would. */
function pair(opts: { timeoutMs?: number } = {}) {
  const frames: { to: 'app' | 'runner'; text: string }[] = [];
  const errors: string[] = [];
  const app: JsonRpcPeer<AppApi, RunnerApi> = new JsonRpcPeer({
    local: appApi,
    remote: runnerApi,
    send: (text) => {
      frames.push({ to: 'runner', text });
      queueMicrotask(() => void runner.receive(text));
    },
    defaultTimeoutMs: opts.timeoutMs ?? 1000,
    onError: (_e, context) => errors.push(`app: ${context}`),
  });
  const runner: JsonRpcPeer<RunnerApi, AppApi> = new JsonRpcPeer({
    local: runnerApi,
    remote: appApi,
    send: (text) => {
      frames.push({ to: 'app', text });
      queueMicrotask(() => void app.receive(text));
    },
    defaultTimeoutMs: opts.timeoutMs ?? 1000,
    onError: (_e, context) => errors.push(`runner: ${context}`),
  });
  return { app, runner, frames, errors };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('JsonRpcPeer', () => {
  it('sends a request and resolves with the validated result', async () => {
    const { app, runner, frames } = pair();
    runner.handle('auth.status', () => ({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
      apiKeySource: null,
    }));
    await expect(app.request('auth.status', {})).resolves.toEqual({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
      apiKeySource: null,
    });
    expect(JSON.parse(frames[0]!.text)).toEqual({ jsonrpc: '2.0', id: 1, method: 'auth.status', params: {} });
    expect(JSON.parse(frames[1]!.text)).toMatchObject({ jsonrpc: '2.0', id: 1, result: { loggedIn: true } });
  });

  it('works in both directions', async () => {
    const { app, runner } = pair();
    app.handle('permission.request', (p) => ({ behavior: 'deny', message: `no ${p.toolName}` }));
    await expect(
      runner.request('permission.request', { id: 's1', toolUseId: 'toolu_1', toolName: 'Bash', input: { command: 'rm -rf /' } }),
    ).resolves.toEqual({ behavior: 'deny', message: 'no Bash' });
  });

  it('delivers notifications', async () => {
    const { app, runner } = pair();
    const hello = vi.fn();
    app.on('runner.hello', hello);
    const params = { liveSessionIds: ['a'], runnerVersion: '0.0.0', sdkVersion: '0.3.337', workspacesDir: '/workspaces', sessionsDir: '/sessions' };
    runner.notify('runner.hello', params);
    await vi.waitFor(() => expect(hello).toHaveBeenCalledWith(params));
  });

  it('answers method-not-found for a method without a handler', async () => {
    const { app } = pair();
    await expect(app.request('session.close', { id: 's1' })).rejects.toMatchObject({
      code: RPC_ERROR.METHOD_NOT_FOUND,
      message: 'Method not available: session.close',
    });
  });

  it('validates params before sending and on arrival', async () => {
    const { app, runner } = pair();
    runner.handle('workspace.create', ({ name }) => ({ name, path: `/w/${name}`, created: true, gitInitialized: true }));
    await expect(app.request('workspace.create', { name: '../etc' })).rejects.toMatchObject({
      code: RPC_ERROR.INVALID_PARAMS,
    });
    // A raw frame that skips client-side validation is rejected by the receiver.
    const sent: string[] = [];
    const raw = new JsonRpcPeer({ local: runnerApi, remote: appApi, send: (t) => sent.push(t) });
    raw.handle('workspace.create', ({ name }) => ({ name, path: `/w/${name}`, created: true, gitInitialized: true }));
    await raw.receive(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'workspace.create', params: { name: '../etc' } }));
    expect(JSON.parse(sent[0]!)).toMatchObject({ id: 7, error: { code: RPC_ERROR.INVALID_PARAMS } });
  });

  it('passes RpcError codes from handlers and wraps other errors', async () => {
    const { app, runner } = pair();
    runner.handle('session.interrupt', () => {
      throw new RpcError(4040, 'no such session', { id: 's1' });
    });
    runner.handle('session.close', () => {
      throw new Error('boom');
    });
    await expect(app.request('session.interrupt', { id: 's1' })).rejects.toMatchObject({
      code: 4040,
      message: 'no such session',
      data: { id: 's1' },
    });
    await expect(app.request('session.close', { id: 's1' })).rejects.toMatchObject({
      code: RPC_ERROR.INTERNAL_ERROR,
      message: 'boom',
    });
  });

  it('rejects a handler result that breaks the contract', async () => {
    const { app, runner } = pair();
    // @ts-expect-error deliberately wrong result
    runner.handle('session.close', () => ({ ok: false }));
    await expect(app.request('session.close', { id: 's1' })).rejects.toMatchObject({ code: RPC_ERROR.INTERNAL_ERROR });
  });

  it('times out, and waits forever with timeoutMs: null', async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const app = new JsonRpcPeer({ local: appApi, remote: runnerApi, send: (t) => sent.push(t), defaultTimeoutMs: 50 });
    const late = app.request('auth.status', {});
    const forever = app.request('session.close', { id: 's1' }, { timeoutMs: null });
    vi.advanceTimersByTime(60);
    await expect(late).rejects.toMatchObject({ code: RPC_ERROR.TIMEOUT });
    expect(app.pendingCount).toBe(1);
    await app.receive(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }));
    await expect(forever).resolves.toEqual({ ok: true });
  });

  it('rejects pending requests on close and refuses new ones', async () => {
    const app = new JsonRpcPeer({ local: appApi, remote: runnerApi, send: () => {} });
    const pending = app.request('auth.status', {});
    app.close('runner went away');
    await expect(pending).rejects.toMatchObject({
      code: RPC_ERROR.NOT_CONNECTED,
      message: 'auth.status: runner went away',
    });
    await expect(app.request('auth.status', {})).rejects.toMatchObject({ code: RPC_ERROR.NOT_CONNECTED });
  });

  it('answers parse errors and batches with an error and id null', async () => {
    const sent: string[] = [];
    const peer = new JsonRpcPeer({ local: runnerApi, remote: appApi, send: (t) => sent.push(t) });
    await peer.receive('{not json');
    await peer.receive('[]');
    expect(sent.map((s) => JSON.parse(s))).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: RPC_ERROR.PARSE_ERROR, message: 'Parse error' } },
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: RPC_ERROR.INVALID_REQUEST, message: 'Invalid request (batches are not supported)' },
      },
    ]);
  });

  it('reports responses with an unknown id instead of crashing', async () => {
    const { app, errors } = pair();
    await app.receive(JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }));
    expect(errors).toContain('app: unmatched response');
  });
});
