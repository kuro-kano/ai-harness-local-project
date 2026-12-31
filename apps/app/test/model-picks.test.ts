import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanWorker } from '@harness/shared';
import { approvals, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, browser, connectRunner, login, modelRow, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, TestHarness } from './helpers.ts';

/** The model and the effort that the user picks for one task: on New task and on the Plan delta card (DESIGN.md "เลือก model ได้อิสระ", decisions 27, 32 and 33). */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
afterEach(() => h.dispose());

/** Nobody has heard of Saga: it comes with an answer of Claude Code, and has two levels of effort. Tale has none. */
const MODELS = [
  modelRow('opus', 'claude-opus-9'),
  modelRow('sonnet', 'claude-sonnet-9'),
  modelRow('fable', 'claude-fable-9'),
  modelRow('saga', 'claude-saga-1', { efforts: ['low', 'high'] }),
  modelRow('tale', 'claude-tale-1', { efforts: [] }),
];
const agentMd = (name: string, model: string, effort: string | null = 'low') =>
  `---\nname: ${name}\ndescription: Tests\nrole: both\nmodel: ${model} # mine\n${effort ? `effort: ${effort}\n` : ''}budget_usd: 0.5\ntools: [Read]\npermission_mode: default\nsystem_prompt: custom\n---\nTest.\n`;

async function boot({ root, models = () => MODELS, live }: { root?: string; models?: () => typeof MODELS; live?: string[] } = {}) {
  h = await startHarness({ root });
  if (!root) h.ctx.agents.save('reader', agentMd('reader', 'sonnet'));
  cookie = await login(h);
  runner = await connectRunner(h, { models, liveSessionIds: live });
  await h.ctx.catalog.refresh();
}
async function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const res = await h.publicServer.inject({ method, url: `/api${url}`, headers: { ...browser(), cookie }, ...(payload && { payload }) });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };

function newTask(body: object) {
  const workspaceId = newId();
  h.ctx.db.insert(workspaces).values({ id: workspaceId, name: `ws-${workspaceId.slice(-8)}` }).run();
  return call('POST', '/tasks', { request: 'Do it', workspaceId, ...body });
}
const skip = (body: object = {}) => newTask({ skipPlanner: true, agent: 'reader', ...body });
const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const keyed = (key: string) => h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).get();
/** The model and the effort of every process that was started for a session. */
const started = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.start' && c.id === id ? [[c.config.model, c.config.effort]] : []));
const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);

describe('New task without the Planner', () => {
  it('runs the picked model and effort, also one that nobody has heard of; a resume keeps them, and AGENT.md stays as it is', async () => {
    await boot();
    const { status, body } = await skip({ model: 'claude-saga-1', effort: 'high' });
    expect(status).toBe(201);
    const { taskId, sessionId } = body as { taskId: string; sessionId: string };
    expect(row(sessionId)).toMatchObject({ agent: 'reader', model: 'claude-saga-1', effort: 'high' });
    // The plan that the task shows says the same.
    expect(h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!.json.main).toMatchObject({ agent: 'reader', model: 'claude-saga-1', effort: 'high' });
    expect(h.ctx.agents.get('reader')!.content).toBe(agentMd('reader', 'sonnet'));

    await play(sessionId, INIT);
    await call('POST', `/sessions/${sessionId}/interrupt`);
    await play(sessionId, { ...SUCCESS, subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' }, IDLE);
    runner.live.delete(sessionId);
    runner.peer.notify('session.ended', { id: sessionId, subtype: null, reason: 'closed', error: null });
    await settle();
    expect((await call('POST', `/sessions/${sessionId}/resume`)).status).toBe(200);
    await waitUntil(() => started(sessionId).length === 2);
    expect(started(sessionId)).toEqual([['claude-saga-1', 'high'], ['claude-saga-1', 'high']]);

    // The next task has the agent's own again.
    const next = (await skip()).body as { sessionId: string };
    expect(row(next.sessionId)).toMatchObject({ model: 'claude-sonnet-9', effort: 'low' });
  });

  it.each([
    ['an effort that the model does not have becomes the nearest lower one', { model: 'claude-saga-1', effort: 'medium' }, ['claude-saga-1', 'low']],
    ['a model without effort runs with none', { model: 'claude-tale-1', effort: 'high' }, ['claude-tale-1', null]],
    ['a model alone keeps the effort of the agent', { model: 'claude-opus-9' }, ['claude-opus-9', 'low']],
    ['an effort alone keeps the model of the agent', { effort: 'max' }, ['claude-sonnet-9', 'max']],
  ])('%s', async (_, picks, expected) => {
    await boot();
    const { sessionId } = (await skip(picks)).body as { sessionId: string };
    expect([row(sessionId).model, row(sessionId).effort]).toEqual(expected);
  });

  it('takes a Claude model for an agent on Ollama that does not run now, and Ollama for one on Claude', async () => {
    await boot();
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    h.ctx.agents.save('local', agentMd('local', 'ollama:choose-a-model', null));
    const picked = (await skip({ agent: 'local', model: 'claude-opus-9', effort: 'medium' })).body as { sessionId: string };
    expect(row(picked.sessionId)).toMatchObject({ provider: 'anthropic', model: 'claude-opus-9', effort: 'medium' });
    const local = (await skip({ model: 'ollama:qwen3:8b' })).body as { sessionId: string };
    expect(row(local.sessionId)).toMatchObject({ provider: 'ollama', model: 'ollama:qwen3:8b', effort: null });
  });
});

describe('New task with the Planner', () => {
  const planner = async (body: object) => {
    const { taskId } = (await newTask(body)).body as { taskId: string };
    const task = h.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
    return { stored: [task.plannerModel, task.plannerEffort], started: started(`planner-${taskId}`) };
  };

  it("runs the Planner on the picked model for this task alone, with xhigh or high as far as the model has them", async () => {
    await boot();
    // Saga has no xhigh.
    const picked = await planner({ plannerModel: 'claude-saga-1', plannerEffort: 'xhigh' });
    expect(picked).toEqual({ stored: ['claude-saga-1', expect.any(String)], started: [['claude-saga-1', 'high']] });
    expect((await planner({ plannerModel: 'claude-tale-1', plannerEffort: 'high' })).started).toEqual([['claude-tale-1', undefined]]);
    expect(h.ctx.settings.get('planner.model')).toBe('opus');
    expect((await planner({})).started).toEqual([['claude-opus-9', 'xhigh']]);
  });
});

/** Every field in which a request names a model for one task, and whether it is the Planner's. */
const FIELDS: [string, (model: string) => Promise<{ status: number; code?: string }>, boolean][] = [
  ['the Planner of New task', (plannerModel) => newTask({ plannerModel, plannerEffort: 'high' }), true],
  ['the agent of New task', (model) => skip({ model, effort: 'low' }), false],
  ['the answer of the Plan delta card', async (model) => {
    const { sessionId } = (await skip()).body as { sessionId: string };
    const card = openCard(sessionId);
    const answer = await answerCard(card, { model, effort: 'low' });
    // Nothing started, and the card is still there to be answered.
    if (answer.status >= 400) expect([keyed('w3'), h.ctx.approvals.pendingForSession(sessionId).map((c) => c.id)]).toEqual([undefined, [card]]);
    return answer;
  }, false],
];
const openCard = (main: string, request: object = {}) =>
  h.ctx.approvals.create(main, 'plan_delta', { toolUseId: null, key: 'w3', agent: 'reader', model: 'sonnet', effort: 'low', budgetUsd: 0.4, brief: 'Read it.', planned: false, autoAccept: false, waitsFor: [], warnings: [], ...request });
const answerCard = (id: string, pick: object = {}) => call('POST', `/approvals/${id}`, { kind: 'plan_delta', decision: 'approve', model: 'claude-sonnet-9', effort: 'low', autoAccept: false, ...pick });

describe.each(FIELDS)('the server checks the model of %s', (_, send, isPlanner) => {
  it('and refuses Fable while its switch is off, also by its full ID or as an ID that the user added', async () => {
    await boot();
    await call('PUT', '/settings', { 'models.fable_included': true });
    await call('POST', '/models', { id: 'claude-fable-8' });
    await call('PUT', '/settings', { 'models.fable_included': false });
    const before = h.ctx.db.select().from(tasks).all().length;
    for (const model of ['fable', 'claude-fable-9', 'claude-fable-8']) expect(await send(model), model).toMatchObject({ status: 400, code: 'fable_off' });
    expect(runner.calls.filter((c) => c.method === 'session.start' && c.config.model.includes('fable'))).toEqual([]);
    if (isPlanner) expect(h.ctx.db.select().from(tasks).all()).toHaveLength(before);
    await call('PUT', '/settings', { 'models.fable_included': true });
    expect((await send('claude-fable-9')).status).toBeLessThan(300);
  });

  it('and refuses an ID that is unknown, was removed, or that this login does not have', async () => {
    await boot();
    await call('POST', '/models', { id: 'claude-opus-8' });
    expect((await call('DELETE', '/models/claude-opus-8')).status).toBe(200);
    for (const model of ['claude-opus-8', 'claude-opus-99', 'gpt-9', 'haiku', 'ollama:none']) expect(await send(model), model).toMatchObject({ status: 400, code: 'model_unavailable' });
    expect(runner.calls.filter((c) => c.method === 'session.start' && !c.config.model.startsWith('claude-sonnet'))).toEqual([]);
  });
});

describe('the Planner', () => {
  it('runs on Claude alone, with xhigh or high', async () => {
    await boot();
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    expect(await newTask({ plannerModel: 'ollama:qwen3:8b' })).toMatchObject({ status: 400, code: 'model_unavailable' });
    for (const plannerEffort of ['max', 'medium', 'low']) expect((await newTask({ plannerModel: 'claude-opus-9', plannerEffort })).status).toBe(400);
    expect([h.ctx.db.select().from(tasks).all(), runner.calls]).toEqual([[], []]);
  });
});

describe('an ID that only AGENT.md names', () => {
  it('runs for that agent, as a pick too, but for no other while the list does not have it', async () => {
    // Claude Code never says whether the login has it.
    await boot();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5'));
    // Also in the moment before app has looked at it.
    expect(() => h.ctx.catalog.requirePick('claude-opus-5', { own: 'claude-opus-5' })).not.toThrow();
    expect(() => h.ctx.catalog.requirePick('claude-opus-5', { own: 'opus' })).toThrow('not in the list');
    await h.ctx.catalog.checkUsed();
    for (const model of [undefined, 'claude-opus-5']) expect((await skip({ agent: 'old', model })).status).toBe(201);
    // It is in the list while an agent names it.
    expect((await skip({ model: 'claude-opus-5' })).status).toBe(201);
    h.ctx.agents.save('old', agentMd('old', 'opus'));
    expect(await skip({ model: 'claude-opus-5' })).toMatchObject({ status: 400, code: 'model_unavailable' });
  });
});

describe('the Plan delta card', () => {
  const WORKER: PlanWorker = { key: 'w1', agent: 'reader', model: 'sonnet', effort: 'low', budget_usd: 0.5, brief: 'Read.', depends_on: [], run: 'auto' };
  async function start(...workers: Partial<PlanWorker>[]) {
    const { taskId, sessionId } = (await skip()).body as { taskId: string; sessionId: string };
    const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
    h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: workers.map((w) => ({ ...WORKER, ...w })) } }).where(eq(plans.id, plan.id)).run();
    await play(sessionId, INIT);
    return { taskId, main: sessionId };
  }
  const cardOf = (taskId: string) => h.ctx.approvals.pendingForTask(taskId).find((c) => c.kind === 'plan_delta')!;

  it('says what the plan or AGENT.md stores, and starts what the answer says', async () => {
    await boot();
    h.ctx.agents.save('reader', agentMd('reader', 'saga', 'medium'));
    const { taskId, main } = await start({ key: 'w2', run: 'manual', model: 'saga', effort: 'max' });
    await use(main, 'spawn_worker', { key: 'w3', agent: 'reader', brief: 'Read it.' });
    // Saga has no medium and no max: the page shows what each becomes, and the stored value stays.
    expect(cardOf(taskId).request).toMatchObject({ key: 'w3', model: 'saga', effort: 'medium' });
    expect((await answerCard(cardOf(taskId).id, { model: 'claude-opus-9', effort: 'xhigh' })).status).toBe(200);
    expect(keyed('w3')).toMatchObject({ agent: 'reader', model: 'claude-opus-9', effort: 'xhigh' });
    await use(main, 'spawn_worker', { key: 'w2' });
    expect(cardOf(taskId).request).toMatchObject({ key: 'w2', model: 'saga', effort: 'max', planned: true });
    expect((await answerCard(cardOf(taskId).id, { model: 'claude-saga-1', effort: 'high' })).status).toBe(200);
    expect(keyed('w2')).toMatchObject({ model: 'claude-saga-1', effort: 'high' });
    // Neither the agent nor the plan has changed.
    expect(h.ctx.agents.get('reader')!.content).toBe(agentMd('reader', 'saga', 'medium'));
    expect(h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!.editedJson!.workers[0]).toMatchObject({ model: 'saga', effort: 'max' });
  });

  it('keeps the pick of a worker that waits in the queue over a restart of app', async () => {
    await boot();
    const { taskId, main } = await start({ key: 'w1' }, { key: 'w2', depends_on: ['w1'], run: 'manual' });
    await use(main, 'spawn_worker', { key: 'w1' });
    await use(main, 'spawn_worker', { key: 'w2' });
    const card = cardOf(taskId).id;
    expect((await answerCard(card, { model: 'claude-saga-1', effort: 'high' })).status).toBe(200);
    expect(keyed('w2')).toMatchObject({ status: 'queued', model: 'claude-saga-1', effort: 'high' });
    expect(h.ctx.db.select().from(approvals).where(eq(approvals.id, card)).get()!.decisionJson).toMatchObject({ model: 'claude-saga-1', effort: 'high' });

    const w1 = keyed('w1')!.id;
    const { root } = h;
    await h.close();
    await boot({ root, live: [main, w1] });
    expect(keyed('w2')!.status).toBe('queued');
    await play(w1, INIT);
    await use(w1, 'submit_report', { status: 'done', summary: 'Read it.', artifacts: [], open_issues: [] });
    await play(w1, SUCCESS, IDLE);
    await waitUntil(() => keyed('w2')!.status === 'running');
    expect(started(keyed('w2')!.id)).toEqual([['claude-saga-1', 'high']]);
  });

  it('starts nothing when the list has changed since the card was shown, so that another effort would run', async () => {
    let efforts: ('low' | 'high' | 'max')[] = ['low', 'high', 'max'];
    await boot({ models: () => [...MODELS.filter((m) => m.value !== 'saga'), modelRow('saga', 'claude-saga-1', { efforts })] });
    const { taskId, main } = await start();
    await use(main, 'spawn_worker', { key: 'w3', agent: 'reader', brief: 'Read it.' });
    const { id } = cardOf(taskId);
    efforts = ['low', 'high'];
    await h.ctx.catalog.refresh();
    expect(await answerCard(id, { model: 'claude-saga-1', effort: 'max' })).toMatchObject({ status: 409, code: 'model_changed' });
    expect(await answerCard(id, { model: 'claude-saga-1', effort: null })).toMatchObject({ status: 409, code: 'model_changed' });
    expect([keyed('w3'), cardOf(taskId).id]).toEqual([undefined, id]);
    expect((await answerCard(id, { model: 'claude-saga-1', effort: 'high' })).status).toBe(200);
    expect(keyed('w3')).toMatchObject({ model: 'claude-saga-1', effort: 'high' });
  });

  it('on an Ollama model starts without effort and with auto-accept off, whatever the answer says', async () => {
    await boot();
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    const { taskId, main } = await start();
    await use(main, 'spawn_worker', { key: 'w3', agent: 'reader', brief: 'Read it.' });
    const { id } = cardOf(taskId);
    expect((await answerCard(id, { model: 'ollama:qwen3:8b', effort: 'low' })).code).toBe('model_changed');
    expect((await answerCard(id, { model: 'ollama:qwen3:8b', effort: null, autoAccept: true })).status).toBe(200);
    expect(keyed('w3')).toMatchObject({ provider: 'ollama', model: 'ollama:qwen3:8b', effort: null, autoAccept: false });
  });
});
