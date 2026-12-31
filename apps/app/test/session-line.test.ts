import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { taskLamp } from '@harness/shared';
import type { Lamp, NodeState, PendingApproval, PlanWorker, SessionNode, TaskDetail, TaskLine, TaskListItem, WsEvent } from '@harness/shared';
import { events, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, addReader, browser, connectRunner, login, recordBroadcasts, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/**
 * What each node of the session line says (DESIGN.md "Session line"), as app works it out for the browser,
 * with a fake runner. Main is a coder here, so it writes, and so do the workers that are not readers.
 */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
afterEach(() => h.dispose());

/** The queue looks again this often while somebody waits. */
const CHECK_MS = 20;
async function boot(options: FakeRunnerOptions = {}, root?: string) {
  h = await startHarness({ root, queueCheckMs: CHECK_MS, limitResumeDelayMs: 0 });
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
async function post(url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method: 'POST', url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json() };
}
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

const WORKER: PlanWorker = { key: 'w1', agent: 'reader', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Look at it.', depends_on: [], run: 'auto' };
/** A task that skipped the Planner, with these workers in its approved plan. Main is in its first turn. */
async function startTask(workers: Partial<PlanWorker>[] = []) {
  const known = h.ctx.db.select().from(workspaces).get();
  const workspaceId = known?.id ?? newId();
  if (!known) h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
  const res = await post('/tasks', { request: 'Fix the bug', workspaceId, skipPlanner: true, agent: 'coder' });
  expect(res.status).toBe(201);
  const { taskId, sessionId: main } = res.body as { taskId: string; sessionId: string };
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: workers.map((w) => ({ ...WORKER, ...w })) } }).where(eq(plans.id, plan.id)).run();
  if (row(main).status === 'running') await play(main, init(main));
  return { taskId, main };
}
const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
async function spawn(main: string, key = 'w1', args: object = {}) {
  await use(main, 'spawn_worker', { key, ...args });
  await settle();
  return h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).get()?.id ?? null;
}
async function reports(id: string, status: 'done' | 'partial' | 'blocked') {
  await play(id, init(id));
  await use(id, 'submit_report', { status, summary: 'It is done.', artifacts: [], open_issues: [] });
  await play(id, SUCCESS, IDLE);
}
const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const cardOf = (taskId: string, key: string) => h.ctx.approvals.pendingForTask(taskId).find((c): c is Extract<PendingApproval, { kind: 'plan_delta' }> => c.kind === 'plan_delta' && c.request.key === key)!;
function decide(taskId: string, key: string, decision: 'approve' | 'refuse') {
  const { id, request } = cardOf(taskId, key);
  return post(`/approvals/${id}`, { kind: 'plan_delta', decision, ...(decision === 'approve' && { model: h.ctx.catalog.resolve(request.model), effort: request.effort, autoAccept: false }) });
}

/** What the browser gets. */
async function nodes(taskId: string): Promise<SessionNode[]> {
  const res = await h.publicServer.inject({ url: `/api/tasks/${taskId}`, headers: { ...browser(), cookie } });
  return (res.json() as TaskDetail).nodes;
}
const line = async (taskId: string): Promise<Record<string, NodeState>> => Object.fromEntries((await nodes(taskId)).map((node) => [node.key, node.state]));

/** What the rail gets, and the lamp that the web shows for it. */
async function listed(taskId: string): Promise<TaskListItem> {
  const res = await h.publicServer.inject({ url: '/api/tasks', headers: { ...browser(), cookie } });
  return (res.json() as { tasks: TaskListItem[] }).tasks.find((task) => task.id === taskId)!;
}
async function rail(taskId: string): Promise<[Lamp, TaskLine]> {
  const task = await listed(taskId);
  return [taskLamp(task.status, task.plannerState, task.line), task.line];
}
/** The session's turn ends at the plan's limit. */
const hitsLimit = (id: string, resetsAt: number) =>
  play(id, init(id), { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } }, { ...SUCCESS, is_error: true, api_error_status: 429 }, IDLE);
const fails = (id: string) => play(id, init(id), { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', errors: ['too many'] }, IDLE);
const asks = async (id: string) => {
  const waits = h.ctx.approvals.pendingForSession(id).length;
  runner.peer
    .request('permission.request', { id, toolName: 'Bash', input: { command: 'ls' }, toolUseId: newId() } as Parameters<typeof runner.peer.request<'permission.request'>>[1], { timeoutMs: null })
    .catch(() => {});
  await waitUntil(() => h.ctx.approvals.pendingForSession(id).length > waits);
};
const inAnHour = () => Math.ceil(Date.now() / 1000) + 3600;

const WORKING = { kind: 'working' };
const STATUS = { kind: 'status' };
const NOT_STARTED = { kind: 'not_started' };

describe('the nodes', () => {
  it('are main and every worker of the approved plan from the start, then a worker outside it from its card on', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', run: 'manual' }, { key: 'w3', run: 'manual' }]);
    expect(await nodes(taskId)).toEqual([
      { key: 'main', sessionId: main, agent: 'coder', state: WORKING },
      { key: 'w1', sessionId: null, agent: 'reader', state: NOT_STARTED },
      { key: 'w2', sessionId: null, agent: 'reader', state: NOT_STARTED },
      { key: 'w3', sessionId: null, agent: 'reader', state: NOT_STARTED },
    ]);

    await spawn(main, 'x1', { brief: 'Check the docs.', agent: 'reader' });
    expect((await nodes(taskId)).at(-1)).toEqual({ key: 'x1', sessionId: null, agent: 'reader', state: { kind: 'card', planned: false } });
    await spawn(main, 'w2');
    await spawn(main, 'w3');
    const w1 = await spawn(main, 'w1');
    await play(main, SUCCESS, IDLE);
    // Main is idle, and the task waits for the user: main's line names the cards, oldest first.
    expect(await nodes(taskId)).toEqual([
      { key: 'main', sessionId: main, agent: 'coder', state: { kind: 'cards', cards: [{ key: 'x1', planned: false }, { key: 'w2', planned: true }, { key: 'w3', planned: true }] } },
      { key: 'w1', sessionId: w1, agent: 'reader', state: WORKING },
      { key: 'w2', sessionId: null, agent: 'reader', state: { kind: 'card', planned: true } },
      { key: 'w3', sessionId: null, agent: 'reader', state: { kind: 'card', planned: true } },
      { key: 'x1', sessionId: null, agent: 'reader', state: { kind: 'card', planned: false } },
    ]);

    await decide(taskId, 'x1', 'refuse');
    await decide(taskId, 'w2', 'refuse');
    await decide(taskId, 'w3', 'approve');
    await settle();
    const w3 = h.ctx.db.select().from(sessions).where(eq(sessions.key, 'w3')).get()!.id;
    expect(await nodes(taskId)).toEqual([
      // Woken by the answers.
      { key: 'main', sessionId: main, agent: 'coder', state: WORKING },
      { key: 'w1', sessionId: w1, agent: 'reader', state: WORKING },
      { key: 'w2', sessionId: null, agent: 'reader', state: { kind: 'refused', planned: true } },
      { key: 'w3', sessionId: w3, agent: 'reader', state: WORKING },
      { key: 'x1', sessionId: null, agent: 'reader', state: { kind: 'refused', planned: false } },
    ]);

    // Asked again, the card wins over the refusal.
    await spawn(main, 'x1', { brief: 'Check the docs, please.', agent: 'reader' });
    expect((await line(taskId)).x1).toEqual({ kind: 'card', planned: false });
    // Stop task takes the card back: x1 has not started.
    await post(`/tasks/${taskId}/stop`);
    await settle();
    expect((await line(taskId)).x1).toEqual(NOT_STARTED);
  });

  it('of a planning task: none before there is a main session', async () => {
    await boot();
    const workspaceId = newId();
    h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
    const { body } = await post('/tasks', { request: 'Plan it', workspaceId, skipPlanner: false, plannerEffort: 'high' });
    expect(await nodes((body as { taskId: string }).taskId)).toEqual([]);
  });
});

describe('why a session waits in the queue, as the queue acts on it', () => {
  it('for the reports of the workers in its depends_on, while main waits for all of them', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', depends_on: ['w1'] }, { key: 'w3', depends_on: ['w1', 'w2'] }]);
    const w1 = (await spawn(main, 'w1'))!;
    await spawn(main, 'w2');
    await spawn(main, 'w3');
    await play(main, SUCCESS, IDLE);
    expect(await line(taskId)).toEqual({
      main: { kind: 'waits_for', keys: ['w1', 'w2', 'w3'] },
      w1: WORKING,
      w2: { kind: 'depends_on', keys: ['w1'] },
      w3: { kind: 'depends_on', keys: ['w1', 'w2'] },
    });
    await reports(w1, 'done');
    expect(await line(taskId)).toMatchObject({ w1: { kind: 'reported', status: 'done' }, w2: WORKING, w3: { kind: 'depends_on', keys: ['w2'] } });
  });

  it('for a slot', async () => {
    await boot();
    await h.ctx.settings.update({ 'sessions.max_concurrent': 1 });
    const { taskId, main } = await startTask([{}]);
    await spawn(main);
    expect((await line(taskId)).w1).toEqual({ kind: 'queued', hold: 'slot' });
  });

  it('for the write lock: of a session of the task, by its key, or of another task', async () => {
    await boot();
    const { taskId, main } = await startTask([{ agent: 'coder' }]);
    await spawn(main);
    expect((await line(taskId)).w1).toEqual({ kind: 'lock', key: 'main' });
    const { taskId: other } = await startTask();
    expect((await line(other)).main).toEqual({ kind: 'lock', key: null });
  });

  it('for its own turn to end, after Stop', async () => {
    await boot();
    const { taskId, main } = await startTask();
    await post(`/sessions/${main}/interrupt`);
    await post(`/sessions/${main}/messages`, { text: 'try it like this' });
    await settle();
    expect(row(main).status).toBe('queued');
    expect((await line(taskId)).main).toEqual({ kind: 'queued', hold: 'own_turn' });
  });

  it('for the runner', async () => {
    await boot();
    await h.ctx.settings.update({ 'sessions.max_concurrent': 1 });
    const { taskId, main } = await startTask([{}]);
    await spawn(main);
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect((await line(taskId)).w1).toEqual({ kind: 'queued', hold: 'runner' });
  });

  it('for Ollama', async () => {
    await boot();
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    h.ollama.version = null;
    const { taskId, main } = await startTask([{ model: 'ollama:qwen3:8b' }]);
    await spawn(main);
    expect((await line(taskId)).w1).toEqual({ kind: 'queued', hold: 'ollama' });
  });

  it("for the plan's 5-hour window, with its reset time", async () => {
    await boot();
    const { taskId, main } = await startTask([{}]);
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    h.ctx.planLimits.record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, resetsAt });
    await spawn(main);
    expect((await line(taskId)).w1).toEqual({ kind: 'limit', resetsAt: resetsAt * 1000 });
  });
});

describe('the other reasons', () => {
  it('a limited session waits for the reset of the limit it hit', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    await play(main, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } }, { ...SUCCESS, is_error: true, api_error_status: 429 }, IDLE);
    expect(row(main).status).toBe('limited');
    expect((await line(taskId)).main).toEqual({ kind: 'limit', resetsAt: resetsAt * 1000 });
  });

  it('a card of its own waits for the user', async () => {
    await boot();
    const { taskId, main } = await startTask([{}]);
    const w1 = (await spawn(main))!;
    await play(w1, init(w1));
    runner.peer
      .request('permission.request', { id: w1, toolName: 'Bash', input: { command: 'ls' }, toolUseId: 'toolu_b' } as Parameters<typeof runner.peer.request<'permission.request'>>[1], { timeoutMs: null })
      .catch(() => {});
    await waitUntil(() => row(w1).status === 'waiting');
    expect((await line(taskId)).w1).toEqual({ kind: 'approval', card: 'tool' });
  });

  it('a worker that asked main waits for the answer, and one that reported says how', async () => {
    await boot();
    const { taskId, main } = await startTask([{}]);
    const w1 = (await spawn(main))!;
    await play(main, SUCCESS, IDLE);
    expect((await line(taskId)).main).toEqual({ kind: 'waits_for', keys: ['w1'] });
    await play(w1, init(w1));
    await use(w1, 'ask_parent', { question: 'Which file?' });
    await play(w1, SUCCESS, IDLE);
    expect((await line(taskId)).w1).toEqual({ kind: 'asked' });
    // Main reads the question and answers.
    await turn(main);
    await use(main, 'message_worker', { key: 'w1', text: 'README.md' });
    await settle();
    expect((await line(taskId)).w1).toEqual(WORKING);
    await reports(w1, 'partial');
    expect((await line(taskId)).w1).toEqual({ kind: 'reported', status: 'partial' });
  });

  it('a worker is held when what it waits for reported blocked, or when the user did not start it, before any hold of the queue', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', depends_on: ['w1'] }, { key: 'w3', run: 'manual' }, { key: 'w4', depends_on: ['w3'] }]);
    const w1 = (await spawn(main, 'w1'))!;
    await spawn(main, 'w2');
    await spawn(main, 'w4');
    await spawn(main, 'w3');
    // w3 waits for the user's approval.
    expect(await line(taskId)).toMatchObject({ w2: { kind: 'depends_on', keys: ['w1'] }, w3: { kind: 'card', planned: true }, w4: { kind: 'depends_on', keys: ['w3'] } });

    await reports(w1, 'blocked');
    await decide(taskId, 'w3', 'refuse');
    await settle();
    await turn(main);
    expect(await line(taskId)).toEqual({
      // Nothing runs for the held workers, so main waits for nobody.
      main: STATUS,
      w1: { kind: 'reported', status: 'blocked' },
      w2: { kind: 'held', blocked: ['w1'], refused: [] },
      w3: { kind: 'refused', planned: true },
      w4: { kind: 'held', blocked: [], refused: ['w3'] },
    });

    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect(await line(taskId)).toMatchObject({ w2: { kind: 'held' }, w4: { kind: 'held' } });
  });

  it("main's cards come before what holds main in the queue", async () => {
    await boot();
    const { taskId, main } = await startTask();
    await spawn(main, 'x1', { brief: 'Check the docs.', agent: 'reader' });
    await post(`/sessions/${main}/interrupt`);
    await post(`/sessions/${main}/messages`, { text: 'and the tests' });
    await settle();
    expect(row(main).status).toBe('queued');
    expect((await line(taskId)).main).toEqual({ kind: 'cards', cards: [{ key: 'x1', planned: false }] });
  });
});

describe('the browser', () => {
  const updates = (seen: WsEvent[], taskId: string) => seen.filter((event) => event.type === 'task.updated' && event.taskId === taskId);

  it('is told when a line changes, and only then', async () => {
    await boot();
    const seen = recordBroadcasts(h);
    const { taskId, main } = await startTask([{}, { key: 'w2' }]);
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    h.ctx.planLimits.record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, resetsAt });
    await spawn(main, 'w1');
    await nodes(taskId);
    seen.length = 0;
    // The queue looks again and again while w1 waits, and nothing changes.
    await someChecks();
    expect(updates(seen, taskId)).toEqual([]);

    // Only what w1 waits for changes: its reset time.
    h.ctx.planLimits.record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.95, resetsAt: resetsAt + 60 });
    await waitUntil(() => updates(seen, taskId).length > 0);
    expect((await line(taskId)).w1).toEqual({ kind: 'limit', resetsAt: (resetsAt + 60) * 1000 });
    await someChecks();
    expect(updates(seen, taskId)).toHaveLength(1);

    // Without the runner nothing looks at the queue, and still the browser hears it.
    runner.socket.terminate();
    await waitUntil(() => updates(seen, taskId).length > 1);
    expect(updates(seen, taskId)).toHaveLength(2);
    expect((await line(taskId)).w1).toEqual({ kind: 'queued', hold: 'runner' });
  });

  it('is not told about a task that it has not read', async () => {
    await boot();
    const seen = recordBroadcasts(h);
    await h.ctx.settings.update({ 'sessions.max_concurrent': 1 });
    const { taskId, main } = await startTask([{}]);
    await spawn(main);
    seen.length = 0;
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    await someChecks();
    expect(updates(seen, taskId)).toEqual([]);
  });
});

describe('the line in the rail, with its lamp', () => {
  it('says how many sessions work, then that the task is free', async () => {
    await boot();
    const { taskId, main } = await startTask([{}]);
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 1 }]);
    const w1 = (await spawn(main))!;
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 2 }]);
    // Main waits for the report.
    await play(main, SUCCESS, IDLE);
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 1 }]);
    await reports(w1, 'done');
    await turn(main);
    expect(await rail(taskId)).toEqual(['run', { kind: 'idle' }]);
    await post(`/tasks/${taskId}/done`);
    expect(await rail(taskId)).toEqual(['done', { kind: 'status' }]);
  });

  it('names the oldest card and counts the others, before a limit', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', run: 'manual' }, { key: 'w3' }]);
    const w1 = (await spawn(main, 'w1'))!;
    const w3 = (await spawn(main, 'w3'))!;
    await hitsLimit(w3, inAnHour());
    await play(w1, init(w1));
    await asks(w1);
    expect(await rail(taskId)).toEqual(['need', { kind: 'needs', key: 'w1', card: 'tool', more: 0 }]);
    await spawn(main, 'w2');
    await spawn(main, 'x1', { brief: 'Check the docs.', agent: 'reader' });
    expect(await rail(taskId)).toEqual(['need', { kind: 'needs', key: 'w1', card: 'tool', more: 2 }]);
    await post(`/approvals/${h.ctx.approvals.pendingForSession(w1)[0]!.id}`, { kind: 'tool', decision: 'allow_once' });
    await settle();
    expect(await rail(taskId)).toEqual(['need', { kind: 'needs', key: 'w2', card: 'start', more: 1 }]);
    await decide(taskId, 'w2', 'refuse');
    await settle();
    expect(await rail(taskId)).toEqual(['need', { kind: 'needs', key: 'x1', card: 'approve', more: 0 }]);
  });

  it('a limited worker: named at once, amber only when nothing else goes on', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', depends_on: ['w1'] }]);
    const w1 = (await spawn(main, 'w1'))!;
    await spawn(main, 'w2');
    const resetsAt = inAnHour();
    await hitsLimit(w1, resetsAt);
    const limit = { kind: 'limit', key: 'w1', resetsAt: resetsAt * 1000 };
    expect(await rail(taskId)).toEqual(['run', { ...limit, goesOn: true }]);
    // w2 waits for the report of w1, so nothing goes on.
    await play(main, SUCCESS, IDLE);
    expect(await rail(taskId)).toEqual(['hold', { ...limit, goesOn: false }]);
    // The session line still says that main waits: w1 goes on by itself.
    expect((await line(taskId)).main).toEqual({ kind: 'waits_for', keys: ['w1', 'w2'] });
  });

  it('a limited main comes before a limited worker, and is amber also while a worker works', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2' }]);
    const w1 = (await spawn(main, 'w1'))!;
    await spawn(main, 'w2');
    const resetsAt = inAnHour();
    await hitsLimit(w1, resetsAt);
    await hitsLimit(main, resetsAt);
    expect(await rail(taskId)).toEqual(['hold', { kind: 'limit', key: 'main', resetsAt: resetsAt * 1000, goesOn: true }]);
  });

  it("main's error: red when nothing goes on, although a worker that waits for reports keeps the task running", async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', depends_on: ['w1'] }, { key: 'w3' }]);
    await spawn(main, 'w2');
    const w3 = (await spawn(main, 'w3'))!;
    await fails(main);
    expect(await rail(taskId)).toEqual(['run', { kind: 'error', goesOn: true }]);
    await reports(w3, 'done');
    expect((await listed(taskId)).status).toBe('running');
    expect(await rail(taskId)).toEqual(['err', { kind: 'error', goesOn: false }]);
  });

  it('a worker that the user stopped is named once nothing else goes on, and main alone when it was stopped too', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2' }]);
    const w1 = (await spawn(main, 'w1'))!;
    const w2 = (await spawn(main, 'w2'))!;
    await play(main, SUCCESS, IDLE);
    await play(w1, init(w1));
    await post(`/sessions/${w1}/interrupt`);
    await play(w1, IDLE);
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 1 }]);
    await reports(w2, 'done');
    await turn(main);
    expect(await rail(taskId)).toEqual(['hold', { kind: 'interrupted', keys: ['w1'] }]);
    await post(`/sessions/${main}/messages`, { text: 'and now?' });
    await settle();
    await post(`/tasks/${taskId}/stop`);
    await settle();
    expect(await rail(taskId)).toEqual(['hold', { kind: 'interrupted', keys: ['main'] }]);
  });

  it('a session in the queue for something that comes by itself', async () => {
    await boot();
    await startTask();
    // Another task has the write lock of the workspace.
    const { taskId } = await startTask();
    expect(await rail(taskId)).toEqual(['run', { kind: 'queued' }]);
  });

  /** E waits for D, and D for C, whose card waits for the user. */
  async function chain() {
    const ids = await startTask([{ key: 'C', run: 'manual' }, { key: 'D', depends_on: ['C'] }, { key: 'E', depends_on: ['D'] }]);
    for (const key of ['D', 'E', 'C']) await spawn(ids.main, key);
    await play(ids.main, SUCCESS, IDLE);
    return ids;
  }

  it('only held workers left: they have not started, amber, and no line says that work goes on', async () => {
    await boot();
    const { taskId, main } = await chain();
    await rail(taskId);
    const seen = recordBroadcasts(h);
    await decide(taskId, 'C', 'refuse');
    await settle();
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 1 }]);
    await play(main, init(main), SUCCESS);
    // Main's status is idle, and Claude Code has not said yet that the turn is over.
    expect(row(main).status).toBe('idle');
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 0 }]);
    seen.length = 0;
    await play(main, IDLE);
    // No status changes, and the browser hears it.
    await waitUntil(() => seen.some((event) => event.type === 'task.updated' && event.taskId === taskId));
    expect(seen.filter((event) => event.type === 'session.updated')).toEqual([]);
    expect((await listed(taskId)).status).toBe('running');
    expect(await rail(taskId)).toEqual(['hold', { kind: 'held', keys: ['D', 'E'] }]);
    expect(await line(taskId)).toEqual({
      main: STATUS,
      C: { kind: 'refused', planned: true },
      D: { kind: 'held', blocked: [], refused: ['C'] },
      E: { kind: 'depends_on', keys: ['D'] },
    });
  });

  it('held workers are still named after a restart of app, until main works again', async () => {
    await boot();
    const { taskId, main } = await chain();
    await decide(taskId, 'C', 'refuse');
    await settle();
    await turn(main);
    await restartApp({ liveSessionIds: [], turns: { inTurn: [] } });
    expect(await rail(taskId)).toEqual(['hold', { kind: 'held', keys: ['D', 'E'] }]);
    // Main starts again: work goes on.
    await post(`/sessions/${main}/messages`, { text: 'Start D anyway' });
    await settle();
    expect(await rail(taskId)).toEqual(['run', { kind: 'working', count: 1 }]);
  });

  it('tells the browser once when only the line changes, also for a task that is not open, and never for the same line', async () => {
    await boot();
    const { taskId, main } = await startTask([{}]);
    const resetsAt = inAnHour();
    const limit = (at: number) => h.ctx.planLimits.record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: at });
    limit(resetsAt);
    await spawn(main);
    expect(await rail(taskId)).toEqual(['run', { kind: 'limit', key: 'w1', resetsAt: resetsAt * 1000, goesOn: true }]);
    const seen = recordBroadcasts(h);
    const updates = () => seen.filter((event) => event.type === 'task.updated' && event.taskId === taskId);
    await someChecks();
    expect(updates()).toEqual([]);
    limit(resetsAt + 60);
    await waitUntil(() => updates().length > 0);
    await someChecks();
    expect(updates()).toHaveLength(1);
    expect((await listed(taskId)).line).toMatchObject({ resetsAt: (resetsAt + 60) * 1000 });
  });

  it('finished at the last event of any of its sessions, else when the Planner finished, else when it was created', async () => {
    await boot();
    const { taskId, main } = await startTask([{}]);
    const w1 = (await spawn(main))!;
    const { db } = h.ctx;
    db.update(events).set({ createdAt: 1000 }).run();
    const last = db.select().from(events).where(eq(events.sessionId, w1)).all().at(-1)!;
    db.update(events).set({ createdAt: 2000 }).where(eq(events.id, last.id)).run();
    expect((await listed(taskId)).finishedAt).toBe(2000);

    const { workspaceId } = db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
    const planned = (plannerFinishedAt: number | null) => {
      const id = newId();
      db.insert(tasks).values({ id, title: 'T', request: 'R', workspaceId, status: 'cancelled', budgetCapUsd: 1, plannerEffort: 'high', plannerFinishedAt, createdAt: 500 }).run();
      return id;
    };
    expect((await listed(planned(700))).finishedAt).toBe(700);
    expect((await listed(planned(null))).finishedAt).toBe(500);
  });
});

describe('after a restart of app', () => {
  it('every node says the same', async () => {
    await boot();
    const { taskId, main } = await startTask([{}, { key: 'w2', depends_on: ['w1'] }, { key: 'w3', run: 'manual' }, { key: 'w4', depends_on: ['w3'] }, { key: 'w5' }, { key: 'w6' }]);
    const w1 = (await spawn(main, 'w1'))!;
    await spawn(main, 'w2');
    await spawn(main, 'w3');
    await spawn(main, 'w4');
    const w6 = (await spawn(main, 'w6'))!;
    await reports(w1, 'blocked');
    await decide(taskId, 'w3', 'refuse');
    await settle();
    await turn(main);
    await spawn(main, 'x1', { brief: 'Check the docs.', agent: 'reader' });
    await play(main, SUCCESS, IDLE);
    await play(w6, init(w6));
    const before = await nodes(taskId);
    const railBefore = await rail(taskId);
    expect(Object.fromEntries(before.map((node) => [node.key, node.state.kind]))).toEqual({
      main: 'cards',
      w1: 'reported',
      w2: 'held',
      w3: 'refused',
      w4: 'held',
      w5: 'not_started',
      w6: 'working',
      x1: 'card',
    });

    await restartApp({ liveSessionIds: [w6], turns: { inTurn: [w6] } });
    expect(await nodes(taskId)).toEqual(before);
    expect(await rail(taskId)).toEqual(railBefore);
  });
});
