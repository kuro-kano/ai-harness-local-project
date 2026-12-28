import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { PlanWorker } from '@harness/shared';
import { events, plans, sessions, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, addReader, browser, connectRunner, login, recordBroadcasts, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/**
 * The write lock, the slots and the queue with a fake runner (DESIGN.md "Worker, คิว และ write lock"). Who
 * goes first is in queue.test.ts. Main is a coder here, so it writes and its workers wait for it.
 */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
let logged: string[] = [];
afterEach(() => h.dispose());

/** The queue looks again this often, so a test can see that time alone frees nothing. */
const CHECK_MS = 20;
async function boot(options: FakeRunnerOptions = {}, root?: string) {
  logged = [];
  h = await startHarness({ root, queueCheckMs: CHECK_MS, limitResumeDelayMs: 0, log: pino({ level: 'warn' }, { write: (line: string) => void logged.push(line) }) });
  addReader(h);
  cookie = await login(h);
  runner = await connectRunner(h, options);
}
/** App stops and starts again on the same data. */
async function restartApp(options: FakeRunnerOptions) {
  const { root } = h;
  await h.close();
  await boot(options, root);
  await settle();
}
/** App is gone in the middle of what it does, and starts again on what it had stored until then. */
async function killApp(options: FakeRunnerOptions) {
  const copy = mkdtempSync(path.join(tmpdir(), 'harness-killed-'));
  cpSync(h.root, copy, { recursive: true });
  await h.dispose();
  await boot(options, copy);
  await settle();
}
/** Only the connection was lost, or the runner was started again. */
async function reconnect(options: FakeRunnerOptions) {
  runner.socket.terminate();
  await waitUntil(() => h.ctx.runner.hello === null);
  runner = await connectRunner(h, options);
  await settle();
}
async function post(url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method: 'POST', url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
/** Long enough for everything that app does in the background to reach the runner and come back. */
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}
const someChecks = () => new Promise((resolve) => setTimeout(resolve, 4 * CHECK_MS));

const init = (id: string) => ({ type: 'system', subtype: 'init', session_id: `sdk-${id}` });
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
const turn = (id: string) => play(id, init(id), SUCCESS, IDLE);

const WORKER: PlanWorker = { key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
async function startTask(workers: Partial<PlanWorker>[] = [{}], agent = 'coder') {
  const known = h.ctx.db.select().from(workspaces).get();
  const workspaceId = known?.id ?? newId();
  if (!known) h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
  const res = await post('/tasks', { request: 'Fix the bug', workspaceId, skipPlanner: true, agent });
  expect(res.status).toBe(201);
  const { taskId, sessionId: main } = res.body as { taskId: string; sessionId: string };
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: workers.map((w) => ({ ...WORKER, ...w })) } }).where(eq(plans.id, plan.id)).run();
  if (status(main) === 'running') await play(main, init(main));
  return { taskId, main };
}
const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
async function spawn(main: string, key = 'w1', args: object = {}) {
  const { content } = await use(main, 'spawn_worker', { key, ...args });
  await settle();
  return { id: h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).get()!.id, content };
}
const report = (id: string, summary: string, as = 'done') => use(id, 'submit_report', { status: as, summary, artifacts: [], open_issues: [] });
/** What main hears about a worker that waits for one that reported blocked, in an answer and in a message. */
const heldBy = (key: string, worker: string) =>
  `${key} reported blocked, so ${worker} does not start. Make ${key} try again with message_worker: ${worker} starts by itself after a report that is done or partial. Or call spawn_worker for ${worker} again to start it anyway, with a new brief if you pass one.`;
const reportBlock = (key: string, as: string, text: string) => `<worker_report key="${key}" status="${as}">\n${text}\n</worker_report>`;
const list = async (main: string) => (await use(main, 'list_workers')).content.split('\n').slice(1);

const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const status = (id: string) => row(id).status;
const statuses = (...ids: string[]) => ids.map(status);
const sent = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.send' && c.id === id ? [c.message] : []));
const methods = (id: string) => runner.calls.filter((c) => c.id === id).map((c) => c.method);
const toSession = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.send' && c.id === id ? [{ message: c.message, synthetic: c.synthetic ?? false }] : []));
const messages = (id: string) =>
  h.ctx.db.select().from(events).where(eq(events.sessionId, id)).orderBy(events.seq).all().filter((e) => e.type === 'harness.message').map((e) => e.payloadJson);
const lastError = async (taskId: string, id: string) => {
  const res = await h.publicServer.inject({ url: `/api/tasks/${taskId}`, headers: { ...browser(), cookie } });
  return (res.json() as { sessions: { id: string; lastError: { code: string } | null }[] }).sessions.find((s) => s.id === id)!.lastError;
};
const LOCK = 'only one session at a time may edit files in this workspace, you included. It starts when the others have ended their turns.';

describe('the write lock', () => {
  it('a worker waits until the turn of main is over: then come the lock, the snapshot and the brief', async () => {
    let file = 'as main found it';
    const taken: string[] = [];
    await boot({ onSnapshot: () => void taken.push(file) });
    const { main } = await startTask();
    const { id: w1, content } = await spawn(main);
    expect(content).toBe(`queued: ${LOCK}`);
    expect(await list(main)).toEqual([`- w1: coder, queued: ${LOCK}`]);
    expect(await use(main, 'message_worker', { key: 'w1', text: 'In src/a.ts.' })).toEqual({ content: 'w1 is in the queue. It gets your message when it starts.' });

    file = 'as main left it';
    // Behind a result there may be more: the turn is over when the runner says so.
    await play(main, SUCCESS);
    expect([...statuses(main, w1), methods(w1).length]).toEqual(['idle', 'queued', 0]);
    await play(main, IDLE);
    expect(status(w1)).toBe('running');
    expect(methods(w1)).toEqual(['session.start', 'session.send']);
    expect(sent(w1)).toEqual(['Write the fix.\n\nIn src/a.ts.']);
    expect(taken).toEqual(['as main found it', 'as main left it']);
    expect(runner.snapshots.at(-1)).toMatchObject({ sessionId: w1, after: runner.calls.length - 1 });
  });

  it('has one session at a time, main first. What the user says to main waits, and is in the transcript at once', async () => {
    await boot();
    const { main } = await startTask([{}, { key: 'w2' }]);
    const [{ id: w1 }, { id: w2 }] = [await spawn(main), await spawn(main, 'w2')];
    await play(main, SUCCESS, IDLE);
    expect(statuses(main, w1, w2)).toEqual(['idle', 'running', 'queued']);

    expect((await post(`/sessions/${main}/messages`, { text: 'and the docs' })).status).toBe(200);
    expect(status(main)).toBe('queued');
    // w1 works, so it belongs to the round that runs (DESIGN.md "ผลของงาน").
    expect(messages(main).at(-1)).toEqual({ origin: 'user', text: 'and the docs', beginsRound: false, unsent: true });
    await play(w1, init(w1));
    await report(w1, 'Fixed.');
    await settle();
    expect(sent(main)).toEqual(['Fix the bug']);

    await play(w1, SUCCESS, IDLE);
    expect(statuses(main, w1, w2)).toEqual(['running', 'done', 'queued']);
    expect(sent(main).slice(1)).toEqual(['and the docs', reportBlock('w1', 'done', 'Fixed.')]);
    expect(messages(main).slice(1)).toMatchObject([{ text: 'and the docs' }, { origin: 'worker' }]);
    expect(messages(main).some((m) => 'unsent' in (m as object))).toBe(false);
    await turn(main);
    expect(statuses(main, w2)).toEqual(['idle', 'running']);
  });

  it('tells every browser when a message that waited goes out, with the seq that it knows: its "รอส่ง" goes away', async () => {
    await boot();
    const { main } = await startTask([{}, { key: 'w2' }]);
    const [{ id: w1 }, { id: w2 }] = [await spawn(main), await spawn(main, 'w2')];
    await play(main, SUCCESS, IDLE);
    expect(statuses(main, w1, w2)).toEqual(['idle', 'running', 'queued']);
    await post(`/sessions/${main}/messages`, { text: 'and the docs' });
    const seen = recordBroadcasts(h);
    const message = (id: string, text: string) =>
      h.ctx.db.select().from(events).where(eq(events.sessionId, id)).all().find((e) => e.type === 'harness.message' && (e.payloadJson as { text: string }).text === text)!;
    // The hub sends it to every tab.
    const told = (id: string, text: string) => {
      const { seq } = message(id, text);
      return seen.filter((e) => e.type === 'session.event' && e.sessionId === id && e.seq === seq).map((e) => (e as { payload: unknown }).payload);
    };
    expect(message(main, 'and the docs').payloadJson).toMatchObject({ unsent: true });

    await play(w1, init(w1));
    await report(w1, 'Fixed.');
    await play(w1, SUCCESS, IDLE);
    expect(status(main)).toBe('running');
    expect(told(main, 'and the docs')).toEqual([message(main, 'and the docs').payloadJson]);
    expect(message(main, 'and the docs').payloadJson).not.toHaveProperty('unsent');

    // The brief of w2 was stored with its session, and a browser read it as one that waits.
    await turn(main);
    expect(status(w2)).toBe('running');
    expect(told(w2, 'Write the fix.')).toEqual([message(w2, 'Write the fix.').payloadJson]);
    expect(message(w2, 'Write the fix.').payloadJson).not.toHaveProperty('unsent');
  });

  it('is nothing to a worker that cannot write', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    expect((await spawn(main)).content).toBe('started');
  });

  it('is still taken after Stop, until Claude Code has ended the turn', async () => {
    await boot();
    const { main } = await startTask();
    const { main: other } = await startTask();
    expect(status(other)).toBe('queued');
    await post(`/sessions/${main}/interrupt`);
    expect((await post(`/sessions/${main}/messages`, { text: 'try it like this' })).status).toBe(200);
    await settle();
    expect([...statuses(main, other), sent(main).length, sent(other).length]).toEqual(['queued', 'queued', 1, 0]);
    await play(main, IDLE);
    expect(statuses(main, other)).toEqual(['queued', 'running']);
    await turn(other);
    expect(sent(main).slice(1)).toEqual(['try it like this']);
  });

  it('a turn that goes on with a message that was in line takes along what came in between', async () => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await play(main, SUCCESS);
    await post(`/sessions/${main}/messages`, { text: 'one more thing' });
    expect(status(main)).toBe('queued');
    await play(main, init(main));
    expect(statuses(main, w1)).toEqual(['running', 'queued']);
    expect(sent(main).slice(1)).toEqual(['one more thing']);
    // It is one turn, with the snapshot from its start.
    expect(runner.snapshots).toHaveLength(1);
  });

  it('an end that crosses with a message is the end of the turn before', async () => {
    let crossing = false;
    await boot({ onSession: (method, id) => void (crossing && method === 'session.send' && runner.peer.notify('session.turnOver', { id })) });
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    crossing = true;
    await post(`/sessions/${main}/messages`, { text: 'wait' });
    await someChecks();
    expect(statuses(main, w1)).toEqual(['running', 'queued']);
    crossing = false;
    await play(main, SUCCESS, IDLE);
    expect(statuses(main, w1)).toEqual(['idle', 'running']);
  });

  it('an end right behind the answer to a message is the end of that message', async () => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    // Both in one piece of data from the socket.
    const send = runner.socket.send.bind(runner.socket);
    const held: string[] = [];
    let holding = false;
    runner.socket.send = ((text: string) => {
      if (!holding) return send(text);
      held.push(text);
      if (held.length === 1) runner.peer.notify('session.ended', { id: main, subtype: null, reason: 'error', error: 'exit code 1' });
      else {
        holding = false;
        const { _socket: socket } = runner.socket as unknown as { _socket: { cork: () => void; uncork: () => void } };
        socket?.cork?.();
        for (const one of held) send(one);
        socket?.uncork?.();
      }
    }) as typeof send;
    holding = true;
    await post(`/sessions/${main}/messages`, { text: 'wait' });
    await settle();
    expect(statuses(main, w1)).toEqual(['error', 'running']);
  });

  it('is free again when a process ends, and when a session does not start', async () => {
    let broken = '';
    await boot({ onSession: (method, id) => (method === 'session.start' && row(id).key === broken ? Promise.reject(new Error('no process')) : undefined) });
    const { main } = await startTask([{}, { key: 'w2' }]);
    const [{ id: w1 }, { id: w2 }] = [await spawn(main), await spawn(main, 'w2')];
    broken = 'w1';
    runner.live.delete(main);
    runner.peer.notify('session.ended', { id: main, subtype: null, reason: 'error', error: 'exit code 1' });
    await settle();
    expect(statuses(main, w1, w2)).toEqual(['error', 'error', 'running']);
  });

  it('a session whose turn comes when the runner goes away keeps its place, and gets its brief once', async () => {
    let gone = true;
    const options: FakeRunnerOptions = { onSession: (method, id) => (gone && method === 'session.start' && row(id).role === 'worker' ? Promise.reject(new RpcError(RPC_ERROR.NOT_CONNECTED, 'gone')) : undefined) };
    await boot(options);
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await play(main, SUCCESS, IDLE);
    await someChecks();
    expect([status(w1), sent(w1).length]).toEqual(['queued', 0]);
    gone = false;
    await reconnect(options);
    expect([status(w1), sent(w1)]).toEqual(['running', ['Write the fix.']]);
  });
});

describe.each([
  ['app', restartApp],
  ['the runner, or a lost connection', reconnect],
])('after a restart of %s', (_who, restart) => {
  it.each([
    ['its process is gone', { liveSessionIds: false, inTurn: false }, 'interrupted', 'running'],
    ['it is in a turn', { liveSessionIds: true, inTurn: true }, 'running', 'queued'],
    ['its turn is over, which app missed', { liveSessionIds: true, inTurn: false }, 'idle', 'running'],
  ] as const)('of a session that was running: %s', async (_, { liveSessionIds, inTurn }, expected, waiting) => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await restart({ liveSessionIds: liveSessionIds ? [main] : [], turns: { inTurn: inTurn ? [main] : [] } });
    expect(statuses(main, w1)).toEqual([expected, waiting]);
    if (waiting === 'queued') await play(main, SUCCESS, IDLE);
    // What was in the queue still is, and goes out once.
    expect([status(w1), sent(w1)]).toEqual(['running', ['Write the fix.']]);
  });

  it('what the user said to a session in the queue goes out too', async () => {
    await boot();
    await startTask();
    const { main: other } = await startTask();
    await post(`/sessions/${other}/messages`, { text: 'and the docs' });
    await restart({});
    expect([status(other), sent(other)]).toEqual(['running', ['Fix the bug\n\nand the docs']]);
  });

  it('a session in the queue stays open', async () => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await play(main, SUCCESS, IDLE);
    await post(`/sessions/${main}/messages`, { text: 'and the docs' });
    await restart({ liveSessionIds: [main, w1], turns: { inTurn: [w1] } });
    expect([...statuses(main, w1), ...methods(main)]).toEqual(['queued', 'running']);
    await play(w1, init(w1));
    await report(w1, 'Fixed.');
    await play(w1, SUCCESS, IDLE);
    expect(methods(main)).toEqual(['session.send', 'session.send']);
  });
});

describe.each([
  ['the connection drops', reconnect],
  ['app restarts', restartApp],
  ['app is killed', killApp],
])('when %s before the runner has answered that it took a message', (_how, restart) => {
  const NEXT = '1766150000009';
  it.each([
    ['it had, and the turn runs', { knows: true, inTurn: true }, { status: 'running', sent: [], snapshot: '1766150000000' }],
    ['it had, and the turn is over', { knows: true, inTurn: false }, { status: 'idle', sent: [], snapshot: '1766150000000' }],
    ['it had not', { knows: false, inTurn: false }, { status: 'running', sent: ['and the docs'], snapshot: NEXT }],
  ])('%s: the message goes out once', async (_, { knows, inTurn }, expected) => {
    let answers = true;
    const taken = new Map<string, string[]>();
    await boot({ taken, onSession: () => (answers ? undefined : new Promise(() => {})) });
    const { main } = await startTask();
    await turn(main);
    answers = false;
    const said = post(`/sessions/${main}/messages`, { text: 'and the docs' });
    await waitUntil(() => sent(main).length === 2);
    if (!knows) taken.clear();
    await restart({ taken, liveSessionIds: [main], turns: { inTurn: inTurn ? [main] : [] }, onSnapshot: () => NEXT });
    await said;
    expect([status(main), sent(main)]).toEqual([expected.status, expected.sent]);
    // Once in the transcript too, with the point that its turn began with.
    expect(messages(main)).toEqual([
      { origin: 'user', text: 'Fix the bug', beginsRound: true, snapshot: '1766150000000' },
      { origin: 'user', text: 'and the docs', beginsRound: true, snapshot: expected.snapshot },
    ]);
    if (expected.status === 'running') await turn(main);
    // Nothing holds the lock.
    const { main: other } = await startTask();
    expect(statuses(main, other)).toEqual(['idle', 'running']);
  });
});

describe('a message that nobody knows whether the runner took', () => {
  /** The runner takes the message that `when` names, and the connection drops before it can say so. */
  const dropping = (when: (id: string, nth: number) => boolean, options: FakeRunnerOptions = {}): FakeRunnerOptions => ({
    ...options,
    onSession: (method, id) => {
      if (method !== 'session.send' || !when(id, sent(id).length)) return;
      runner.socket.terminate();
      return new Promise(() => {});
    },
  });

  it('waits in the queue, where the user sees it, and Stop keeps it there', async () => {
    let main = '';
    const taken = new Map<string, string[]>();
    await boot(dropping((id, nth) => id === main && nth === 2, { taken }));
    ({ main } = await startTask());
    await turn(main);
    const seen = recordBroadcasts(h);
    expect((await post(`/sessions/${main}/messages`, { text: 'and the docs' })).status).toBe(200);
    expect(status(main)).toBe('queued');
    expect(seen).toContainEqual(expect.objectContaining({ type: 'session.event', eventType: 'harness.message', payload: expect.objectContaining({ text: 'and the docs', unsent: true }) }));
    expect((await post(`/sessions/${main}/interrupt`)).status).toBe(200);
    await reconnect({ taken, liveSessionIds: [main], turns: { inTurn: [main] } });
    expect([status(main), methods(main)]).toEqual(['interrupted', ['session.close']]);
    // The closed process had it, and Resume goes on from its transcript.
    await post(`/sessions/${main}/resume`);
    expect(sent(main)).toEqual(['The session was interrupted. Continue where you left off.']);
    expect(messages(main).filter((m) => (m as { text: string }).text === 'and the docs')).toEqual([{ origin: 'user', text: 'and the docs', beginsRound: true, snapshot: '1766150000000' }]);
  });

  it('goes out again when the session never began: then the process that had it left nothing behind', async () => {
    let first = '';
    const taken = new Map<string, string[]>();
    await boot(dropping((id, nth) => (first ||= id) === id && nth === 1, { taken }));
    const workspaceId = newId();
    h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
    const res = await post('/tasks', { request: 'Fix the bug', workspaceId, skipPlanner: true, agent: 'coder' });
    const { sessionId: main } = res.body as { sessionId: string };
    expect(status(main)).toBe('queued');
    await reconnect({ taken });
    expect([status(main), methods(main), sent(main)]).toEqual(['running', ['session.start', 'session.send'], ['Fix the bug']]);
  });

  it.each([true, false])('joins the turn that runs, and that goes on (the runner had taken it: %s)', async (knows) => {
    let main = '';
    const taken = new Map<string, string[]>();
    await boot(dropping((id, nth) => id === main && nth === 2, { taken }));
    ({ main } = await startTask());
    expect((await post(`/sessions/${main}/messages`, { text: 'and the docs' })).status).toBe(200);
    expect([status(main), messages(main).at(-1)]).toEqual(['running', { origin: 'user', text: 'and the docs', beginsRound: false, unsent: true }]);
    if (!knows) taken.clear();
    await reconnect({ taken, liveSessionIds: [main], turns: { inTurn: [main] } });
    expect([status(main), sent(main), runner.snapshots]).toEqual(['running', knows ? [] : ['and the docs'], []]);
    expect(messages(main).at(-1)).toEqual({ origin: 'user', text: 'and the docs', beginsRound: false });
    await play(main, SUCCESS, IDLE);
    expect(status(main)).toBe('idle');
  });

  it('begins a turn when the one that it was to join is over meanwhile, also before a worker is asked for its report', async () => {
    let [main, w1] = ['', ''];
    await boot(dropping((id, nth) => id === w1 && nth === 2));
    ({ main } = await startTask([{}], 'orchestrator'));
    ({ id: w1 } = await spawn(main));
    await play(w1, init(w1));
    void use(main, 'message_worker', { key: 'w1', text: 'In src/a.ts.' }).catch(() => {});
    await waitUntil(() => h.ctx.runner.hello === null);
    /** What the runner had kept for app comes before it says who is in a turn. */
    const back = async (id: string, options: FakeRunnerOptions, inTurn: string[]) => {
      runner = await connectRunner(h, { ...options, liveSessionIds: [main, w1], turns: null });
      await play(id, SUCCESS, IDLE);
      runner.peer.notify('runner.turns', { inTurn, unclear: [] });
      await settle();
    };
    await back(w1, dropping((id, nth) => id === main && nth === 1), [main]);
    expect([status(w1), sent(w1)]).toEqual(['running', ['In src/a.ts.']]);

    await post(`/sessions/${main}/messages`, { text: 'and the docs' });
    await back(main, {}, [w1]);
    expect([status(main), sent(main)]).toEqual(['running', ['and the docs']]);
  });

  it('a runner that had it but did not answer in time: the next message is not taken for the same one', async () => {
    let slow = false;
    await boot({ taken: new Map(), onSession: (method) => (slow && method === 'session.send' ? Promise.reject(new RpcError(RPC_ERROR.TIMEOUT, 'no answer')) : undefined) });
    const { main } = await startTask();
    await turn(main);
    slow = true;
    expect((await post(`/sessions/${main}/messages`, { text: 'and the docs' })).status).toBe(502);
    slow = false;
    expect((await post(`/sessions/${main}/messages`, { text: 'and the tests' })).status).toBe(200);
    expect([sent(main).at(-1), messages(main).length]).toEqual(['and the tests', 2]);
  });
});

describe('before the runner has said who is in a turn', () => {

  it('nothing begins and nothing is restored', async () => {
    await boot({ turns: null });
    const { main } = await startTask();
    await someChecks();
    expect([status(main), runner.calls.length]).toEqual(['queued', 0]);
    const restore = () => post('/workspaces/demo/snapshots/1766150000001/restore', { paths: ['a.ts'] });
    expect(await restore()).toMatchObject({ status: 503, code: 'runner_offline' });
    runner.peer.notify('runner.turns', { inTurn: [], unclear: [] });
    await settle();
    expect(status(main)).toBe('running');
  });
});

describe('a turn that has no end', () => {
  const unclear = async (id: string) => {
    runner.peer.notify('session.turnUnclear', { id });
    await settle();
  };

  it('is logged and shown as an error, keeps the lock for as long as it takes, and Stop frees it', async () => {
    await boot();
    const { main, taskId } = await startTask();
    const { id: w1 } = await spawn(main);
    await play(main, SUCCESS);
    await unclear(main);
    expect(status(main)).toBe('error');
    expect(await lastError(taskId, main)).toMatchObject({ code: 'turn_unclear' });
    expect(logged.filter((line) => line.includes('turn_unclear') && line.includes(main))).toHaveLength(1);

    await someChecks();
    expect(status(w1)).toBe('queued');
    expect((await post(`/sessions/${main}/messages`, { text: 'go on' })).code).toBe('turn_unclear');
    expect((await post(`/sessions/${main}/resume`)).code).toBe('turn_unclear');
    expect((await post('/workspaces/demo/snapshots/1766150000001/restore', { paths: ['a.ts'] })).code).toBe('workspace_busy');
    expect(sent(main)).toHaveLength(1);

    expect((await post(`/sessions/${main}/interrupt`)).status).toBe(200);
    await settle();
    expect(methods(main)).toEqual(['session.start', 'session.send', 'session.close']);
    expect(statuses(main, w1)).toEqual(['interrupted', 'running']);
    // It goes on from its transcript.
    await turn(w1);
    expect((await post(`/sessions/${main}/resume`)).status).toBe(200);
  });

  it('Stop task frees it too, and starts nobody', async () => {
    await boot();
    const { main, taskId } = await startTask();
    const { id: w1 } = await spawn(main);
    await unclear(main);
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    await settle();
    expect(methods(main).at(-1)).toBe('session.close');
    expect([...statuses(main, w1), methods(w1).length]).toEqual(['interrupted', 'interrupted', 0]);
    const { main: next } = await startTask();
    expect(status(next)).toBe('running');
  });

  it('after a Stop, it is an error again that a second Stop solves', async () => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await post(`/sessions/${main}/interrupt`);
    await unclear(main);
    expect(statuses(main, w1)).toEqual(['error', 'queued']);
    await post(`/sessions/${main}/interrupt`);
    await settle();
    expect(statuses(main, w1)).toEqual(['interrupted', 'running']);
  });

  it('is over when the end comes late after all', async () => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await unclear(main);
    await play(main, IDLE);
    expect(statuses(main, w1)).toEqual(['idle', 'running']);
  });

  it.each([
    ['with the runner still there: the same', true, 'error', 'queued'],
    ['with the process gone: it is stopped', false, 'interrupted', 'running'],
  ] as const)('survives a restart of app, %s', async (_, there, expected, waiting) => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    await unclear(main);
    await restartApp(there ? { liveSessionIds: [main], turns: { inTurn: [main], unclear: [main] } } : {});
    expect(statuses(main, w1)).toEqual([expected, waiting]);
    expect(methods(main)).toEqual([]);
  });

  it('of a worker: main is told that the user has to stop it, and its mail waits', async () => {
    await boot();
    const { main } = await startTask([{}], 'orchestrator');
    const { id: w1 } = await spawn(main);
    await play(w1, init(w1));
    await unclear(w1);
    expect((await use(main, 'message_worker', { key: 'w1', text: 'Hurry.' })).content).toBe('w1 did not end its last turn, and the user has to stop it. It gets your message when it goes on.');
    await settle();
    expect(sent(w1)).toHaveLength(1);
  });
});

describe('the queue', () => {
  it('is cleared by Stop task, and Resume puts a session back with what it had not read', async () => {
    await boot();
    const { main, taskId } = await startTask();
    const { id: w1 } = await spawn(main);
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    await play(main, IDLE);
    await someChecks();
    expect([...statuses(main, w1), methods(w1).length]).toEqual(['interrupted', 'interrupted', 0]);
    expect((await post(`/sessions/${w1}/resume`)).status).toBe(200);
    expect([status(w1), sent(w1)]).toEqual(['running', ['Write the fix.']]);
  });

  it('a worker waits for a slot', async () => {
    await boot();
    await h.ctx.settings.update({ 'sessions.max_concurrent': 1 });
    const { main } = await startTask([{ agent: 'reader' }]);
    const { id: w1, content } = await spawn(main);
    expect(content).toBe('queued: as many sessions are at work as the settings allow. It starts when one of them ends its turn.');
    await play(main, SUCCESS, IDLE);
    expect(status(w1)).toBe('running');
  });

  it('a new worker waits while the 5-hour window is nearly full, and the others go on', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }, { key: 'w2', agent: 'reader' }]);
    const { id: w1 } = await spawn(main);
    await turn(w1);
    const used = (utilization: number) => h.ctx.planLimits.record({ status: 'allowed', rateLimitType: 'five_hour', utilization, resetsAt: Math.floor(Date.now() / 1000) + 3600 });
    used(0.9);
    const { id: w2, content } = await spawn(main, 'w2');
    expect(content).toBe("queued: the plan's 5-hour usage limit is nearly reached. It starts after the reset.");
    await turn(w1);
    const before = sent(w1).length;
    await use(main, 'message_worker', { key: 'w1', text: 'More.' });
    await settle();
    expect(sent(w1).slice(before)).toEqual(['More.']);
    expect(status(w2)).toBe('queued');
    used(0.1);
    await waitUntil(() => status(w2) === 'running');
  });

  it('a worker on Ollama waits until Ollama answers', async () => {
    await boot();
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    h.ollama.version = null;
    const { main } = await startTask([{ agent: 'reader', model: 'ollama:qwen3:8b' }]);
    const { id: w1, content } = await spawn(main);
    expect(content).toBe('queued: it starts as soon as Ollama answers.');
    await someChecks();
    expect(status(w1)).toBe('queued');
    h.ollama.version = '0.14.2';
    await waitUntil(() => status(w1) === 'running');
  });

  it('a limited session goes back to work through the queue', async () => {
    await boot();
    const { main } = await startTask();
    const { id: w1 } = await spawn(main);
    // At least a second away: after the reset main goes first, and the worker would not get its turn.
    const resetsAt = Math.ceil(Date.now() / 1000) + 1;
    await play(main, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } }, { ...SUCCESS, is_error: true, api_error_status: 429 }, IDLE);
    expect(status(main)).toBe('limited');
    h.ctx.planLimits.record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1, resetsAt: resetsAt + 18_000 });
    await waitUntil(() => status(w1) === 'running');
    await waitUntil(() => status(main) === 'queued', 3000);
    expect(sent(main)).toHaveLength(1);
    await turn(w1);
    await turn(w1);
    expect(sent(main)[1]).toMatch(/limit has reset/);
  });
});

describe('depends_on', () => {
  const TWO = [{}, { key: 'w2', brief: 'Write the tests.', depends_on: ['w1'] }];

  it('waits for the report, which stands below the brief', async () => {
    await boot();
    const { main } = await startTask(TWO, 'orchestrator');
    const { id: w2, content } = await spawn(main, 'w2');
    expect(content).toBe('queued: w1 has not been started. Call spawn_worker for it too.');
    const { id: w1 } = await spawn(main);
    expect(await list(main)).toEqual(['- w2: coder, queued: it waits for the report of w1.', '- w1: coder, running.']);
    expect(await use(main, 'spawn_worker', { key: 'w2' })).toEqual({
      isError: true,
      content: 'w2 is in the queue already. coder, queued: it waits for the report of w1. Use message_worker to give it more work.',
    });

    await play(w1, init(w1));
    await report(w1, 'Fixed it.');
    await settle();
    expect(status(w2)).toBe('queued');
    await play(w1, SUCCESS, IDLE);
    expect(status(w2)).toBe('running');
    const text = `Write the tests.\n\n${reportBlock('w1', 'done', 'Fixed it.')}`;
    expect(runner.calls.filter((c) => c.method === 'session.send' && c.id === w2)).toEqual([{ method: 'session.send', id: w2, message: text }]);
    expect(messages(w2)).toMatchObject([{ origin: 'main', type: 'brief', text }]);
  });

  it('a partial report is enough, also one that app wrote', async () => {
    await boot();
    const { main } = await startTask(TWO, 'orchestrator');
    const { id: w1 } = await spawn(main);
    const { id: w2 } = await spawn(main, 'w2');
    await turn(w1);
    expect(status(w2)).toBe('queued');
    await turn(w1);
    expect(statuses(w1, w2)).toEqual(['done', 'running']);
    expect(sent(w2)[0]).toContain('<worker_report key="w1" status="partial">');
  });

  it('a blocked report starts nobody. App tells main who waits, right behind it and in its own voice, once', async () => {
    await boot();
    const { main } = await startTask([...TWO, { key: 'w3', depends_on: ['w1'] }, { key: 'w4' }], 'orchestrator');
    const { id: w1 } = await spawn(main);
    const [{ id: w2 }, { id: w3 }] = [await spawn(main, 'w2'), await spawn(main, 'w3')];
    await spawn(main, 'w4');
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS);
    const notice = `Workers on hold:\n- w2: ${heldBy('w1', 'w2')}\n- w3: ${heldBy('w1', 'w3')}`;
    expect(toSession(main).slice(1)).toEqual([
      { message: reportBlock('w1', 'blocked', 'No access.'), synthetic: true },
      { message: notice, synthetic: false },
    ]);
    expect(messages(main).slice(1)).toMatchObject([{ origin: 'worker' }, { origin: 'harness', text: notice }]);
    expect(await list(main)).toContain(`- w2: coder, queued: ${heldBy('w1', 'w2')}`);
    await play(w1, IDLE);
    await someChecks();
    expect([...statuses(w2, w3), sent(w2).length, sent(w3).length, sent(main).length]).toEqual(['queued', 'queued', 0, 0, 3]);
  });

  it.each(['done', 'partial'])('a retry that ends in %s starts the held worker by itself, with the newest report in its brief', async (as) => {
    await boot();
    const { main } = await startTask(TWO, 'orchestrator');
    const { id: w1 } = await spawn(main);
    const { id: w2 } = await spawn(main, 'w2');
    const tries = async (text: string, how: string) => {
      await play(w1, init(w1));
      await report(w1, text, how);
      await play(w1, SUCCESS, IDLE);
    };
    await tries('No access.', 'blocked');
    await use(main, 'message_worker', { key: 'w1', text: 'Now you have.' });
    await settle();
    expect(status(w2)).toBe('queued');
    // Blocked once more: main hears of that again.
    await tries('Still no access.', 'blocked');
    expect(sent(main).filter((text) => text.startsWith('Workers on hold:'))).toHaveLength(2);
    await use(main, 'message_worker', { key: 'w1', text: 'And now?' });
    await settle();
    await tries('Fixed it.', as);
    expect([status(w2), sent(w2)]).toEqual(['running', [`Write the tests.\n\n${reportBlock('w1', as, 'Fixed it.')}`]]);
    expect(sent(main).filter((text) => text.startsWith('Workers on hold:'))).toHaveLength(2);
  });

  it('a second spawn_worker starts it in spite of a blocked report, with the newer brief if there is one', async () => {
    await boot();
    const { main } = await startTask([...TWO, { key: 'w3', brief: 'Write the docs.', depends_on: ['w1'] }], 'orchestrator');
    const { id: w1 } = await spawn(main);
    const [{ id: w2 }, { id: w3 }] = [await spawn(main, 'w2'), await spawn(main, 'w3')];
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    const blocked = reportBlock('w1', 'blocked', 'No access.');
    expect((await spawn(main, 'w2', { brief: 'Write the tests without w1.' })).content).toBe('started');
    expect([status(w2), sent(w2)]).toEqual(['running', [`Write the tests without w1.\n\n${blocked}`]]);
    await spawn(main, 'w3');
    await play(w2, IDLE);
    expect(sent(w3)).toEqual([`Write the docs.\n\n${blocked}`]);
  });

  it('a second spawn_worker before any report skips nothing, also not once the report is blocked', async () => {
    await boot();
    const { main } = await startTask(TWO, 'orchestrator');
    const { id: w1 } = await spawn(main);
    const { id: w2 } = await spawn(main, 'w2');
    for (const args of [{}, { brief: 'Start now.' }]) expect((await spawn(main, 'w2', args)).content).toMatch(/^w2 is in the queue already\. .*it waits for the report of w1\./);
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    await someChecks();
    expect([status(w2), sent(w2).length]).toEqual(['queued', 0]);
    // What the refused call said is not in the brief.
    await spawn(main, 'w2');
    expect(sent(w2)).toEqual([`Write the tests.\n\n${reportBlock('w1', 'blocked', 'No access.')}`]);
  });

  it('the first spawn_worker after a blocked report gets the explanation and starts nothing, and the next one starts it', async () => {
    await boot();
    const { main } = await startTask(TWO, 'orchestrator');
    const { id: w1 } = await spawn(main);
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    const { id: w2, content } = await spawn(main, 'w2');
    expect(content).toBe(`queued: ${heldBy('w1', 'w2')}`);
    await someChecks();
    expect([status(w2), methods(w2).length]).toEqual(['queued', 0]);
    // The answer has said it, so no message does.
    expect(sent(main)).toHaveLength(2);
    expect((await spawn(main, 'w2')).content).toBe('started');
    expect(status(w2)).toBe('running');
  });

  it('starting it anyway skips only the blocked report: it waits for one that has not come', async () => {
    await boot();
    const { main } = await startTask([{}, { key: 'w2', agent: 'reader' }, { key: 'w3', agent: 'reader', brief: 'Compare.', depends_on: ['w1', 'w2'] }], 'orchestrator');
    const { id: w1 } = await spawn(main);
    const { id: w2 } = await spawn(main, 'w2');
    const { id: w3 } = await spawn(main, 'w3');
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    expect(sent(main).at(-1)).toBe(`Workers on hold:\n- w3: ${heldBy('w1', 'w3')} Either way it also waits for the report of w2.`);
    expect((await spawn(main, 'w3')).content).toBe('queued: it waits for the report of w2.');
    expect(status(w3)).toBe('queued');
    await play(w2, init(w2));
    await report(w2, 'Read it.');
    await play(w2, SUCCESS, IDLE);
    expect(sent(w3)).toEqual([`Compare.\n\n${reportBlock('w1', 'blocked', 'No access.')}\n\n${reportBlock('w2', 'done', 'Read it.')}`]);
  });

  it.each([['report', 2], ['notice about it', 3]])('a spawn_worker that crosses with the blocked report starts nothing: the %s is still on its way to main', async (_, nth) => {
    let arrives = () => {};
    const underway = new Promise<void>((resolve) => (arrives = resolve));
    let main = '';
    await boot({ onSession: (method, id) => (method === 'session.send' && id === main && sent(main).length === nth ? underway : undefined) });
    ({ main } = await startTask(TWO, 'orchestrator'));
    const { id: w1 } = await spawn(main);
    const { id: w2 } = await spawn(main, 'w2');
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    expect(sent(main)).toHaveLength(nth);
    expect((await spawn(main, 'w2')).content).toBe(`w2 is in the queue already. coder, queued: ${heldBy('w1', 'w2')} Use message_worker to give it more work.`);
    expect(status(w2)).toBe('queued');
    arrives();
    await settle();
    // Now it has, and no message says it again.
    expect((await spawn(main, 'w2')).content).toBe('started');
    expect(status(w2)).toBe('running');
    const before = sent(main).length;
    await turn(main);
    await post(`/sessions/${main}/messages`, { text: 'go on' });
    expect(sent(main).slice(before).some((text) => text.startsWith('Workers on hold:'))).toBe(false);
  });

  it('main hears what is true when it can hear: not of a worker that has started meanwhile, but of one that the user put back', async () => {
    await boot();
    const { main } = await startTask([...TWO, { key: 'w3', depends_on: ['w1'] }], 'orchestrator');
    const { id: w1 } = await spawn(main);
    const [{ id: w2 }, { id: w3 }] = [await spawn(main, 'w2'), await spawn(main, 'w3')];
    await post(`/sessions/${main}/interrupt`);
    await play(main, IDLE);
    await play(w1, init(w1));
    await report(w1, 'No access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    await post(`/sessions/${w1}/messages`, { text: 'try again' });
    await play(w1, init(w1));
    await report(w1, 'Still no access.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    // The news about w3 waits for main too, and is not true any more when main can hear it.
    await post(`/sessions/${w3}/interrupt`);
    expect(sent(main)).toHaveLength(1);
    await post(`/sessions/${main}/resume`);
    // Once, although there were two such reports.
    expect(sent(main)[2]).toBe(`Workers on hold:\n- w2: ${heldBy('w1', 'w2')}`);
    await post(`/sessions/${w3}/resume`);
    await settle();
    expect(status(w3)).toBe('queued');
    expect(sent(main).at(-1)).toBe(`Workers on hold:\n- w3: ${heldBy('w1', 'w3')}`);

    await turn(main);
    await post(`/sessions/${main}/interrupt`);
    await post(`/sessions/${w1}/messages`, { text: 'and again' });
    await post(`/sessions/${main}/messages`, { text: 'wait' });
    await post(`/sessions/${main}/interrupt`);
    await play(main, IDLE);
    await play(w1, init(w1));
    await report(w1, 'No luck.', 'blocked');
    await play(w1, SUCCESS, IDLE);
    await post(`/sessions/${w1}/messages`, { text: 'once more' });
    await play(w1, init(w1));
    await report(w1, 'Fixed it.');
    await play(w1, SUCCESS, IDLE);
    expect(status(w2)).toBe('running');
    const before = sent(main).length;
    await post(`/sessions/${main}/resume`);
    expect(sent(main).slice(before)).toEqual([`${reportBlock('w1', 'blocked', 'No luck.')}\n\n${reportBlock('w1', 'done', 'Fixed it.')}`, expect.stringMatching(/^The session was interrupted/)]);
  });
});
