import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { PlanDeltaRequest, PlanWorker } from '@harness/shared';
import { approvals, events, mailbox, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, addReader, browser, connectRunner, login, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/** Workers that only the user can start (DESIGN.md "Plan delta card"), with a fake runner. */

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
  return { status: res.statusCode, code: res.json().error?.code as string | undefined };
}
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
  runner.peer.notify('session.ended', { id, subtype: null, reason, error: null });
  await settle();
}

/** The main session of a task that skipped the Planner, after its first turn. */
async function startTask(workers: PlanWorker[] = []) {
  const workspaceId = newId();
  h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
  const res = await h.publicServer.inject({ method: 'POST', url: '/api/tasks', headers: { ...browser(), cookie }, payload: { request: 'Fix the bug', workspaceId, skipPlanner: true, agent: 'orchestrator' } });
  const { taskId, sessionId: main } = res.json() as { taskId: string; sessionId: string };
  if (workers.length > 0) {
    const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
    h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers } }).where(eq(plans.id, plan.id)).run();
  }
  await turn(main);
  return { taskId, main };
}

const CARD: PlanDeltaRequest = {
  toolUseId: 'toolu_1',
  key: 'w3',
  agent: 'coder',
  model: 'claude-sonnet-5-5',
  modelLabel: 'Sonnet 5.5',
  effort: 'low',
  provider: 'anthropic',
  budgetUsd: 0.4,
  brief: 'Add the tests.\n<!-- and nothing else -->',
  planned: false,
  autoAccept: false,
  waitsFor: [],
  warnings: [],
};
/** Until spawn_worker makes it (commit b), a card is put in as the orchestrator would. */
const openCard = (main: string, request: Partial<PlanDeltaRequest> = {}) => h.ctx.approvals.create(main, 'plan_delta', { ...CARD, ...request });
const approve = (id: string, autoAccept = false) => post(`/approvals/${id}`, { kind: 'plan_delta', decision: 'approve', autoAccept });
const refuse = (id: string, message?: string) => post(`/approvals/${id}`, { kind: 'plan_delta', decision: 'refuse', ...(message && { message }) });

const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const keyed = (key: string) => h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).all();
const taskStatus = () => h.ctx.db.select().from(tasks).get()!.status;
const pending = (taskId: string) => h.ctx.approvals.pendingForTask(taskId);
const sendsAll = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.send' && c.id === id ? [{ message: c.message, ...(c.synthetic && { synthetic: true }) }] : []));
/** Main's first message, the request, aside. */
const sends = (id: string) => sendsAll(id).filter((s) => s.message !== 'Fix the bug');
const starts = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.start' && c.id === id ? [c.config] : []));
const messages = (id: string) =>
  h.ctx.db.select().from(events).where(eq(events.sessionId, id)).orderBy(events.seq).all().filter((e) => e.type === 'harness.message').map((e) => e.payloadJson);
const results = (id: string) => h.ctx.db.select().from(events).where(eq(events.sessionId, id)).all().filter((e) => e.type === 'harness.result');

const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
const undelivered = () => h.ctx.db.select().from(mailbox).all().filter((m) => m.deliveredAt === null).map((m) => m.type);

const APPROVED = 'The user approved worker w3 (coder). It has started. Its report arrives as a message.';

describe('the Plan delta card', () => {
  it('starts what it shows when the user approves it, with the switch as the user left it, and main hears it in app voice', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const card = openCard(main);
    expect(pending(taskId).map((c) => c.kind)).toEqual(['plan_delta']);
    expect((await approve(card, true)).status).toBe(200);
    await settle();

    const [w3] = keyed('w3');
    expect(w3).toMatchObject({ taskId, parentId: main, role: 'worker', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budgetUsd: 0.4, autoAccept: true });
    expect(sendsAll(w3!.id)).toEqual([{ message: CARD.brief }]);
    // In app's own voice, without the flag, and it begins no round.
    expect(sends(main)).toEqual([{ message: APPROVED }]);
    expect(messages(main).at(-1)).toEqual({ origin: 'harness', text: APPROVED, approval: { key: 'w3', agent: 'coder', outcome: 'approved' } });
    expect(pending(taskId)).toEqual([]);
    // The system prompt of main is the one it started with.
    expect(starts(main)).toHaveLength(1);
  });

  it('starts the worker with auto-accept off unless the user turned it on', async () => {
    await boot();
    const { main } = await startTask();
    await approve(openCard(main, { autoAccept: true }));
    await settle();
    expect(keyed('w3')[0]!.autoAccept).toBe(false);
  });

  it('takes the reason of a refusal to main, and tells it not to ask again', async () => {
    await boot();
    const { taskId, main } = await startTask();
    expect((await refuse(openCard(main), 'Not now: the tests come with the next task.')).status).toBe(200);
    await settle();
    const text = "The user refused worker w3 (coder). The user's reason: Not now: the tests come with the next task.\nDo not ask for this work again unless the user asks for it.";
    expect(sends(main)).toEqual([{ message: text }]);
    expect(messages(main).at(-1)).toEqual({ origin: 'harness', text, approval: { key: 'w3', agent: 'coder', outcome: 'refused', reason: 'Not now: the tests come with the next task.' } });
    expect(keyed('w3')).toEqual([]);
    expect(pending(taskId)).toEqual([]);

    await refuse(openCard(main, { key: 'w4' }));
    await settle();
    expect(sends(main).at(-1)!.message).toBe('The user refused worker w4 (coder).\nDo not ask for this work again unless the user asks for it.');
  });

  it('starts one worker at most, for two answers at once, one after the other, or of both kinds', async () => {
    await boot();
    const { main } = await startTask();
    const card = openCard(main);
    const answers = await Promise.all([approve(card), approve(card), refuse(card)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409]);
    expect(answers.filter((a) => a.status === 409).map((a) => a.code)).toEqual(['approval_already_decided', 'approval_already_decided']);
    expect((await approve(card)).code).toBe('approval_already_decided');
    await settle();
    expect(keyed('w3')).toHaveLength(1);
    expect(sends(main)).toEqual([{ message: APPROVED }]);
  });

  it('keeps the task waiting for the user, so that nothing becomes a result, until it is answered', async () => {
    await boot();
    const { main } = await startTask();
    const card = openCard(main);
    // Main's turn ends while the card waits: the task waits, and is not at rest.
    await turn(main, says('# รอคุณอนุมัติ w3'));
    expect(row(main).status).toBe('idle');
    expect(taskStatus()).toBe('waiting');
    expect(results(main)).toEqual([]);
    await refuse(card);
    await settle();
    expect(taskStatus()).not.toBe('waiting');
    await turn(main, says('# ไม่ได้เพิ่ม w3'));
    expect(results(main)).toHaveLength(1);
    expect(taskStatus()).toBe('idle');
  });

  it('outlives a restart of app and of the runner, and its answer resumes a main that was closed for being idle', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const card = openCard(main);
    await ends(main, 'idle_timeout');
    const { root } = h;
    await h.close();
    await boot({}, root);
    expect(pending(taskId).map((c) => c.id)).toEqual([card]);
    // The runner too.
    runner = await connectRunner(h);
    await settle();
    expect(pending(taskId).map((c) => c.id)).toEqual([card]);
    expect(row(main).status).toBe('idle');

    expect((await approve(card)).status).toBe(200);
    await settle();
    expect(starts(main).at(-1)).toMatchObject({ resume: `sdk-${main}`, harness: 'main' });
    expect(messages(main).at(-1)).toMatchObject({ origin: 'harness', text: APPROVED });
    await waitUntil(() => keyed('w3').length === 1);
  });

  it('is withdrawn by Stop task and by Done, and main is not woken to hear it', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const card = openCard(main);
    await turn(main, says('# รอคุณอนุมัติ w3'));
    expect([taskStatus(), results(main)]).toEqual(['waiting', []]);
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    expect(pending(taskId)).toEqual([]);
    expect((await approve(card)).code).toBe('approval_expired');
    // Nothing goes on by itself any more, but main's last word is that it waits: no result.
    expect(taskStatus()).toBe('idle');
    expect(results(main)).toEqual([]);

    const second = openCard(main, { key: 'w4' });
    expect((await post(`/tasks/${taskId}/done`)).status).toBe(200);
    expect(taskStatus()).toBe('done');
    expect((await refuse(second)).code).toBe('approval_expired');
    await settle();
    expect(sends(main)).toEqual([]);
    expect(keyed('w3')).toEqual([]);
    expect(undelivered()).toEqual(['withdrawn', 'withdrawn']);
  });

  it('leaves the card when the worker cannot start, so that the user can still refuse it', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const card = openCard(main, { agent: 'gone' });
    const res = await approve(card);
    expect(res.status).toBe(404);
    expect(pending(taskId).map((c) => c.id)).toEqual([card]);
    expect((await refuse(card)).status).toBe(200);
  });
});

describe('the answer', () => {
  it('waits for a main that the user stopped, after what workers said, and is not lost when it cannot go out', async () => {
    let fail = 0;
    await boot({ onSession: (method) => (method === 'session.send' && fail > 0 && --fail === 0 ? Promise.reject(new RpcError(RPC_ERROR.TIMEOUT, 'no answer')) : undefined) });
    const worker: PlanWorker = { key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
    const { main } = await startTask([worker]);
    expect(await use(main, 'spawn_worker', { key: 'w1' })).toEqual({ content: 'started' });
    const [w1] = keyed('w1');
    await waitUntil(() => sendsAll(w1!.id).length === 1);
    // Stopped by the user in its next turn.
    expect((await post(`/sessions/${main}/messages`, { text: 'Check it.' })).status).toBe(200);
    await post(`/sessions/${main}/interrupt`);
    await play(main, IDLE);
    await play(w1!.id, INIT);
    await use(w1!.id, 'submit_report', { status: 'done', summary: 'Fixed it.', artifacts: [], open_issues: [] });
    await refuse(openCard(main), 'ทำเอง');
    await settle();
    expect([row(main).status, sends(main).length, undelivered()]).toEqual(['interrupted', 1, ['report', 'approval_result']]);

    // The report goes out, then the answer does not. Like a report, it goes in front of the next message.
    fail = 2;
    expect((await post(`/sessions/${main}/resume`)).status).toBe(502);
    expect([row(main).status, undelivered()]).toEqual(['running', ['approval_result']]);
    await turn(main);
    expect(undelivered()).toEqual(['approval_result']);
    expect((await post(`/sessions/${main}/messages`, { text: 'go on' })).status).toBe(200);
    const REFUSED = ["The user refused worker w3 (coder). The user's reason: ทำเอง", false];
    expect(sends(main).slice(1).map((s) => [s.message.split('\n')[0], s.synthetic ?? false])).toEqual([['<worker_report key="w1" status="done">', true], REFUSED, REFUSED, ['go on', false]]);
    expect(undelivered()).toEqual([]);
  });
});

describe('a withdrawn card', () => {
  const withdrawn = (key = 'w3') => `The request for worker ${key} (coder) was withdrawn, so ${key} has not started. Call spawn_worker again if it is still needed.`;
  const line = (key = 'w3') => ({ origin: 'harness', text: withdrawn(key), approval: { key, agent: 'coder', outcome: 'withdrawn' } });
  const resultSeqs = (id: string) => results(id).map((e) => (e.payloadJson as { seq: number }).seq);

  it('leaves its round without a result, keeps the one of an earlier round, and goes with the next message, which begins a round', async () => {
    await boot();
    const { taskId, main } = await startTask();
    await post(`/sessions/${main}/messages`, { text: 'Check it.' });
    await turn(main, says('# ตรวจแล้ว'));
    const first = resultSeqs(main);
    expect(first).toHaveLength(1);

    // The next round asks for a worker, and the user stops the task while only the card waits.
    await post(`/sessions/${main}/messages`, { text: 'Add the tests.' });
    openCard(main);
    await turn(main, says('# รอคุณอนุมัติ w3'));
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    await settle();
    expect([row(main).status, taskStatus(), resultSeqs(main), undelivered()]).toEqual(['idle', 'idle', first, ['withdrawn']]);
    // Nothing wakes main for it, also not a runner that connects again.
    runner = await connectRunner(h);
    await settle();
    expect([sends(main), resultSeqs(main), undelivered()]).toEqual([[], first, ['withdrawn']]);

    // The task is at rest, so the user's message begins a round. The line goes in front of it.
    await post(`/sessions/${main}/messages`, { text: 'Go on without it.' });
    expect(sends(main)).toEqual([{ message: withdrawn() }, { message: 'Go on without it.' }]);
    expect(messages(main).slice(-2)).toEqual([line(), { origin: 'user', text: 'Go on without it.', beginsRound: true }]);
    expect(undelivered()).toEqual([]);
    await turn(main, says('# ทำต่อโดยไม่มี w3'));
    expect(resultSeqs(main)).toHaveLength(2);
  });

  it('outlives a restart of app after Done, and goes with the message that opens the task again', async () => {
    await boot();
    const { taskId, main } = await startTask();
    openCard(main);
    openCard(main, { key: 'w4' });
    await turn(main, says('# รอคุณอนุมัติ w3 และ w4'));
    expect((await post(`/tasks/${taskId}/done`)).status).toBe(200);
    expect([taskStatus(), results(main), undelivered()]).toEqual(['done', [], ['withdrawn', 'withdrawn']]);

    const { root } = h;
    await h.close();
    await boot({}, root);
    await settle();
    // App looks at every open task once the runner has said who is in a turn: still no result, and nobody is woken.
    expect([results(main), sends(main), undelivered()]).toEqual([[], [], ['withdrawn', 'withdrawn']]);

    await post(`/sessions/${main}/messages`, { text: 'Go on.' });
    expect(sends(main)).toEqual([{ message: withdrawn('w3') }, { message: withdrawn('w4') }, { message: 'Go on.' }]);
    expect(messages(main).slice(-3)).toEqual([line('w3'), line('w4'), { origin: 'user', text: 'Go on.', beginsRound: true }]);
    expect(taskStatus()).toBe('running');
    await turn(main, says('# ทำต่อแล้ว'));
    expect(results(main)).toHaveLength(1);
  });

  it('goes with Resume of a main that Stop task interrupted, and only then may its round have a result', async () => {
    await boot();
    const { taskId, main } = await startTask();
    await post(`/sessions/${main}/messages`, { text: 'Add the tests.' });
    await play(main, { ...INIT, session_id: `sdk-${main}` });
    openCard(main);
    await post(`/tasks/${taskId}/stop`);
    await play(main, IDLE);
    expect([row(main).status, results(main), undelivered()]).toEqual(['interrupted', [], ['withdrawn']]);

    expect((await post(`/sessions/${main}/resume`)).status).toBe(200);
    expect(sends(main).slice(-2).map((s) => s.message.split('\n')[0])).toEqual([withdrawn(), 'The session was interrupted. Continue where you left off.']);
    // App's own messages begin no round.
    expect(messages(main).at(-2)).toEqual(line());
    expect(messages(main).at(-1)).not.toHaveProperty('beginsRound');
    await turn(main, says('# ทำต่อแล้ว'));
    expect(results(main)).toHaveLength(1);
  });
});

describe('a stored card', () => {
  it('that cannot be read is skipped, and the task does not wait for it forever', async () => {
    await boot();
    const { taskId, main } = await startTask();
    h.ctx.db.insert(approvals).values({ id: newId(), sessionId: main, kind: 'plan_delta', requestJson: { key: 'w3' }, createdAt: Date.now() }).run();
    expect(pending(taskId)).toEqual([]);
  });
});
