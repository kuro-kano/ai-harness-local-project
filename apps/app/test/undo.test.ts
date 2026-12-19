import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { ListedSnapshot } from '@harness/shared';
import { approvals, events, restores, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { browser, connectRunner, login, startHarness, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/** Undo through the public API: the snapshot before a turn, and the screen that restores files. */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
afterEach(() => h.dispose());

async function boot(options: FakeRunnerOptions = {}) {
  h = await startHarness();
  cookie = await login(h);
  runner = await connectRunner(h, options);
}
async function call(method: 'GET' | 'POST', url: string, payload?: object) {
  const res = await h.publicServer.inject({ method, url: `/api${url}`, headers: { ...browser(), cookie }, ...(payload && { payload }) });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
const post = (url: string, payload: object = {}) => call('POST', url, payload);

function addWorkspace(name: string): string {
  const id = newId();
  h.ctx.db.insert(workspaces).values({ id, name }).run();
  return id;
}
async function start(workspaceId: string, agent = 'coder') {
  const res = await post('/tasks', { request: 'Fix the bug', workspaceId, skipPlanner: true, agent });
  expect(res.status).toBe(201);
  return res.body as { taskId: string; sessionId: string };
}

const status = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!.status;
const setStatus = (id: string, to: 'idle' | 'running' | 'waiting' | 'interrupted') => h.ctx.db.update(sessions).set({ status: to }).where(eq(sessions.id, id)).run();
const stored = (id: string) => h.ctx.db.select().from(events).where(eq(events.sessionId, id)).orderBy(events.seq).all();
const failures = (id: string) => stored(id).filter((e) => e.type === 'harness.snapshot_failed').map((e) => e.payloadJson);
const methods = () => runner.calls.map((c) => c.method);

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
async function play(id: string, ...list: object[]) {
  for (const message of list) runner.peer.notify('session.event', { id, message });
  await h.ctx.runner.request('auth.status', {});
}

describe('a snapshot before a turn', () => {
  it('is taken before the first message, and before each one that begins a turn', async () => {
    await boot();
    const { sessionId } = await start(addWorkspace('demo'));
    expect(methods()).toEqual(['session.start', 'session.send']);
    expect(runner.snapshots).toEqual([{ workspace: 'demo', sessionId, after: 1 }]);

    // A message during the turn joins it.
    await play(sessionId, INIT);
    await post(`/sessions/${sessionId}/messages`, { text: 'and the docs' });
    expect(runner.snapshots).toHaveLength(1);

    await play(sessionId, SUCCESS);
    expect(status(sessionId)).toBe('idle');
    await post(`/sessions/${sessionId}/messages`, { text: 'now the tests' });
    expect(methods()).toEqual(['session.start', 'session.send', 'session.send', 'session.send']);
    expect(runner.snapshots.slice(1)).toEqual([{ workspace: 'demo', sessionId, after: 3 }]);

    // Resume after a stop.
    await post(`/sessions/${sessionId}/interrupt`);
    await post(`/sessions/${sessionId}/resume`);
    expect(methods().slice(4)).toEqual(['session.interrupt', 'session.send']);
    expect(runner.snapshots.slice(2)).toEqual([{ workspace: 'demo', sessionId, after: 5 }]);
    expect(failures(sessionId)).toEqual([]);
  });

  it('is taken when the budget card is answered, because the turn before it is over', async () => {
    await boot();
    const { sessionId } = await start(addWorkspace('demo'));
    await play(sessionId, INIT, SUCCESS);
    const id = newId();
    h.ctx.db.insert(approvals).values({ id, sessionId, kind: 'budget', requestJson: { exceeded: [{ scope: 'session', capUsd: 1, usedUsd: 2 }] } }).run();
    setStatus(sessionId, 'waiting');
    expect((await post(`/approvals/${id}`, { kind: 'budget', decision: 'add', amountUsd: 5 })).status).toBe(200);
    expect(runner.snapshots).toHaveLength(2);
  });

  it('is not taken for an agent that cannot write', async () => {
    await boot();
    const workspace = addWorkspace('demo');
    const { sessionId } = await start(workspace);
    const row = h.ctx.db.select().from(sessions).where(eq(sessions.id, sessionId)).get()!;
    await play(sessionId, INIT, SUCCESS);
    h.ctx.db.update(sessions).set({ configJson: { ...row.configJson!, tools: ['Read', 'Glob', 'Grep', 'WebFetch'] } }).where(eq(sessions.id, sessionId)).run();
    await post(`/sessions/${sessionId}/messages`, { text: 'read it' });
    expect(methods()).toHaveLength(3);
    expect(runner.snapshots).toHaveLength(1);
    // It may be in a turn while files are restored.
    expect((await post('/workspaces/demo/snapshots/1766150000000/restore', { paths: ['a'] })).status).toBe(200);
  });

  it.each([
    [new RpcError(RPC_ERROR.TIMEOUT, 'Stopped after 30 seconds'), { reason: 'timeout', message: 'Stopped after 30 seconds' }],
    [new Error('git write-tree failed'), { reason: 'failed', message: 'git write-tree failed' }],
  ])('the turn goes on without one, and the transcript says so (%s)', async (error, payload) => {
    await boot({ onSnapshot: () => Promise.reject(error) });
    const { sessionId } = await start(addWorkspace('demo'));
    expect(methods()).toEqual(['session.start', 'session.send']);
    expect(status(sessionId)).toBe('running');
    expect(stored(sessionId).map((e) => e.type)).toEqual(['harness.message', 'harness.snapshot_failed']);
    await play(sessionId, INIT, SUCCESS);
    expect((await post(`/sessions/${sessionId}/messages`, { text: 'more' })).status).toBe(200);
    expect(failures(sessionId)).toEqual([payload, payload]);
    // The note comes after the message that it belongs to.
    expect(stored(sessionId).map((e) => e.type).slice(-2)).toEqual(['harness.message', 'harness.snapshot_failed']);
  });

  it('waits for the answer, however long it takes, before the message goes out', async () => {
    let answer = () => {};
    await boot({ onSnapshot: () => new Promise((resolve) => (answer = resolve)) });
    const request = vi.spyOn(h.ctx.runner, 'request');
    const creating = start(addWorkspace('demo'));
    await waitUntil(() => runner.snapshots.length === 1);
    await h.ctx.runner.request('auth.status', {});
    expect(request).toHaveBeenCalledWith('snapshot.take', expect.anything(), { timeoutMs: null });
    expect(methods()).toEqual(['session.start']);
    // The session counts as at work already, so nothing is restored under it.
    expect((await post('/workspaces/demo/snapshots/1766150000000/restore', { paths: ['a'] })).code).toBe('workspace_busy');
    answer();
    await creating;
    expect(methods()).toEqual(['session.start', 'session.send']);
  });

  it('blocks a restore from the moment a later message is on its way', async () => {
    let answer = () => {};
    let slow = false;
    await boot({ onSnapshot: () => (slow ? new Promise<void>((resolve) => (answer = resolve)) : undefined) });
    const { sessionId } = await start(addWorkspace('demo'));
    await play(sessionId, INIT, SUCCESS);
    slow = true;
    const sending = post(`/sessions/${sessionId}/messages`, { text: 'more' });
    await waitUntil(() => runner.snapshots.length === 2);
    expect((await post('/workspaces/demo/snapshots/1766150000000/restore', { paths: ['a'] })).code).toBe('workspace_busy');
    answer();
    expect((await sending).status).toBe(200);
  });

  it('does not send the message when the runner is gone by then', async () => {
    await boot();
    const { sessionId } = await start(addWorkspace('demo'));
    await play(sessionId, INIT, SUCCESS);
    const request = h.ctx.runner.request.bind(h.ctx.runner);
    h.ctx.runner.request = ((method: 'snapshot.take', ...rest: [never]) =>
      method === 'snapshot.take' ? Promise.reject(new RpcError(RPC_ERROR.NOT_CONNECTED, 'gone')) : request(method, ...rest)) as typeof request;
    expect((await post(`/sessions/${sessionId}/messages`, { text: 'more' })).code).toBe('runner_offline');
    expect(methods()).toHaveLength(2);
    expect([status(sessionId), failures(sessionId)]).toEqual(['idle', []]);
  });
});

describe('the undo screen', () => {
  const next = { first: 'a.ts', deleted: 0, changed: 1, added: 0 };
  const info = (id: string, sessionId: string | null, overrides: Partial<ListedSnapshot> = {}): ListedSnapshot => ({ id, takenAt: Number(id), sessionId, files: 3, skipped: [], skippedCount: 0, next, differs: 2, ...overrides });

  it('lists the snapshots with the session and the task that each came before', async () => {
    const list: ListedSnapshot[] = [];
    await boot({ snapshots: { list: () => list } });
    const { taskId, sessionId } = await start(addWorkspace('demo'));
    const main = { id: sessionId, role: 'main', key: 'main', taskId, taskTitle: 'Fix the bug' };
    list.push(
      info('1766150000003', null),
      info('1766150000002', 'deleted-session'),
      info('1766150000001', sessionId, { skipped: [{ path: 'big.bin', reason: 'size', bytes: 60_000_000 }], skippedCount: 1 }),
    );
    expect((await call('GET', '/workspaces/demo/snapshots')).body).toEqual({
      snapshots: [
        { ...list[0], session: null, message: null, restore: null },
        { ...list[1], session: null, message: null, restore: null },
        // The message came after a snapshot of that time, so it did not begin this turn.
        { ...list[2], session: main, message: null, restore: null },
      ],
      busy: [main],
    });
    await play(sessionId, INIT, SUCCESS);
    expect((await call('GET', '/workspaces/demo/snapshots')).body.busy).toEqual([]);
  });

  it('names the message that began the turn of each one', async () => {
    const list: ListedSnapshot[] = [];
    await boot({ snapshots: { list: () => list } });
    const workspace = addWorkspace('demo');
    const { sessionId } = await start(workspace);
    const other = await start(workspace);
    h.ctx.db.delete(events).run();
    const T = 1766150000000;
    const say = (id: string, seq: number, at: number, payloadJson: object, type = 'harness.message') => h.ctx.db.insert(events).values({ sessionId: id, seq, type, payloadJson, createdAt: T + at }).run();
    say(sessionId, 1, 0, { origin: 'plan', text: 'You are to build it.', planVersion: 2 });
    say(sessionId, 2, 10, { origin: 'user', text: `  make\n\n hello.py ${'x'.repeat(185)}\u{1F600}${'y'.repeat(50)}`, restored: { from: ['before turn 1'], files: [{ path: 'a', change: 'deleted' }], total: 1 } });
    say(other.sessionId, 1, 15, { origin: 'user', text: 'of another session' });
    say(sessionId, 3, 18, { text: 'not a message' }, 'assistant');
    say(sessionId, 4, 20, { origin: 'harness', text: 'Budget raised. Continue.' });
    list.push(...[25, 19, 5].map((at) => info(String(T + at), sessionId)), info(String(T), other.sessionId));
    const body = (await call('GET', '/workspaces/demo/snapshots')).body as { snapshots: { message: object | null }[] };
    expect(body.snapshots.map((s) => s.message)).toEqual([
      { origin: 'harness', text: 'Budget raised. Continue.' },
      // One line of 200 characters, without half of the one that takes two.
      { origin: 'user', text: `make hello.py ${'x'.repeat(185)}` },
      { origin: 'plan', text: 'You are to build it.', planVersion: 2 },
      null,
    ]);
  });

  it('says where a restore went, for the snapshot that was saved before it', async () => {
    const list: ListedSnapshot[] = [];
    const file = (path: string) => ({ path, before: 'old', after: 'new' });
    let result = { savedAs: '1766150000003', takenAt: 1766150000001, written: [file('a'), file('b')] };
    await boot({ snapshots: { list: () => list, restore: () => result } });
    addWorkspace('demo');
    addWorkspace('other');
    const restore = (name = 'demo') => post(`/workspaces/${name}/snapshots/1766150000001/restore`, { paths: ['a'] });
    const shown = async () => ((await call('GET', '/workspaces/demo/snapshots')).body as { snapshots: { restore: object | null }[] }).snapshots.map((s) => s.restore);
    list.push(info('1766150000004', null), info('1766150000003', null), info('1766150000001', null));
    expect((await restore()).status).toBe(200);
    expect(await shown()).toEqual([null, { to: 1766150000001, files: 2 }, null]);

    // The files were as in that snapshot again, so the next restore has no other one. The last counts.
    result = { ...result, takenAt: 1766150000000, written: [file('a')] };
    await restore();
    expect(await shown()).toEqual([null, { to: 1766150000000, files: 1 }, null]);
    // One of another workspace, one that changed nothing, and one from before this was stored.
    result = { ...result, savedAs: '1766150000004' };
    await restore('other');
    result = { ...result, written: [] };
    await restore();
    h.ctx.db.update(restores).set({ savedAs: null, restoredTo: null }).where(eq(restores.savedAs, '1766150000003')).run();
    expect(await shown()).toEqual([null, null, null]);
  });

  it('a point that several turns share is about the last of them, and so is a restore to it', async () => {
    const first = Date.now() - 60_000;
    let id = String(first);
    const list: ListedSnapshot[] = [];
    const written = [{ path: 'a', before: 'new', after: 'old' }];
    await boot({ onSnapshot: () => id, snapshots: { list: () => list, restore: () => ({ sessionId: list[0]!.sessionId, takenAt: first, written }) } });
    const workspace = addWorkspace('demo');
    const { sessionId } = await start(workspace);
    list.push(info(id, sessionId));
    const row = async () => ((await call('GET', '/workspaces/demo/snapshots')).body as { snapshots: { takenAt: number; sessionId: string; message: object; session: { id: string } }[] }).snapshots[0]!;
    // The first turn only reads, so the second one begins with the same files.
    await play(sessionId, INIT, SUCCESS);
    expect(await row()).toMatchObject({ sessionId, message: { origin: 'user', text: 'Fix the bug' } });
    const { sessionId: other } = await start(workspace);
    await play(other, INIT, SUCCESS);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const asked = Date.now();
    await post(`/sessions/${other}/messages`, { text: 'now write it' });
    await play(other, INIT, SUCCESS);
    const last = await row();
    expect(last).toMatchObject({ id, sessionId: other, session: { id: other }, message: { origin: 'user', text: 'now write it' } });
    expect(last.message).toEqual({ origin: 'user', text: 'now write it' });
    expect(last.takenAt).toBeGreaterThanOrEqual(asked);

    // A turn after the change has a point of its own.
    const shared = id;
    id = String(Date.now());
    await post(`/sessions/${other}/messages`, { text: 'and the docs' });
    await play(other, INIT, SUCCESS);
    expect(await row()).toEqual(last);
    expect((await post(`/workspaces/demo/snapshots/${shared}/restore`, { paths: ['a'] })).status).toBe(200);
    expect(h.ctx.db.select().from(restores).all()).toMatchObject([{ sessionId: other, turn: 2, restoredTo: last.takenAt }]);
  });

  it('compares and restores', async () => {
    const asked: unknown[] = [];
    const changes = { changes: [{ path: 'a.ts', change: 'deleted' as const }], total: { deleted: 1, changed: 0, added: 0 } };
    const result = { restored: 0, failed: [{ path: 'a.ts', reason: 'folder' as const }], savedAs: '1766150000009' };
    await boot({
      snapshots: {
        compare: (...args) => (asked.push(args), changes),
        restore: (...args) => (asked.push(args), result),
      },
    });
    addWorkspace('demo');
    expect(await call('GET', '/workspaces/demo/snapshots/1766150000001')).toMatchObject({ status: 200, body: changes });
    expect(await post('/workspaces/demo/snapshots/1766150000001/restore', { paths: ['a.ts'] })).toMatchObject({ status: 200, body: result });
    expect(asked).toEqual([['demo', '1766150000001'], ['demo', '1766150000001', ['a.ts']]]);
    for (const payload of [{}, { paths: [] }, { paths: [''] }, { paths: ['a'], force: true }]) {
      expect((await post('/workspaces/demo/snapshots/1766150000001/restore', payload)).status).toBe(400);
    }
    expect((await call('GET', '/workspaces/demo/snapshots/..%2Fother')).status).toBe(400);
    expect(asked).toHaveLength(2);
  });

  it('refuses a restore while a session of any task is in a turn that can write there', async () => {
    const restored: string[] = [];
    await boot({ snapshots: { restore: (name) => (restored.push(name), { restored: 1, failed: [], savedAs: '1766150000009' }) } });
    const workspace = addWorkspace('demo');
    addWorkspace('other');
    const { sessionId } = await start(workspace);
    await start(workspace).then((second) => play(second.sessionId, INIT, SUCCESS));
    const restore = (name = 'demo') => post(`/workspaces/${name}/snapshots/1766150000001/restore`, { paths: ['a.ts'] });

    expect(await restore()).toMatchObject({ status: 409, code: 'workspace_busy' });
    expect((await restore('other')).status).toBe(200);
    // Waiting for an approval is in the middle of a turn, waiting for a budget is not.
    setStatus(sessionId, 'waiting');
    expect((await restore()).code).toBe('workspace_busy');
    h.ctx.db.insert(approvals).values({ id: newId(), sessionId, kind: 'budget', requestJson: { exceeded: [{ scope: 'session', capUsd: 1, usedUsd: 2 }] } }).run();
    expect((await restore()).status).toBe(200);
    for (const now of ['idle', 'interrupted'] as const) {
      setStatus(sessionId, now);
      expect((await restore()).status, now).toBe(200);
    }
    expect(restored).toEqual(['other', 'demo', 'demo', 'demo']);
    expect(h.ctx.db.select().from(tasks).all()).toHaveLength(2);
  });

  it('says what is wrong: no workspace, no snapshot, too slow, no runner', async () => {
    let error: Error = new RpcError(RPC_ERROR.INVALID_PARAMS, 'nothing there');
    const fail = () => {
      throw error;
    };
    await boot({ snapshots: { list: fail, compare: fail, restore: fail } });
    addWorkspace('demo');
    const ask = async () => [
      (await call('GET', '/workspaces/demo/snapshots')),
      (await call('GET', '/workspaces/demo/snapshots/1766150000001')),
      (await post('/workspaces/demo/snapshots/1766150000001/restore', { paths: ['a'] })),
    ].map(({ status, code }) => `${status} ${code}`);
    expect(await ask()).toEqual(['404 workspace_folder_missing', '404 snapshot_not_found', '404 snapshot_not_found']);
    error = new RpcError(RPC_ERROR.TIMEOUT, 'Stopped after 30 seconds');
    expect(await ask()).toEqual(Array(3).fill('504 snapshot_timeout'));
    error = new Error('git failed');
    expect(await ask()).toEqual(Array(3).fill('502 runner_failed'));
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect(await ask()).toEqual(Array(3).fill('503 runner_offline'));
    expect((await call('GET', '/workspaces/nowhere/snapshots')).code).toBe('workspace_not_found');
    expect((await post('/workspaces/nowhere/snapshots/1766150000001/restore', { paths: ['a'] })).code).toBe('workspace_not_found');
  });

  it('needs the login', async () => {
    await boot();
    const res = await h.publicServer.inject({ method: 'GET', url: '/api/workspaces/demo/snapshots', headers: browser() });
    expect(res.statusCode).toBe(401);
  });
});
