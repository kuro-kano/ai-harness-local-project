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
  effort: 'low',
  budgetUsd: 0.4,
  brief: 'Add the tests.\n<!-- and nothing else -->',
  planned: false,
  autoAccept: false,
  waitsFor: [],
  warnings: [],
};
/** Until spawn_worker makes it (commit b), a card is put in as the orchestrator would. */
const openCard = (main: string, request: Partial<PlanDeltaRequest> = {}) => h.ctx.approvals.create(main, 'plan_delta', { ...CARD, ...request });
/** The answer of a card on which nothing was picked: the version and the effort that it shows. */
function approve(id: string, autoAccept = false) {
  const { model, effort } = h.ctx.db.select().from(approvals).where(eq(approvals.id, id)).get()!.requestJson as PlanDeltaRequest;
  return post(`/approvals/${id}`, { kind: 'plan_delta', decision: 'approve', model: h.ctx.catalog.resolve(model), effort, autoAccept });
}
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

const use = (id: string, tool: string, args: object = {}, toolUseId: string = newId()) =>
  runner.peer.request('harness.call', { id, toolUseId, tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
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
    expect(messages(main).at(-1)).toEqual({ origin: 'harness', text: APPROVED, approval: { key: 'w3', agent: 'coder', planned: false, outcome: 'approved' } });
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
    expect(messages(main).at(-1)).toEqual({ origin: 'harness', text, approval: { key: 'w3', agent: 'coder', planned: false, outcome: 'refused', reason: 'Not now: the tests come with the next task.' } });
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

  it('starts no second worker of a key, and keeps the card, when one has started meanwhile', async () => {
    await boot();
    const worker: PlanWorker = { key: 'w3', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
    const { taskId, main } = await startTask([worker]);
    // spawn_worker never opens a card for a key that has a worker, so the test puts one in.
    const card = openCard(main);
    expect(await use(main, 'spawn_worker', { key: 'w3' })).toMatchObject({ content: expect.stringMatching(/^pending_approval/) });
    h.ctx.approvals.expire(pending(taskId));
    expect(await use(main, 'spawn_worker', { key: 'w3' })).toEqual({ content: 'started' });
    h.ctx.db.update(approvals).set({ decidedAt: null, decisionJson: null }).where(eq(approvals.id, card)).run();
    expect(await approve(card)).toEqual({ status: 409, code: 'worker_started' });
    expect([keyed('w3'), pending(taskId).map((c) => c.id)]).toEqual([[expect.objectContaining({ key: 'w3' })], [card]]);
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
  const line = (key = 'w3') => ({ origin: 'harness', text: withdrawn(key), approval: { key, agent: 'coder', planned: false, outcome: 'withdrawn' } });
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

describe('spawn_worker outside the plan', () => {
  const BRIEF = 'Add the tests.\n<!-- and nothing else -->';
  const PENDING = { content: 'pending_approval: w3 starts only if the user approves it. The decision arrives later as a message.' };
  const spawnW3 = (main: string, args: object = {}, toolUseId?: string) => use(main, 'spawn_worker', { key: 'w3', brief: BRIEF, agent: 'coder', ...args }, toolUseId);
  const cards = (taskId: string) => pending(taskId).flatMap((c) => (c.kind === 'plan_delta' ? [c] : []));
  const toolCards = (taskId: string) => pending(taskId).filter((c) => c.kind === 'tool');

  it('opens one card with what would start, answers pending_approval, and changes nothing when asked again', async () => {
    await boot();
    const { taskId, main } = await startTask();
    expect(await spawnW3(main, {}, 'toolu_a')).toEqual(PENDING);
    const [card] = cards(taskId);
    // From the agent: its model, its effort and its budget. The switch is off.
    expect(card!.request).toEqual({
      toolUseId: 'toolu_a',
      key: 'w3',
      agent: 'coder',
      model: 'sonnet',
      effort: 'high',
      budgetUsd: 5,
      brief: BRIEF,
      planned: false,
      autoAccept: false,
      waitsFor: [],
      warnings: [],
    });
    expect(taskStatus()).toBe('waiting');
    // The same key again, also with another brief or agent: the same answer, and the card stays as it was.
    expect(await spawnW3(main, { brief: 'Something else.', agent: 'writer' })).toEqual(PENDING);
    expect(cards(taskId).map((c) => [c.id, c.request.brief, c.request.agent])).toEqual([[card!.id, BRIEF, 'coder']]);
    expect((await use(main, 'list_workers')).content).toBe("Workers of this task:\n- w3: coder, waits for the user's approval.");
    expect(await use(main, 'message_worker', { key: 'w3', text: 'hi' })).toEqual({ isError: true, content: "w3 has not started: it waits for the user's approval." });
    expect(keyed('w3')).toEqual([]);
    // The same call once more, as after a reconnect: its stored answer.
    expect(await spawnW3(main, {}, 'toolu_a')).toEqual(PENDING);
    expect(cards(taskId)).toHaveLength(1);
  });

  it('refuses at once, with the reason and no card, what can never start', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const noAgent = await use(main, 'spawn_worker', { key: 'w3', brief: BRIEF });
    expect(noAgent.isError).toBe(true);
    expect(noAgent.content).toMatch(/^w3 is not in the approved plan\. Call spawn_worker again with a brief and one of these agents:\n- coder: /);
    expect(noAgent.content).not.toContain('- orchestrator:');
    expect(noAgent.content).not.toContain('- local-helper:');
    const refusal = async (args: object) => {
      const answer = await spawnW3(main, args);
      expect(answer.isError).toBe(true);
      return answer.content.split('\n')[0];
    };
    expect(await refusal({ agent: 'nobody' })).toBe('There is no agent "nobody". Call spawn_worker again with one of these agents:');
    expect(await refusal({ agent: 'orchestrator' })).toBe('"orchestrator" is a main agent and cannot run as worker. Call spawn_worker again with one of these agents:');
    expect(await refusal({ agent: 'local-helper' })).toMatch(/^"local-helper" cannot start\. .*ollama:choose-a-model.* Call spawn_worker again with one of these agents:$/);
    expect(await refusal({ brief: undefined })).toBe('w3 is not in the approved plan, so it needs a brief: a worker starts with an empty context. Call spawn_worker again with key, brief and agent.');
    expect((await use(main, 'spawn_worker', { key: 'w 3', brief: BRIEF, agent: 'coder' })).isError).toBe(true);
    expect(await use(main, 'spawn_worker', { key: 'main', brief: BRIEF, agent: 'coder' })).toEqual({ isError: true, content: 'main is you. Choose another key.' });
    expect([pending(taskId), keyed('w3'), taskStatus()]).toEqual([[], [], 'idle']);
  });

  it('warns when the cards that wait and this one together go over the workers of a plan or the cap of the task, and the approval starts it anyway', async () => {
    await boot();
    const { taskId, main } = await startTask();
    await h.ctx.settings.update({ 'workers.max_per_plan': 1 });
    // The task's cap is $5, and coder's budget is $5: one card fits, two do not.
    expect(await spawnW3(main)).toEqual(PENDING);
    expect(await use(main, 'spawn_worker', { key: 'w4', brief: 'Write the docs.', agent: 'writer' })).toMatchObject({ content: expect.stringMatching(/^pending_approval: w4 /) });
    const [first, second] = cards(taskId);
    expect(first!.request.warnings).toEqual([]);
    expect(second!.request.warnings).toEqual([
      { kind: 'max_workers', max: 1, count: 2, waiting: 1 },
      { kind: 'task_budget', capUsd: 5, usedUsd: 0, waitingUsd: 5, budgetUsd: 5 },
    ]);
    // No later check of workers.max_per_plan refuses it.
    expect((await approve(second!.id)).status).toBe(200);
    await settle();
    expect(keyed('w4')).toHaveLength(1);
    expect(sends(main).at(-1)!.message).toBe('The user approved worker w4 (writer). It has started. Its report arrives as a message.');
    // A worker that has started counts as one of the task's.
    expect(await use(main, 'spawn_worker', { key: 'w5', brief: 'Check it.', agent: 'reviewer' })).toMatchObject({ content: expect.stringMatching(/^pending_approval/) });
    expect(cards(taskId).at(-1)!.request.warnings[0]).toEqual({ kind: 'max_workers', max: 1, count: 3, waiting: 1 });
  });

  it('starts what the user approved, whose report reaches main and is one of the result', async () => {
    await boot();
    const { taskId, main } = await startTask();
    await spawnW3(main);
    await turn(main, says('# รอคุณอนุมัติ w3'));
    expect(results(main)).toEqual([]);
    await approve(cards(taskId)[0]!.id);
    await settle();
    const [w3] = keyed('w3');
    expect(w3).toMatchObject({ agent: 'coder', model: 'claude-sonnet-5-5', effort: 'high', budgetUsd: 5, autoAccept: false });
    expect(sendsAll(w3!.id)).toEqual([{ message: BRIEF }]);
    // An approved worker takes no other agent.
    expect((await spawnW3(main, { agent: 'writer' })).content).toMatch(/^w3 has started already\./);
    await turn(main, says('w3 เริ่มแล้ว'));
    await play(w3!.id, { ...INIT, session_id: `sdk-${w3!.id}` });
    await use(w3!.id, 'submit_report', { status: 'done', summary: 'Added 4 tests.', artifacts: ['a.test.ts'], open_issues: [] });
    await play(w3!.id, SUCCESS, IDLE);
    expect(sends(main).at(-1)!.message).toMatch(/^<worker_report key="w3" status="done">\nAdded 4 tests\./);
    await turn(main, says('# เพิ่ม test แล้ว\n- w3: เพิ่ม test 4 ตัว'));
    expect(results(main)).toHaveLength(1);
    // The web finds the worker of a row in the result by its key.
    const res = await h.publicServer.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { ...browser(), cookie } });
    expect((res.json() as { sessions: { id: string; key: string | null }[] }).sessions.find((s) => s.id === w3!.id)?.key).toBe('w3');
  });

  describe('in plan mode', () => {
    const ask = (id: string, toolUseId: string, input: object, toolName = 'mcp__harness__spawn_worker') =>
      runner.peer.request('permission.request', { id, toolName, input, toolUseId } as Parameters<typeof runner.peer.request<'permission.request'>>[1], { timeoutMs: null });
    const W3 = { key: 'w3', brief: BRIEF, agent: 'coder' };

    it('opens the card at the question, answers it with allow, and the call itself then answers pending_approval', async () => {
      await boot();
      const { taskId, main } = await startTask();
      expect(await ask(main, 'toolu_p', W3)).toEqual({ behavior: 'allow' });
      expect(cards(taskId).map((c) => c.request.toolUseId)).toEqual(['toolu_p']);
      expect(toolCards(taskId)).toEqual([]);
      // Asked again after a reconnect: the same answer, and no second card.
      expect(await ask(main, 'toolu_p', W3)).toEqual({ behavior: 'allow' });
      expect(await spawnW3(main, {}, 'toolu_p')).toEqual(PENDING);
      expect(cards(taskId)).toHaveLength(1);
      // Another call while the card waits: allowed, and it changes nothing.
      expect(await ask(main, 'toolu_q', W3)).toEqual({ behavior: 'allow' });
      expect(await spawnW3(main, {}, 'toolu_q')).toEqual(PENDING);
      expect(cards(taskId)).toHaveLength(1);
    });

    it('ends at the card when the user answers it before the call arrives, approved or refused, also after a restart of app or a change of the plan', async () => {
      await boot();
      const { taskId, main } = await startTask();
      await ask(main, 'toolu_1', W3);
      // A second call that was allowed because the card waited.
      await ask(main, 'toolu_2', W3);
      await approve(cards(taskId)[0]!.id);
      await settle();
      expect(keyed('w3')).toHaveLength(1);
      // The decision reaches main as its own message: the calls only say pending_approval.
      expect(await spawnW3(main, {}, 'toolu_1')).toEqual(PENDING);
      expect(await spawnW3(main, {}, 'toolu_2')).toEqual(PENDING);
      expect([keyed('w3').length, pending(taskId)]).toEqual([1, []]);

      await ask(main, 'toolu_3', { ...W3, key: 'w4' });
      await refuse(cards(taskId)[0]!.id, 'ทำเอง');
      // The plan now has w4 as a worker that starts by itself, and app restarts before the call arrives.
      const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
      h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: [{ key: 'w4', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'x', depends_on: [], run: 'auto' }] } }).where(eq(plans.id, plan.id)).run();
      const { root } = h;
      await h.close();
      await boot({ liveSessionIds: [main] }, root);
      await settle();
      expect(await use(main, 'spawn_worker', { key: 'w4', brief: BRIEF, agent: 'coder' }, 'toolu_3')).toEqual({ content: PENDING.content.replace('w3', 'w4') });
      expect([keyed('w4'), pending(taskId)]).toEqual([[], []]);
    });

    it('denies a call that crosses with a blocked report, and main counts as told by the reason', async () => {
      let mainId = '';
      let release: (() => void) | null = null;
      // Main's next message stays on its way until the test lets it go.
      await boot({ onSession: (method, id) => (method === 'session.send' && id === mainId && release === null ? new Promise<void>((resolve) => (release = resolve)) : undefined) });
      const w1: PlanWorker = { key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
      const { main } = await startTask([w1, { ...w1, key: 'w2', brief: 'Write the tests.', depends_on: ['w1'] }]);
      await use(main, 'spawn_worker', { key: 'w1' });
      await use(main, 'spawn_worker', { key: 'w2' });
      const [one] = keyed('w1');
      mainId = main;
      await play(one!.id, { ...INIT, session_id: `sdk-${one!.id}` });
      await use(one!.id, 'submit_report', { status: 'blocked', summary: 'No access.', artifacts: [], open_issues: [] });
      await play(one!.id, SUCCESS, IDLE);
      await waitUntil(() => release !== null);
      // The report is on its way to main, and the notice about w2 waits behind it, as w2 does with its brief.
      expect(undelivered()).toEqual(['brief', 'held']);
      const denied = await ask(main, 'toolu_h', { key: 'w2' });
      expect(denied).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/^w2 is in the queue already\. coder, queued: w1 reported blocked, so w2 does not start\./) });
      // The reason has told main, so no notice follows.
      expect(undelivered()).toEqual(['brief']);
      release!();
      await settle();
      expect(sends(main).filter((s) => s.message.startsWith('Workers on hold:'))).toEqual([]);
    });

    it('denies with the reason what can never start, and asks with a Thai card about a worker that would start', async () => {
      await boot();
      const { taskId, main } = await startTask([{ key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' }]);
      const denied = await ask(main, 'toolu_d', { key: 'w3', brief: BRIEF });
      expect(denied).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/^w3 is not in the approved plan\. Call spawn_worker again with a brief and one of these agents:\n- coder: /) });
      expect(await ask(main, 'toolu_e', { key: 'w 3' })).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/^The input of spawn_worker is not valid: /) });
      expect(pending(taskId)).toEqual([]);

      // w1 would start: the user is asked as for any call, and only then does it start.
      const asked = ask(main, 'toolu_w1', { key: 'w1' });
      await waitUntil(() => toolCards(taskId).length === 1);
      expect(toolCards(taskId)[0]).toMatchObject({ request: { toolName: 'mcp__harness__spawn_worker', toolUseId: 'toolu_w1' } });
      expect([keyed('w1'), cards(taskId)]).toEqual([[], []]);
      expect((await post(`/approvals/${toolCards(taskId)[0]!.id}`, { kind: 'tool', decision: 'allow_once' })).status).toBe(200);
      expect(await asked).toEqual({ behavior: 'allow' });
      expect(await use(main, 'spawn_worker', { key: 'w1' }, 'toolu_w1')).toEqual({ content: 'started' });
      // So does message_worker.
      // Left open: the runner goes away at the end of the test.
      ask(main, 'toolu_m', { key: 'w1', text: 'Also the docs.' }, 'mcp__harness__message_worker').catch(() => {});
      await waitUntil(() => toolCards(taskId).length === 1);
      expect(toolCards(taskId)[0]).toMatchObject({ request: { toolName: 'mcp__harness__message_worker' } });
    });
  });
});

describe('a "รอฉันกด" worker', () => {
  const W1: PlanWorker = { key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
  const pendingText = (key: string) => `pending_approval: ${key} starts only if the user approves it. The decision arrives later as a message.`;
  const cardOf = (taskId: string, key: string) => pending(taskId).find((c) => c.kind === 'plan_delta' && c.request.key === key) as Extract<ReturnType<typeof pending>[number], { kind: 'plan_delta' }>;
  const autoAccept = (taskId: string, keys: string[]) => h.ctx.db.update(plans).set({ autoAcceptJson: keys }).where(eq(plans.taskId, taskId)).run();
  async function reports(id: string, status: 'done' | 'blocked', summary: string) {
    await play(id, { ...INIT, session_id: `sdk-${id}` });
    await use(id, 'submit_report', { status, summary, artifacts: [], open_issues: [] });
    await play(id, SUCCESS, IDLE);
  }
  const list = async (main: string) => (await use(main, 'list_workers')).content;

  it('starts from its card, which shows the brief that main refined, the switch of the Plan card and what it waits for, and pressed early only queues it', async () => {
    await boot();
    const { taskId, main } = await startTask([W1, { ...W1, key: 'w2', brief: 'Write the tests.', depends_on: ['w1'], run: 'manual' }, { ...W1, key: 'w3', brief: 'Write the docs.', depends_on: ['w1'], run: 'manual' }]);
    autoAccept(taskId, ['w2']);
    expect(await use(main, 'spawn_worker', { key: 'w1' })).toEqual({ content: 'started' });
    expect(await use(main, 'spawn_worker', { key: 'w2', brief: 'Write the tests of the fix.' })).toEqual({ content: pendingText('w2') });
    expect(await use(main, 'spawn_worker', { key: 'w3' })).toEqual({ content: pendingText('w3') });
    expect(cardOf(taskId, 'w2').request).toEqual({
      toolUseId: expect.any(String),
      key: 'w2',
      agent: 'coder',
      model: 'claude-sonnet-5-5',
      effort: 'low',
      budgetUsd: 0.5,
      brief: 'Write the tests of the fix.',
      planned: true,
      autoAccept: true,
      waitsFor: ['w1'],
      warnings: [],
    });
    expect(cardOf(taskId, 'w3').request).toMatchObject({ brief: 'Write the docs.', autoAccept: false, waitsFor: ['w1'] });
    // Main cannot put another agent behind the switch.
    expect((await use(main, 'spawn_worker', { key: 'w2', agent: 'writer' })).content).toMatch(/^w2 is in the approved plan, where its agent is coder\./);
    expect(await list(main)).toBe("Workers of this task:\n- w1: coder, running.\n- w2: coder, waits for the user's approval.\n- w3: coder, waits for the user's approval.");

    // Pressed before w1 has reported: in the queue, with the switch as the user left it.
    await approve(cardOf(taskId, 'w2').id, true);
    await settle();
    const [w2] = keyed('w2');
    expect(w2).toMatchObject({ status: 'queued', autoAccept: true, budgetUsd: 0.5 });
    expect(sendsAll(w2!.id)).toEqual([]);
    expect(sends(main).at(-1)!.message).toBe('The user approved worker w2 (coder). It is queued: it waits for the report of w1. Its report arrives as a message.');

    // The card that still waits says what the report of w1 changes.
    await reports(keyed('w1')[0]!.id, 'done', 'Fixed it.');
    expect(cardOf(taskId, 'w3').request.waitsFor).toEqual([]);
    await settle();
    expect(sendsAll(w2!.id).map((s) => s.message.split('\n')[0])).toEqual(['Write the tests of the fix.']);
    expect(sendsAll(w2!.id)[0]!.message).toContain('<worker_report key="w1" status="done">');
  });

  it('holds the workers that wait for it when the user does not start it, as a blocked report does, until the user starts it after all', async () => {
    await boot();
    const { taskId, main } = await startTask([
      { ...W1, run: 'manual' },
      { ...W1, key: 'w2', brief: 'Write the tests.', depends_on: ['w1'] },
      { ...W1, key: 'w3', brief: 'Write the docs.', agent: 'researcher', depends_on: ['w1'] },
    ]);
    expect((await use(main, 'spawn_worker', { key: 'w2' })).content).toBe('queued: w1 has not been started. Call spawn_worker for it too.');
    expect(await use(main, 'spawn_worker', { key: 'w1' })).toEqual({ content: pendingText('w1') });
    expect(await list(main)).toBe("Workers of this task:\n- w2: coder, queued: it waits for the report of w1. w1 waits for the user's approval.\n- w1: coder, waits for the user's approval.\n- w3: researcher, not started.");
    await turn(main, says('รอคุณกดเริ่ม w1'));

    // One message: the refusal, and the workers that it holds.
    await refuse(cardOf(taskId, 'w1').id, 'ไม่ต้องแก้');
    // The queue holds w2 at once, so that both go out as one message.
    expect(h.ctx.db.select().from(mailbox).all().flatMap((m) => (m.type === 'held' ? [m.bodyJson] : []))).toEqual([{ worker: 'w2' }]);
    await settle();
    const HELD_W2 = 'w2: The user did not start w1, so w2 does not start. Call spawn_worker for w2 again to start it anyway, without the report of w1, with a new brief if you pass one.';
    const text = `The user refused worker w1 (coder). The user's reason: ไม่ต้องแก้\nDo not ask for this work again unless the user asks for it.\nWorkers on hold:\n- ${HELD_W2}`;
    expect(sends(main).at(-1)).toEqual({ message: text });
    expect(messages(main).at(-1)).toEqual({ origin: 'harness', text, approval: { key: 'w1', agent: 'coder', planned: true, outcome: 'refused', reason: 'ไม่ต้องแก้', held: ['w2'] } });
    // Only w2's brief waits, in the queue.
    expect(undelivered()).toEqual(['brief']);
    // The worker on hold is no work going on: the round has its result.
    await turn(main, says('# w1 ไม่ได้เริ่ม\n- w2: รอ w1'));
    expect(results(main)).toHaveLength(1);
    expect(await list(main)).toBe(`Workers of this task:\n- w2: coder, queued: The user did not start w1, so w2 does not start. Call spawn_worker for w2 again to start it anyway, without the report of w1, with a new brief if you pass one.\n- w1: coder, not started: the user did not start it.\n- w3: researcher, not started.`);

    // A worker spawned after the refusal hears it in the answer, and no notice follows.
    expect((await use(main, 'spawn_worker', { key: 'w3' })).content).toBe(
      'queued: The user did not start w1, so w3 does not start. Call spawn_worker for w3 again to start it anyway, without the report of w1, with a new brief if you pass one.',
    );
    await settle();
    expect(sends(main).filter((s) => s.message.startsWith('Workers on hold:'))).toEqual([]);
    // Started anyway, with the brief of that call.
    expect(await use(main, 'spawn_worker', { key: 'w3', brief: 'Write the docs without the fix.' })).toEqual({ content: 'started' });
    const [w3] = keyed('w3');
    await settle();
    expect(sendsAll(w3!.id)).toEqual([{ message: 'Write the docs without the fix.' }]);
    await reports(w3!.id, 'done', 'Wrote the docs.');

    // The user starts w1 after all: w2 waits for its report as usual.
    await turn(main, says('ขอเริ่ม w1 อีกครั้ง'));
    expect(await use(main, 'spawn_worker', { key: 'w1' })).toEqual({ content: pendingText('w1') });
    expect(await list(main)).toMatch(/\n- w2: coder, queued: it waits for the report of w1\. w1 waits for the user's approval\.\n/);
    await approve(cardOf(taskId, 'w1').id);
    await settle();
    const [w1] = keyed('w1');
    expect(w1!.status).toBe('running');
    const [w2] = keyed('w2');
    expect(sendsAll(w2!.id)).toEqual([]);
    await reports(w1!.id, 'done', 'Fixed it.');
    await settle();
    expect(sendsAll(w2!.id).map((s) => s.message.split('\n')[0])).toEqual(['Write the tests.']);
  });

  it('names the workers that the refusal holds also when main is at work and the message joins its turn', async () => {
    await boot();
    const { taskId, main } = await startTask([{ ...W1, run: 'manual' }, { ...W1, key: 'w2', brief: 'Write the tests.', depends_on: ['w1'] }]);
    await use(main, 'spawn_worker', { key: 'w2' });
    await use(main, 'spawn_worker', { key: 'w1' });
    await play(main, { ...INIT, session_id: `sdk-${main}` }, says('ระหว่างนี้ดูไฟล์ก่อน'));
    await refuse(cardOf(taskId, 'w1').id);
    await settle();
    expect(sends(main).at(-1)!.message).toBe(
      'The user refused worker w1 (coder).\nDo not ask for this work again unless the user asks for it.\nWorkers on hold:\n- w2: The user did not start w1, so w2 does not start. Call spawn_worker for w2 again to start it anyway, without the report of w1, with a new brief if you pass one.',
    );
    await play(main, SUCCESS, IDLE);
    expect(sends(main).filter((s) => s.message.startsWith('Workers on hold:'))).toEqual([]);
  });

  it('opens its card at the question in plan mode, and the call ends there also when the user answers first', async () => {
    await boot();
    const { taskId, main } = await startTask([{ ...W1, run: 'manual' }]);
    const asked = await runner.peer.request('permission.request', { id: main, toolName: 'mcp__harness__spawn_worker', input: { key: 'w1' }, toolUseId: 'toolu_m' } as Parameters<typeof runner.peer.request<'permission.request'>>[1]);
    expect(asked).toEqual({ behavior: 'allow' });
    expect(pending(taskId).map((c) => [c.kind, c.kind === 'plan_delta' && c.request.toolUseId])).toEqual([['plan_delta', 'toolu_m']]);
    expect(cardOf(taskId, 'w1').request).toMatchObject({ planned: true, brief: 'Write the fix.' });
    await approve(cardOf(taskId, 'w1').id);
    await settle();
    expect(await use(main, 'spawn_worker', { key: 'w1' }, 'toolu_m')).toEqual({ content: pendingText('w1') });
    expect([keyed('w1').length, pending(taskId)]).toEqual([1, []]);
  });
});

describe('a stored card', () => {
  it('from before the picker, with the name and the provider of its model, still opens and starts', async () => {
    await boot();
    const { taskId, main } = await startTask();
    const card = newId();
    h.ctx.db.insert(approvals).values({ id: card, sessionId: main, kind: 'plan_delta', requestJson: { ...CARD, modelLabel: 'Sonnet 5.5', provider: 'anthropic' }, createdAt: Date.now() }).run();
    expect(pending(taskId).map((c) => c.request)).toEqual([CARD]);
    expect((await approve(card)).status).toBe(200);
    expect(keyed('w3')).toHaveLength(1);
  });

  it('that cannot be read is skipped, and the task does not wait for it forever', async () => {
    await boot();
    const { taskId, main } = await startTask();
    h.ctx.db.insert(approvals).values({ id: newId(), sessionId: main, kind: 'plan_delta', requestJson: { key: 'w3' }, createdAt: Date.now() }).run();
    expect(pending(taskId)).toEqual([]);
  });
});
