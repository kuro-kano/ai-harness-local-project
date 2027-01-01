import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Plan, PlanWorker, TaskDetail } from '@harness/shared';
import { events, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, browser, connectRunner, login, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, TestHarness } from './helpers.ts';

/** The switch "plan ของฉันรวม Fable" (DESIGN.md "เลือก model ได้อิสระ", decisions 7, 13 and 25): what it stops, and what it lets finish. */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
afterEach(() => h.dispose());

const agentMd = (name: string, model: string, role = 'both') =>
  `---\nname: ${name}\ndescription: Tests\nrole: ${role}\nmodel: ${model}\neffort: low\nmax_turns: 10\ntools: [Read]\npermission_mode: default\nsystem_prompt: custom\n---\nTest.\n`;

async function boot(options: Parameters<typeof startHarness>[0] = {}) {
  h = await startHarness(options);
  h.ctx.agents.save('teller', agentMd('teller', 'fable'));
  h.ctx.agents.save('reader', agentMd('reader', 'sonnet'));
  cookie = await login(h);
  runner = await connectRunner(h);
  await h.ctx.catalog.refresh();
  await fable(true);
}
const fable = async (on: boolean) => {
  expect((await call('PUT', '/settings', { 'models.fable_included': on })).status).toBe(200);
  await settle();
};
async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) {
  const res = await h.publicServer.inject({ method, url: `/api${url}`, headers: { ...browser(), cookie }, ...(payload && { payload }) });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
const ABORTED = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['x'] };
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
const begin = (id: string) => play(id, { ...INIT, session_id: `sdk-${id}` });
const end = (id: string) => play(id, SUCCESS, IDLE);
const workspace = () => {
  const id = newId();
  h.ctx.db.insert(workspaces).values({ id, name: `ws-${id.slice(-8)}` }).run();
  return id;
};
const newTask = (body: object) => call('POST', '/tasks', { request: 'Do it', workspaceId: workspace(), ...body });
async function start(agent = 'teller') {
  const res = await newTask({ skipPlanner: true, agent });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const { taskId, sessionId } = res.body as { taskId: string; sessionId: string };
  await begin(sessionId);
  return { taskId, id: sessionId };
}
const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const keyed = (key: string) => h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).get();
const sends = (id: string) => runner.calls.filter((c) => c.method === 'session.send' && c.id === id).length;
const errors = (id: string) => h.ctx.db.select().from(events).where(eq(events.sessionId, id)).all().filter((e) => e.type === 'harness.error').map((e) => (e.payloadJson as { code: string }).code);
const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
const WORKER: PlanWorker = { key: 'w1', agent: 'reader', model: 'fable', effort: 'low', budget_usd: 0.5, brief: 'Read.', depends_on: [], run: 'auto' };
function withWorkers(taskId: string, ...workers: Partial<PlanWorker>[]) {
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: workers.map((w) => ({ ...WORKER, ...w })) } }).where(eq(plans.id, plan.id)).run();
}
const detail = async (taskId: string) => (await call('GET', `/tasks/${taskId}`)).body as TaskDetail;
const nodeOf = async (taskId: string, key: string) => (await detail(taskId)).nodes.find((n) => n.key === key)?.state;

describe('with the switch on', () => {
  it('Fable is a model like the others, and any version of it can be added', async () => {
    await boot();
    const { id } = await start();
    expect(row(id).model).toBe('claude-fable-5-2');
    expect((await call('POST', '/models', { id: 'claude-fable-5-1' })).status).toBe(200);
    expect(h.ctx.catalog.ids()).toEqual(expect.arrayContaining(['fable', 'claude-fable-5-1']));
    await fable(false);
    expect(h.ctx.catalog.ids().filter((one) => one.includes('fable'))).toEqual([]);
    const { models } = (await call('GET', '/models')).body as { models: { id: string; unavailable: string | null }[] };
    expect(models.filter((m) => m.id.includes('fable')).map((m) => m.unavailable)).toEqual(['fable_off', 'fable_off']);
  });

  it('may be the Planner in the same change that turns it on, and not in one that turns it off', async () => {
    await boot();
    await fable(false);
    expect((await call('PUT', '/settings', { 'planner.model': 'fable' })).status).toBe(400);
    expect((await call('PUT', '/settings', { 'planner.model': 'fable', 'models.fable_included': true })).status).toBe(200);
    await call('PUT', '/settings', { 'planner.model': 'opus' });
    expect((await call('PUT', '/settings', { 'planner.model': 'fable', 'models.fable_included': false })).status).toBe(400);
  });
});

describe('turned off while a session runs on Fable', () => {
  it('lets its turn finish, and refuses the next message and Resume with the reason', async () => {
    await boot();
    const { id } = await start();
    await fable(false);
    expect(row(id).status).toBe('running');
    // It would join the turn.
    expect(await call('POST', `/sessions/${id}/messages`, { text: 'More' })).toMatchObject({ status: 409, code: 'fable_off' });
    await end(id);
    expect(row(id).status).toBe('idle');
    expect((await call('POST', `/sessions/${id}/messages`, { text: 'More' })).code).toBe('fable_off');
    await fable(true);
    expect((await call('POST', `/sessions/${id}/messages`, { text: 'More' })).status).toBeLessThan(300);
    await begin(id);
    await call('POST', `/sessions/${id}/interrupt`);
    await play(id, ABORTED, IDLE);
    await fable(false);
    const before = sends(id);
    expect((await call('POST', `/sessions/${id}/resume`)).code).toBe('fable_off');
    expect([row(id).status, sends(id)]).toEqual(['interrupted', before]);
  });

  it("does not wake main for a report: main shows why, and gets the report when it goes on", async () => {
    await boot();
    const { taskId, id } = await start();
    withWorkers(taskId, { model: 'sonnet' });
    await use(id, 'spawn_worker', { key: 'w1' });
    await waitUntil(() => keyed('w1')?.status === 'running');
    const w1 = keyed('w1')!.id;
    await begin(w1);
    await fable(false);
    // While main is still in its turn the report waits, and the turn is not disturbed.
    await use(w1, 'submit_report', { status: 'done', summary: 'Read it.', artifacts: [], open_issues: [] });
    await settle();
    expect([row(id).status, sends(id)]).toEqual(['running', 1]);
    await end(w1);
    await end(id);
    await waitUntil(() => row(id).status === 'error');
    expect([errors(id), sends(id)]).toEqual([['fable_off'], 1]);
    await fable(true);
    await call('POST', `/sessions/${id}/resume`);
    await settle();
    expect(runner.calls.some((c) => c.method === 'session.send' && c.id === id && c.message.includes('Read it.'))).toBe(true);
  });

  it('keeps a worker that waits in the queue, says why, and starts it when the switch is on again', async () => {
    await boot();
    const { taskId, id } = await start('reader');
    withWorkers(taskId, { key: 'w1', model: 'sonnet' }, { key: 'w2', depends_on: ['w1'] });
    await use(id, 'spawn_worker', { key: 'w1' });
    expect((await use(id, 'spawn_worker', { key: 'w2' })).content).toMatch(/^queued/);
    await waitUntil(() => keyed('w1')?.status === 'running');
    const w1 = keyed('w1')!.id;
    await begin(w1);
    await fable(false);
    await use(w1, 'submit_report', { status: 'done', summary: 'Read it.', artifacts: [], open_issues: [] });
    await end(w1);
    expect(keyed('w2')!.status).toBe('queued');
    expect(await nodeOf(taskId, 'w2')).toEqual({ kind: 'queued', hold: 'fable_off' });
    expect((await use(id, 'list_workers')).content).toContain('turned Fable off');
    await fable(true);
    await waitUntil(() => keyed('w2')!.status === 'running');
  });

  it('refuses spawn_worker for a worker of the plan, also for one that the user would start', async () => {
    await boot();
    const { taskId, id } = await start('reader');
    withWorkers(taskId, { key: 'w1' }, { key: 'w2', run: 'manual' });
    await fable(false);
    for (const key of ['w1', 'w2']) expect(await use(id, 'spawn_worker', { key })).toMatchObject({ isError: true, content: expect.stringContaining('paid credits') });
    expect((await use(id, 'spawn_worker', { key: 'w3', brief: 'Tell.', agent: 'teller' })).isError).toBe(true);
    expect(h.ctx.approvals.pendingForTask(taskId)).toEqual([]);
    expect(keyed('w1')).toBeUndefined();
  });
});

describe('the Planner on Fable', () => {
  const PLAN: Plan = { title: 'Do it', summary_th: 'ทำ', mode: 'single', main: { agent: 'teller', model: 'fable', effort: 'low', budget_usd: 1, prompt: 'Do it.' }, workers: [], questions: [], assumptions: [] };
  const answer = (plan: object) => ({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: '', structured_output: plan });
  const draft = async (plan: object) => {
    await call('PUT', '/settings', { 'planner.model': 'fable' });
    const { taskId } = (await newTask({})).body as { taskId: string };
    const planner = `planner-${taskId}`;
    return { taskId, answers: () => play(planner, { ...INIT, tools: ['StructuredOutput'] }, answer(plan)) };
  };
  const task = (id: string) => h.ctx.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it('finishes its draft, and then neither a new task, a revision nor Confirm starts it', async () => {
    await boot();
    const { taskId, answers } = await draft(PLAN);
    await fable(false);
    await answers();
    await waitUntil(() => task(taskId).plannerStatus === 'ready' || task(taskId).plannerStatus === 'failed');
    // The plan names a model that is off now, which the draft hears once: that would be a new message.
    expect([task(taskId).plannerStatus, task(taskId).plannerErrorJson?.code]).toEqual(['failed', 'fable_off']);
    expect((await call('POST', `/tasks/${taskId}/planner/retry`)).code).toBe('fable_off');
    expect((await call('POST', `/tasks/${taskId}/planner/revise`, { feedback: 'Smaller' })).code).toBe('fable_off');
    expect((await newTask({})).code).toBe('fable_off');
  });

  it('a plan that waits shows the error on the row, and passes with another model, also for an agent that is on Fable itself', async () => {
    await boot();
    const { taskId, answers } = await draft(PLAN);
    await answers();
    await waitUntil(() => task(taskId).plannerStatus === 'ready');
    await fable(false);
    const [plan] = (await detail(taskId)).plans;
    expect(plan!.warnings).toEqual(['main: model "fable" is off, because it can use paid credits']);
    expect(await call('POST', `/plans/${plan!.id}/approve`)).toMatchObject({ status: 400, code: 'plan_invalid' });
    expect((await call('POST', `/plans/${plan!.id}/revise`, { feedback: 'Smaller' })).code).toBe('fable_off');
    await call('PUT', `/plans/${plan!.id}/edits`, { edited: { ...PLAN, main: { ...PLAN.main, model: 'sonnet' } } });
    expect((await call('POST', `/plans/${plan!.id}/approve`)).status).toBe(200);
    expect(keyed('main')!.model).toBe('claude-sonnet-5-5');
  });
});

describe("Fable's share of the plan", () => {
  const inSeconds = (s: number) => Math.round(Date.now() / 1000) + s;
  const used = (resetsAt: number) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt } } } });

  it('used up stops the turn before the next message, and nothing goes out on Fable until the reset', async () => {
    await boot();
    const { id } = await start();
    const other = await start('reader');
    const resetsAt = inSeconds(3_600);
    await play(id, used(resetsAt));
    expect(runner.calls.filter((c) => c.method === 'session.interrupt').map((c) => c.id)).toEqual([id]);
    await play(id, ABORTED, IDLE);
    expect(row(id).status).toBe('limited');
    expect((await call('POST', `/sessions/${id}/messages`, { text: 'More' })).code).toBe('fable_used_up');
    expect((await call('POST', `/sessions/${id}/resume`)).code).toBe('fable_used_up');
    expect((await newTask({ skipPlanner: true, agent: 'teller' })).code).toBe('fable_used_up');
    expect(row(id).status).toBe('limited');
    // The others go on.
    await play(other.id, used(resetsAt), SUCCESS, IDLE);
    expect(row(other.id).status).toBe('idle');
    expect((await call('POST', `/sessions/${other.id}/messages`, { text: 'More' })).status).toBeLessThan(300);
  });

  it('goes on by itself after the reset, in a new process, and is not stopped by the old limit', async () => {
    await boot({ limitResumeDelayMs: 20 });
    const { id } = await start();
    await play(id, used(inSeconds(1)));
    await play(id, ABORTED, IDLE);
    await waitUntil(() => sends(id) === 2, 4_000);
    expect(runner.calls.filter((c) => c.method === 'session.start' && c.id === id)).toHaveLength(2);
    await begin(id);
    await play(id, { type: 'assistant', message: { id: 'm9', model: 'claude-fable-5-2', content: [], usage: {} } }, SUCCESS, IDLE);
    expect(row(id).status).toBe('idle');
  });
});
