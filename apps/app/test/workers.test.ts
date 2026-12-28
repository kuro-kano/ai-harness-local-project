import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { PlanWorker } from '@harness/shared';
import { approvals, events, harnessCalls, mailbox, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { REPORT_REMINDER } from '../src/sessions/protocol.ts';
import { IDLE, addReader, browser, connectRunner, insertUsage, login, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/** Main and its workers with a fake runner (DESIGN.md "Worker, คิว และ write lock"): the harness tools, the mailbox and the fallbacks. */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
afterEach(() => h.dispose());

async function boot(options: FakeRunnerOptions = {}, root?: string) {
  h = await startHarness({ root });
  addReader(h);
  cookie = await login(h);
  runner = await connectRunner(h, options);
}
async function post(url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method: 'POST', url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
/** Long enough for everything that app does in the background to reach the runner and come back. */
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
const turn = (id: string, ...list: object[]) => play(id, { ...INIT, session_id: `sdk-${id}` }, ...list, SUCCESS, IDLE);
async function ends(id: string, reason: 'exited' | 'idle_timeout') {
  runner.live.delete(id);
  runner.peer.notify('session.ended', { id, subtype: null, reason, error: reason === 'exited' ? 'exit code 1' : null });
  await settle();
}

const WORKER: PlanWorker = { key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
/** The main session of a task, in its first turn. It cannot write, so its workers need not wait for it (turns.test.ts is about those that do). It skips the Planner, so the plan gets its workers afterwards, also ones that Confirm would refuse. */
async function startTask(workers: Partial<PlanWorker>[] = [{}], { autoAccept = [], agent = 'orchestrator' }: { autoAccept?: string[]; agent?: string } = {}) {
  const workspaceId = newId();
  h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
  const res = await post('/tasks', { request: 'Fix the bug', workspaceId, skipPlanner: true, agent });
  expect(res.status).toBe(201);
  const { taskId, sessionId: main } = res.body as { taskId: string; sessionId: string };
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: workers.map((w) => ({ ...WORKER, ...w })) }, autoAcceptJson: autoAccept }).where(eq(plans.id, plan.id)).run();
  await play(main, { ...INIT, session_id: `sdk-${main}` });
  return { taskId, main };
}
const use = (id: string, tool: string, args: object = {}, toolUseId: string = newId()) =>
  runner.peer.request('harness.call', { id, toolUseId, tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
const REPORT = { status: 'done', summary: 'Fixed it.', artifacts: ['src/a.ts'], open_issues: [] };
const reportBlock = (key: string, status: string, text: string) => `<worker_report key="${key}" status="${status}">\n${text}\n</worker_report>`;
const FIXED = reportBlock('w1', 'done', 'Fixed it.\n\nArtifacts:\n- src/a.ts');

const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const status = (id: string) => row(id).status;
const keyed = (key: string) => h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).all();
const sends = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.send' && c.id === id ? [{ message: c.message, ...(c.synthetic && { synthetic: true }) }] : []));
const starts = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.start' && c.id === id ? [c.config] : []));
const messages = (id: string) =>
  h.ctx.db.select().from(events).where(eq(events.sessionId, id)).orderBy(events.seq).all().filter((e) => e.type === 'harness.message').map((e) => e.payloadJson);
const snapshotsOf = (id: string) => runner.snapshots.filter((s) => s.sessionId === id).length;
const undelivered = () => h.ctx.db.select().from(mailbox).all().filter((m) => m.deliveredAt === null);

/** Starts a worker of the plan and waits until it has its brief and app knows that. Returns its session id. */
async function spawn(main: string, key = 'w1'): Promise<string> {
  expect(await use(main, 'spawn_worker', { key })).toEqual({ content: 'started' });
  const { id } = keyed(key)[0]!;
  await waitUntil(() => sends(id).length === 1 && !messages(id).some((m) => 'unsent' in (m as object)));
  return id;
}

describe('a worker of the plan', () => {
  it('starts with the brief, reports, and main goes on', async () => {
    await boot();
    const { main, taskId } = await startTask([{ budget_usd: 99 }]);
    const w1 = await spawn(main);
    expect(row(w1)).toMatchObject({
      taskId, parentId: main, role: 'worker', key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', status: 'running', autoAccept: false,
      // Never more than the task may spend.
      budgetUsd: h.ctx.db.select().from(tasks).get()!.budgetCapUsd,
    });
    expect(starts(w1)).toMatchObject([{ harness: 'worker', model: 'claude-sonnet-5-5', cwd: '/workspaces/demo' }]);
    expect(JSON.stringify(starts(w1)[0]!.systemPrompt)).toContain('You are worker \\"w1\\" of task');
    expect(starts(main)).toMatchObject([{ harness: 'main' }]);
    expect(JSON.stringify(starts(main)[0]!.systemPrompt)).toContain('## Harness protocol (main session)');
    expect(sends(w1)).toEqual([{ message: 'Write the fix.' }]);
    expect(messages(w1)).toEqual([{ origin: 'main', type: 'brief', text: 'Write the fix.', snapshot: '1766150000000' }]);

    await turn(main);
    expect(status(main)).toBe('idle');
    await play(w1, { ...INIT, session_id: 'sdk-w' });
    expect(await use(w1, 'report_progress', { text: 'half' })).toEqual({ content: 'ok' });
    expect(await use(w1, 'submit_report', REPORT)).toEqual({ content: 'delivered, stop now' });
    await settle();
    // Claude Code has not ended the turn yet.
    expect(status(w1)).toBe('running');
    expect(sends(main).slice(1)).toEqual([{ message: FIXED, synthetic: true }]);
    expect(messages(main).at(-1)).toMatchObject({ origin: 'worker', from: [{ type: 'report', key: 'w1', status: 'done' }], text: FIXED });
    expect(status(main)).toBe('running');
    await play(w1, SUCCESS, IDLE);
    expect(status(w1)).toBe('done');
    expect(undelivered()).toEqual([]);
    expect(sends(w1)).toHaveLength(1);
  });

  it('gets a brief that main refined', async () => {
    await boot();
    const { main } = await startTask();
    await use(main, 'spawn_worker', { key: 'w1', brief: 'Write the fix in src/a.ts.' });
    await waitUntil(() => sends(keyed('w1')[0]!.id).length === 1);
    expect(sends(keyed('w1')[0]!.id)).toEqual([{ message: 'Write the fix in src/a.ts.' }]);
  });

  it('tells of its progress in a line of main\'s transcript, once, which never goes to main', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await turn(main);
    expect(status(main)).toBe('idle');
    await play(w1, { ...INIT, session_id: 'sdk-w' });
    const before = { sends: sends(main), messages: messages(main), mail: h.ctx.db.select().from(mailbox).all().length };
    const call = newId();
    expect(await use(w1, 'report_progress', { text: 'Half of it: **a.ts** done.' }, call)).toEqual({ content: 'ok' });
    // The runner asks again after a reconnect.
    expect(await use(w1, 'report_progress', { text: 'Half of it: **a.ts** done.' }, call)).toEqual({ content: 'ok' });
    await settle();
    const lines = h.ctx.db.select().from(events).where(eq(events.sessionId, main)).all().filter((e) => e.type === 'harness.progress');
    expect(lines.map((e) => e.payloadJson)).toEqual([{ key: 'w1', text: 'Half of it: **a.ts** done.' }]);
    // Main does not hear of it, nor wake for it: no message, no mail, no turn.
    expect({ sends: sends(main), messages: messages(main), mail: h.ctx.db.select().from(mailbox).all().length }).toEqual(before);
    expect(status(main)).toBe('idle');
  });

  it('asks main, waits for the answer, and is asked for nothing meanwhile', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await turn(main);
    await play(w1, INIT);
    expect(await use(w1, 'ask_parent', { question: 'SQLite or Postgres?' })).toEqual({ content: 'sent, end your turn' });
    await play(w1, SUCCESS, IDLE);
    expect(status(w1)).toBe('idle');
    expect(sends(main).at(-1)).toEqual({ message: '<worker_question key="w1">\nSQLite or Postgres?\n</worker_question>', synthetic: true });
    expect((await use(main, 'list_workers')).content).toBe('Workers of this task:\n- w1: coder, idle. It has asked you a question and waits for the answer.');

    expect(await use(main, 'message_worker', { key: 'w1', text: 'SQLite.' })).toEqual({ content: 'delivered' });
    await settle();
    expect(sends(w1).slice(1)).toEqual([{ message: 'SQLite.' }]);
    expect(messages(w1).at(-1)).toMatchObject({ origin: 'main', type: 'answer', text: 'SQLite.' });
    expect(status(w1)).toBe('running');
    // It owes a report again.
    await turn(w1);
    expect(sends(w1).at(-1)).toEqual({ message: REPORT_REMINDER });
  });

  it('does more work after its report, also when it was closed', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await play(w1, { ...INIT, session_id: 'sdk-w' });
    await use(w1, 'submit_report', REPORT);
    await play(w1, SUCCESS, IDLE);
    await ends(w1, 'idle_timeout');
    expect(status(w1)).toBe('done');

    expect(await use(main, 'message_worker', { key: 'w1', text: 'And the tests.' })).toEqual({ content: 'delivered' });
    await settle();
    expect(starts(w1).at(-1)).toMatchObject({ resume: 'sdk-w', harness: 'worker' });
    expect(messages(w1).at(-1)).toMatchObject({ origin: 'main', type: 'instruction', text: 'And the tests.' });
    await play(w1, INIT);
    expect(await use(w1, 'submit_report', { ...REPORT, summary: 'Tests too.' })).toEqual({ content: 'delivered, stop now' });
    // The same one again says nothing new.
    expect((await use(w1, 'submit_report', { ...REPORT, summary: 'Tests too.' })).content).toContain('already');
    await play(w1, SUCCESS, IDLE);
    expect(status(w1)).toBe('done');
    expect(sends(main).filter((s) => s.synthetic)).toHaveLength(2);
  });

  it('what the user says to it needs no report', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await play(w1, INIT);
    await use(w1, 'submit_report', REPORT);
    await play(w1, SUCCESS, IDLE);
    expect((await post(`/sessions/${w1}/messages`, { text: 'what did you do?' })).status).toBe(200);
    await turn(w1);
    expect(status(w1)).toBe('done');
    expect(sends(w1).map((s) => s.message)).toEqual(['Write the fix.', 'what did you do?']);
  });
});

describe('spawn_worker', () => {
  it('never makes a second session of a key, one after the other or at once', async () => {
    let release = () => {};
    const scanned = new Promise<void>((resolve) => (release = resolve));
    await boot();
    const { main } = await startTask([{}, { key: 'w2' }]);
    const scan = h.ctx.workspaces.scan.bind(h.ctx.workspaces);
    h.ctx.workspaces.scan = (name) => scanned.then(() => scan(name));
    const both = [use(main, 'spawn_worker', { key: 'w1' }), use(main, 'spawn_worker', { key: 'w1' })];
    await settle();
    release();
    const answers = await Promise.all(both);
    expect(answers.map((a) => a.isError ?? false).sort()).toEqual([false, true]);
    expect(answers.find((a) => a.isError)!.content).toBe('w1 has started already. coder, running. Use message_worker to give it more work.');
    expect((await use(main, 'spawn_worker', { key: 'w1' })).isError).toBe(true);
    expect(keyed('w1')).toHaveLength(1);
    await waitUntil(() => sends(keyed('w1')[0]!.id).length === 1);
    expect((await use(main, 'list_workers')).content).toBe('Workers of this task:\n- w1: coder, running.\n- w2: coder, not started.');
  });

  it('refuses an agent for a key of the plan, and takes auto-accept only from the plan', async () => {
    await boot();
    const { main } = await startTask([{}, { key: 'w2', agent: 'reader' }], { autoAccept: ['w2'] });
    expect(await use(main, 'spawn_worker', { key: 'w2', agent: 'writer' })).toEqual({ isError: true, content: 'w2 is in the approved plan, where its agent is reader. Call spawn_worker without agent.' });
    expect(keyed('w2')).toEqual([]);
    await use(main, 'spawn_worker', { key: 'w1', auto_accept: true, autoAccept: true });
    await use(main, 'spawn_worker', { key: 'w2' });
    expect([keyed('w1')[0]!.autoAccept, keyed('w2')[0]!.autoAccept]).toEqual([false, true]);
    await settle();
    expect(starts(keyed('w2')[0]!.id)[0]!.permissionMode).toBe('auto');
  });

  it('starts nothing that needs the user, names the agents when one is missing, and asks the user about a worker outside the plan or "รอฉันกด"', async () => {
    await boot();
    const { taskId, main } = await startTask([{ run: 'manual' }]);
    expect((await use(main, 'list_workers')).content).toBe('Workers of this task:\n- w1: coder, not started (the user starts it from the card that spawn_worker opens).');
    const list = await use(main, 'spawn_worker', { key: 'new' });
    expect(list.isError).toBe(true);
    expect(list.content).toMatch(/^new is not in the approved plan\. Call spawn_worker again with a brief and one of these agents:\n- coder: /);
    expect(list.content).not.toContain('- orchestrator:');
    expect((await use(main, 'spawn_worker', { key: 'new', agent: 'orchestrator', brief: 'x' })).content).toContain('"orchestrator" is a main agent and cannot run as worker.');
    // A worker outside the plan waits for the user's approval on a Plan delta card (plan-delta.test.ts).
    expect((await use(main, 'spawn_worker', { key: 'new', agent: 'coder', brief: 'x' })).content).toMatch(/^pending_approval: new starts only if the user approves it\./);
    expect(h.ctx.approvals.pendingForTask(taskId).map((c) => c.kind)).toEqual(['plan_delta']);
    // So does one that the plan marks "รอฉันกด", which starts from its card.
    expect((await use(main, 'spawn_worker', { key: 'w1' })).content).toMatch(/^pending_approval: w1 starts only if the user approves it\./);
    expect(h.ctx.approvals.pendingForTask(taskId).map((c) => c.kind)).toEqual(['plan_delta', 'plan_delta']);
    expect((await use(main, 'spawn_worker', { key: 'main' })).isError).toBe(true);
    expect((await use(main, 'list_workers')).content).toBe("Workers of this task:\n- w1: coder, waits for the user's approval.\n- new: coder, waits for the user's approval.");
    expect(h.ctx.db.select().from(sessions).all()).toHaveLength(1);
  });

  it('says why a worker of the plan cannot start, and it can be tried again', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'gone' }]);
    expect(await use(main, 'spawn_worker', { key: 'w1' })).toEqual({ isError: true, content: 'w1 cannot start. There is no agent "gone".' });
    expect(h.ctx.db.select().from(mailbox).all()).toEqual([]);
    const plan = h.ctx.db.select().from(plans).get()!;
    h.ctx.db.update(plans).set({ editedJson: { ...plan.editedJson!, workers: [WORKER] } }).run();
    await spawn(main);
  });
});

describe('message_worker', () => {
  it('needs a worker that has started', async () => {
    await boot();
    const { main } = await startTask();
    expect(await use(main, 'message_worker', { key: 'w1', text: 'hi' })).toEqual({ isError: true, content: 'w1 has not started yet: call spawn_worker.' });
    expect((await use(main, 'message_worker', { key: 'w9', text: 'hi' })).content).toBe('There is no worker w9.\nWorkers of this task:\n- w1: coder, not started.');
  });

  it('does not wake a worker that the user stopped or whose budget is used up: the message goes with the next one', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await play(w1, { ...INIT, session_id: 'sdk-w' });
    await post(`/sessions/${w1}/interrupt`);
    expect(await use(main, 'message_worker', { key: 'w1', text: 'Use SQLite.' })).toEqual({ content: 'w1 was stopped by the user. It gets your message when it goes on.' });
    await play(w1, SUCCESS, IDLE);
    expect([status(w1), sends(w1).length]).toEqual(['interrupted', 1]);
    expect((await post(`/sessions/${w1}/resume`)).status).toBe(200);
    expect(sends(w1).slice(1)).toEqual([{ message: 'Use SQLite.' }, { message: 'The session was interrupted. Continue where you left off.' }]);
    expect(undelivered()).toEqual([]);

    await play(w1, INIT);
    h.ctx.budget.raiseCard(w1, [{ scope: 'session', capUsd: 0.5, usedUsd: 0.6 }]);
    expect((await use(main, 'message_worker', { key: 'w1', text: 'Hurry.' })).content).toContain('is at its budget');
    await settle();
    expect(sends(w1)).toHaveLength(3);
    await play(w1, IDLE);
    const card = h.ctx.approvals.pendingForSession(w1)[0]!;
    expect((await post(`/approvals/${card.id}`, { kind: 'budget', decision: 'add', amountUsd: 5 })).status).toBe(200);
    expect(sends(w1).slice(3)).toMatchObject([{ message: 'Hurry.' }, { message: expect.stringMatching(/^Budget raised/) }]);
  });
});

describe('who may call', () => {
  it('a session has the tools of its role, and none once it is stopped', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    expect(await use(w1, 'spawn_worker', { key: 'w2' })).toEqual({ isError: true, content: 'A worker session has no tool spawn_worker.' });
    expect((await use(main, 'submit_report', REPORT)).isError).toBe(true);
    expect((await use(w1, 'ask_parent', {})).isError).toBe(true);
    expect((await use(w1, 'submit_report', { ...REPORT, summary: 'word '.repeat(301) })).content).toContain('301 words');
    expect((await use('planner-x', 'list_workers')).isError).toBe(true);
    await post(`/sessions/${w1}/interrupt`);
    expect(await use(w1, 'submit_report', REPORT)).toEqual({ isError: true, content: 'The session was stopped.' });
    expect(h.ctx.db.select().from(mailbox).all().map((m) => m.type)).toEqual(['brief']);
  });
});

describe('the same call twice', () => {
  it('acts once and gets the same answer, while the first one runs, later, and after a restart of app', async () => {
    await boot();
    const { main } = await startTask();
    const call = () => use(main, 'spawn_worker', { key: 'w1' }, 'toolu_1');
    expect(await Promise.all([call(), call()])).toEqual([{ content: 'started' }, { content: 'started' }]);
    const w1 = keyed('w1')[0]!.id;
    await waitUntil(() => sends(w1).length === 1);
    await play(w1, INIT);
    const report = () => use(w1, 'submit_report', REPORT, 'toolu_2');
    expect([await report(), await report()]).toEqual([{ content: 'delivered, stop now' }, { content: 'delivered, stop now' }]);
    await settle();
    expect(sends(main).filter((s) => s.synthetic)).toHaveLength(1);

    const { root } = h;
    await h.close();
    await boot({ liveSessionIds: [main, w1], turns: { inTurn: [main, w1] } }, root);
    expect(await call()).toEqual({ content: 'started' });
    expect(await report()).toEqual({ content: 'delivered, stop now' });
    await settle();
    expect(keyed('w1')).toHaveLength(1);
    expect(h.ctx.db.select().from(mailbox).all().map((m) => m.type)).toEqual(['brief', 'report']);
    expect(h.ctx.db.select().from(harnessCalls).all()).toHaveLength(2);
    expect(runner.calls).toEqual([]);
    // The id belongs to the session: another one may have the same.
    expect((await use(w1, 'submit_report', { ...REPORT, summary: 'More.' }, 'toolu_1')).content).toBe('delivered, stop now');
  });
});

describe('the mailbox', () => {
  it.each([true, false])('sends a report once when the connection drops before the runner has answered, also when app restarts (the runner had taken it: %s)', async (knows) => {
    let drops = false;
    const taken = new Map<string, string[]>();
    const onSession = (method: string) => (drops && method === 'session.send' ? (runner.socket.terminate(), new Promise<void>(() => {})) : undefined);
    await boot({ taken, onSession });
    const { main } = await startTask();
    const w1 = await spawn(main);
    await turn(main);
    await play(w1, INIT);
    drops = true;
    void use(w1, 'submit_report', REPORT).catch(() => {});
    await waitUntil(() => status(main) === 'queued');
    expect(messages(main).at(-1)).toMatchObject({ origin: 'worker', text: FIXED, unsent: true });

    if (!knows) taken.clear();
    const { root } = h;
    await h.close();
    await boot({ taken }, root);
    await settle();
    expect(sends(main)).toEqual(knows ? [] : [{ message: FIXED, synthetic: true }]);
    expect(starts(main)).toMatchObject([{ resume: `sdk-${main}` }]);
    expect(messages(main).slice(1)).toEqual([expect.not.objectContaining({ unsent: true })]);
    expect([status(main), undelivered()]).toEqual([knows ? 'idle' : 'running', []]);
  });

  it('holds reports for a main that the user stopped, and sends them as one message in front of Resume', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }, { key: 'w2', agent: 'reader' }], { agent: 'coder' });
    const [w1, w2] = [await spawn(main), await spawn(main, 'w2')];
    await post(`/sessions/${main}/interrupt`);
    await play(main, IDLE);
    for (const id of [w1, w2]) await use(id, 'submit_report', { ...REPORT, summary: `From ${row(id).key}.`, artifacts: [] });
    await settle();
    expect([status(main), sends(main).length]).toEqual(['interrupted', 1]);
    expect((await post(`/sessions/${main}/resume`)).status).toBe(200);
    expect(sends(main).slice(1)).toEqual([
      { message: `${reportBlock('w1', 'done', 'From w1.')}\n\n${reportBlock('w2', 'done', 'From w2.')}`, synthetic: true },
      { message: 'The session was interrupted. Continue where you left off.' },
    ]);
    // The turn that the last of them began has the point.
    expect(messages(main).slice(1)).toEqual([
      expect.not.objectContaining({ snapshot: expect.anything() }),
      expect.objectContaining({ origin: 'harness', snapshot: '1766150000000' }),
    ]);
  });

  it('a report waits in front of what the user says, and what could not go out is taken back', async () => {
    let refuse = '';
    await boot({ onSession: (method) => (method === 'session.send' && refuse === 'all' ? Promise.reject(new RpcError(RPC_ERROR.TIMEOUT, 'no answer')) : undefined) });
    const { main } = await startTask();
    const w1 = await spawn(main);
    await post(`/sessions/${main}/interrupt`);
    await play(main, IDLE);
    await use(w1, 'submit_report', REPORT);
    refuse = 'all';
    expect((await post(`/sessions/${main}/messages`, { text: 'go on' })).status).toBe(502);
    expect([messages(main).length, undelivered().length, status(main)]).toEqual([1, 1, 'interrupted']);
    refuse = '';
    expect((await post(`/sessions/${main}/messages`, { text: 'go on' })).status).toBe(200);
    expect(sends(main).slice(-2)).toEqual([{ message: FIXED, synthetic: true }, { message: 'go on' }]);
    expect(messages(main).slice(1)).toMatchObject([{ origin: 'worker' }, { origin: 'user', text: 'go on' }]);
  });
});

describe('the notice of a restore and a message of a worker', () => {
  const written = [{ path: 'src/b.ts', before: 'new', after: 'old' }];
  const restore = async () => expect((await post('/workspaces/demo/snapshots/1766150000001/restore', { paths: ['x'] })).status).toBe(200);
  const NOTICE = /^<files_restored [^]*\n- changed back: src\/b\.ts\n<\/files_restored>$/;

  it('go out as two messages, the notice first and without the flag', async () => {
    await boot({ snapshots: { restore: () => ({ written, sessionId: null }) } });
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main);
    await play(w1, INIT);
    await restore();
    await use(w1, 'submit_report', REPORT);
    await settle();
    expect(sends(main).slice(1)).toEqual([{ message: expect.stringMatching(NOTICE) }, { message: FIXED, synthetic: true }]);
    expect(messages(main).at(-1)).toMatchObject({ origin: 'worker', restored: { total: 1 } });
    await turn(main);
    await post(`/sessions/${main}/messages`, { text: 'thanks' });
    expect(sends(main).at(-1)).toEqual({ message: 'thanks' });
  });

  it('are each sent once when the connection drops right after the notice', async () => {
    let drops = false;
    const taken = new Map<string, string[]>();
    const onSession = (method: string) => (drops && method === 'session.send' ? (runner.socket.terminate(), new Promise<void>(() => {})) : undefined);
    await boot({ taken, onSession, snapshots: { restore: () => ({ written, sessionId: null }) } });
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main);
    await play(w1, INIT);
    await restore();
    drops = true;
    void use(w1, 'submit_report', REPORT).catch(() => {});
    await waitUntil(() => status(main) === 'queued');
    expect(sends(main).slice(1)).toEqual([{ message: expect.stringMatching(NOTICE) }]);
    runner = await connectRunner(h, { taken, liveSessionIds: [main, w1], turns: { inTurn: [main, w1] } });
    await settle();
    expect(sends(main)).toEqual([{ message: FIXED, synthetic: true }]);
    await turn(main);
    await post(`/sessions/${main}/messages`, { text: 'thanks' });
    expect(sends(main).at(-1)).toEqual({ message: 'thanks' });
  });

  it('stays in front of what main says to a worker', async () => {
    await boot({ snapshots: { restore: () => ({ written, sessionId: null }) } });
    const { main } = await startTask();
    const w1 = await spawn(main);
    await play(w1, INIT);
    await use(w1, 'submit_report', REPORT);
    await play(w1, SUCCESS, IDLE);
    await turn(main);
    await restore();
    await use(main, 'message_worker', { key: 'w1', text: 'And the tests.' });
    await settle();
    expect(sends(w1).slice(1)).toEqual([{ message: expect.stringMatching(/^<files_restored [^]*<\/files_restored>\n\nAnd the tests\.$/) }]);
  });
});

describe('a worker that ends without a report', () => {
  it('is reminded once, then its last message is the report', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await turn(main);
    await turn(w1, says('I looked around.'));
    expect(sends(w1).slice(1)).toEqual([{ message: REPORT_REMINDER }]);
    expect(messages(w1).at(-1)).toMatchObject({ origin: 'harness', text: REPORT_REMINDER });
    expect(status(w1)).toBe('running');
    expect(sends(main)).toHaveLength(1);

    await turn(w1, says('Half of it works.'), { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } });
    expect(sends(w1)).toHaveLength(2);
    expect(status(w1)).toBe('done');
    expect(sends(main)).toHaveLength(2);
    expect(sends(main)[1]).toMatchObject({ synthetic: true, message: expect.stringMatching(/^<worker_report key="w1" status="partial">\nThe last message of the worker:\nHalf of it works\.\n\nOpen issues:\n- The worker did not hand in a report/) });

    // More work from main, and it starts over.
    await use(main, 'message_worker', { key: 'w1', text: 'Finish it.' });
    await settle();
    await turn(w1);
    expect(sends(w1).slice(2)).toEqual([{ message: 'Finish it.' }, { message: REPORT_REMINDER }]);
  });

  it('is not reminded by the `idle` of a turn that a message has followed already', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await play(w1, INIT, SUCCESS);
    await use(main, 'message_worker', { key: 'w1', text: 'And the tests.' });
    await settle();
    await play(w1, IDLE);
    expect(sends(w1).map((s) => s.message)).toEqual(['Write the fix.', 'And the tests.']);
  });

  const MAX_TURNS = { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Reached maximum number of turns (60)'] };
  it.each(['a turn that ends with an error', 'a process that ends', 'a start that fails'])('is blocked after %s, and main can make it try again', async (how) => {
    let broken = false;
    await boot({ onSession: (method) => (broken && method === 'session.start' ? Promise.reject(new Error('no process')) : undefined) });
    const { main } = await startTask();
    broken = how === 'a start that fails';
    expect(await use(main, 'spawn_worker', { key: 'w1' })).toEqual({ content: 'started' });
    const w1 = keyed('w1')[0]!.id;
    await settle();
    if (how !== 'a start that fails') await play(w1, { ...INIT, session_id: 'sdk-w' });
    if (how === 'a turn that ends with an error') await play(w1, MAX_TURNS, IDLE);
    if (how === 'a process that ends') await ends(w1, 'exited');
    await settle();
    expect(status(w1)).toBe('error');
    expect(sends(main)).toHaveLength(2);
    expect(sends(main)[1]!.message).toMatch(/^<worker_report key="w1" status="blocked">\nThe worker stopped because of an error \(\w+\): /);

    broken = false;
    expect(await use(main, 'message_worker', { key: 'w1', text: 'Try again.' })).toEqual({ content: 'delivered' });
    await settle();
    expect(status(w1)).toBe('running');
    // A worker that never read its brief gets that first.
    expect(sends(w1).at(-1)).toEqual({ message: how === 'a start that fails' ? 'Write the fix.\n\nTry again.' : 'Try again.' });
    await turn(w1);
    expect(sends(w1).at(-1)).toEqual({ message: REPORT_REMINDER });
  });

  it('holds the worker that depends on it, and main hears that at once', async () => {
    await boot({ onSession: (method, id) => (method === 'session.start' && row(id).key === 'w1' ? Promise.reject(new Error('no process')) : undefined) });
    const { main } = await startTask([{}, { key: 'w2', depends_on: ['w1'] }]);
    expect((await use(main, 'spawn_worker', { key: 'w2' })).content).toContain('w1 has not been started');
    await use(main, 'spawn_worker', { key: 'w1' });
    await settle();
    expect(sends(main).slice(1)).toEqual([
      { message: expect.stringMatching(/^<worker_report key="w1" status="blocked">/), synthetic: true },
      { message: expect.stringMatching(/^Workers on hold:\n- w2: w1 reported blocked, so w2 does not start\./) },
    ]);
  });

  it('tells main how it went when the user made it go on after an error', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await turn(main);
    await play(w1, { ...INIT, session_id: 'sdk-w' }, MAX_TURNS, IDLE);
    await post(`/sessions/${w1}/resume`);
    await turn(w1);
    expect(sends(w1).at(-1)).toEqual({ message: REPORT_REMINDER });
    await play(w1, INIT);
    await use(w1, 'submit_report', REPORT);
    await play(w1, SUCCESS, IDLE);
    expect(sends(main).slice(1).map((s) => /status="(\w+)"/.exec(s.message)![1])).toEqual(['blocked', 'done']);
    expect(status(w1)).toBe('done');
  });

  it('is left alone while the user has stopped it', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await play(w1, INIT);
    await post(`/sessions/${w1}/interrupt`);
    await play(w1, SUCCESS, IDLE);
    await ends(w1, 'idle_timeout');
    expect([status(w1), sends(w1).length, sends(main).length]).toEqual(['interrupted', 1, 1]);
  });

  it('is settled at the next hello when app missed the end of its turn', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    await turn(main);
    await play(w1, { ...INIT, session_id: 'sdk-w' }, SUCCESS);
    expect(sends(w1)).toHaveLength(1);
    const { root } = h;
    await h.close();
    await boot({}, root);
    await waitUntil(() => sends(w1).length === 1);
    expect(sends(w1)).toEqual([{ message: REPORT_REMINDER }]);
  });
});

describe('the point before a turn of a worker', () => {
  it('comes before the brief, a follow-up, an answer and Resume', async () => {
    await boot();
    const { main } = await startTask();
    const w1 = await spawn(main);
    const before = () => runner.snapshots.filter((s) => s.sessionId === w1).map((s) => runner.calls.slice(s.after).find((c) => c.id === w1)).map((c) => (c?.method === 'session.send' ? c.message : c?.method));
    await play(w1, { ...INIT, session_id: 'sdk-w' });
    await use(w1, 'ask_parent', { question: 'Which?' });
    await play(w1, SUCCESS, IDLE);
    await use(main, 'message_worker', { key: 'w1', text: 'This one.' });
    await settle();
    await play(w1, INIT);
    // In the middle of the turn there is none.
    await use(main, 'message_worker', { key: 'w1', text: 'Quickly.' });
    await settle();
    await use(w1, 'submit_report', REPORT);
    await play(w1, SUCCESS, IDLE);
    await use(main, 'message_worker', { key: 'w1', text: 'And the tests.' });
    await settle();
    await play(w1, INIT);
    await post(`/sessions/${w1}/interrupt`);
    await play(w1, IDLE);
    await post(`/sessions/${w1}/resume`);
    expect(before()).toEqual(['Write the fix.', 'This one.', 'And the tests.', 'The session was interrupted. Continue where you left off.']);
  });

  it('is not taken for a worker that cannot write', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }], { agent: 'coder' });
    const w1 = await spawn(main);
    await turn(w1);
    expect(sends(w1)).toHaveLength(2);
    expect([snapshotsOf(w1), snapshotsOf(main)]).toEqual([0, 1]);
    expect(messages(w1)[0]).toEqual({ origin: 'main', type: 'brief', text: 'Write the fix.' });
  });
});

describe('the cap of the task', () => {
  it('raised on one card, every session that it stopped goes on, and one at its own cap too keeps its card', async () => {
    await boot();
    const { main, taskId } = await startTask([{}, { key: 'w2', agent: 'reader' }]);
    const [w1, w2] = [await spawn(main), await spawn(main, 'w2')];
    const cap = h.ctx.db.select().from(tasks).get()!.budgetCapUsd;
    insertUsage(h, { taskId, sessionId: main, costUsd: cap });
    insertUsage(h, { taskId, sessionId: w2, costUsd: 0.6 });
    for (const id of [main, w1, w2]) {
      await play(id, { ...INIT, session_id: `sdk-${id}` });
      h.ctx.budget.raiseCard(id, h.ctx.budget.check(id));
      await play(id, IDLE);
    }
    const cards = () => h.ctx.db.select().from(approvals).all().filter((a) => a.decidedAt === null);
    expect(cards()).toHaveLength(3);
    const before = sends(main).length;
    const card = cards().find((c) => c.sessionId === main)!;
    expect((await post(`/approvals/${card.id}`, { kind: 'budget', decision: 'add', amountUsd: 5 })).status).toBe(200);
    await settle();
    expect(sends(main).slice(before)).toMatchObject([{ message: expect.stringMatching(/^Budget raised/) }]);
    expect(sends(w1).slice(1)).toMatchObject([{ message: expect.stringMatching(/^Budget raised/) }]);
    expect([status(main), status(w1), status(w2)]).toEqual(['running', 'running', 'waiting']);
    expect(sends(w2)).toHaveLength(1);
    expect(cards()).toMatchObject([{ sessionId: w2, requestJson: { exceeded: [{ scope: 'session' }] } }]);
  });
});
