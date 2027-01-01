import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { planJsonSchema } from '@harness/shared';
import type { Plan, PlanWorker, TaskDetail, WsEvent } from '@harness/shared';
import { events, planLimits, plannerTurns, plans, sessions, tasks, usage, workspaces } from '../src/db/schema.ts';
import { newId, sha256Hex } from '../src/ids.ts';
import { RETRY_MESSAGE_START } from '../src/planner/input.ts';
import { ANTHROPIC_API_URL_FOR_TEST, ANTHROPIC_MODELS_URL_FOR_TEST, IDLE, browser, connectRunner, fakeFetch, login, recordBroadcasts, startHarness, tell, tempDir, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/** The Planner through the public API and PlannerService, with a fake runner that plays the SDK's messages. */

const WITH_KEY = { config: { anthropicApiKey: 'sk-ant-test' } };
const MESSAGES_URL = `${ANTHROPIC_API_URL_FOR_TEST}/v1/messages`;
const COUNT_TOKENS_URL = `${MESSAGES_URL}/count_tokens`;
const apiFetch = () =>
  fakeFetch(
    { version: null, models: [], calls: [] },
    {
      [ANTHROPIC_MODELS_URL_FOR_TEST]: () => Response.json({ data: [] }),
      [COUNT_TOKENS_URL]: () => Response.json({ input_tokens: 1 }),
      [MESSAGES_URL]: () => Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 1_000, output_tokens: 100 } }),
    },
  );

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
let sent: WsEvent[];
const lines: { msg: string; sessionId?: string | null; taskId?: string; caller?: string; reason?: string; tools?: string[] }[] = [];
/** At each session.start: the hash app has stored for the Planner, and the hash of the token the process gets. */
let atStart: { stored: string | null; given: string | null }[];

const onSession: FakeRunnerOptions['onSession'] = (method, id) => {
  if (method !== 'session.start' || !id.startsWith('planner-')) return;
  const token = starts().at(-1)!.env.ANTHROPIC_AUTH_TOKEN;
  atStart.push({ stored: task(id.slice('planner-'.length)).plannerTokenHash, given: token ? sha256Hex(token) : null });
};

async function boot(options: Parameters<typeof startHarness>[0] = {}, runnerOptions: FakeRunnerOptions = {}) {
  lines.length = 0;
  atStart = [];
  h = await startHarness({ log: pino({ level: 'warn' }, { write: (line: string) => void lines.push(JSON.parse(line)) }), ...options });
  cookie = await login(h);
  sent = recordBroadcasts(h);
  runner = await connectRunner(h, { onSession, ...runnerOptions });
}
async function bootApiKey(runnerOptions: FakeRunnerOptions = {}) {
  await boot({ ...WITH_KEY, fetch: apiFetch() }, runnerOptions);
  await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
}
async function restart(options: FakeRunnerOptions = {}) {
  runner.socket.terminate();
  await waitUntil(() => h.ctx.runner.hello === null);
  runner = await connectRunner(h, { onSession, ...options });
}

async function post(url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method: 'POST', url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
/** PUT /plans/:id/edits, as the card saves its edits. */
async function saveEdits(planId: string, edited: Plan | null, autoAccept?: string[]) {
  const res = await h.publicServer.inject({ method: 'PUT', url: `/api/plans/${planId}/edits`, headers: { ...browser(), cookie }, payload: { edited, autoAccept } });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
async function detail(taskId: string): Promise<TaskDetail> {
  const res = await h.publicServer.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { ...browser(), cookie } });
  expect(res.statusCode).toBe(200);
  return res.json() as TaskDetail;
}

const REQUEST = 'Fix the login bug\nIt fails after a password reset.';
function addWorkspace(name = `ws-${newId().slice(-8)}`): string {
  const id = newId();
  h.ctx.db.insert(workspaces).values({ id, name }).run();
  return id;
}
/** A task with the Planner; its first draft has been sent. */
async function createTask(overrides: object = {}): Promise<string> {
  const res = await post('/tasks', { request: REQUEST, workspaceId: addWorkspace(), ...overrides });
  expect(res.status).toBe(201);
  expect(res.body.sessionId).toBeNull();
  return res.body.taskId as string;
}

const pid = (taskId: string) => `planner-${taskId}`;
const task = (id: string) => h.ctx.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
const turns = (taskId: string) => h.ctx.db.select().from(plannerTurns).where(eq(plannerTurns.taskId, taskId)).orderBy(asc(plannerTurns.createdAt), asc(plannerTurns.id)).all();
const versions = (taskId: string) => h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).orderBy(asc(plans.version)).all();
const calls = (method: string) => runner.calls.filter((c) => c.method === method);
const starts = () => runner.calls.flatMap((c) => (c.method === 'session.start' ? [c.config] : []));
const messages = () => runner.calls.flatMap((c) => (c.method === 'session.send' ? [c.message] : []));
const tokenOf = (n: number) => starts()[n]!.env.ANTHROPIC_AUTH_TOKEN!;

const PLAN: Plan = {
  title: 'Fix the login bug',
  summary_th: 'แก้บั๊ก login',
  mode: 'single',
  main: { agent: 'coder', model: 'claude-sonnet-5-5', effort: 'high', budget_usd: 2, prompt: 'Fix the login bug after a password reset.' },
  workers: [],
  questions: [],
  assumptions: [],
};
/** Coder, then the reviewer that gets its report. Main is an orchestrator, which cannot write, so nothing waits for its turn to end. */
const worker = (key: string, patch: Partial<PlanWorker> = {}): PlanWorker => ({ key, agent: 'coder', model: 'claude-sonnet-5-5', effort: 'high', budget_usd: 0.5, brief: 'Fix it.', depends_on: [], run: 'auto', ...patch });
const TEAM: Plan = { ...PLAN, mode: 'orchestrated', main: { ...PLAN.main, agent: 'orchestrator' }, workers: [worker('w1'), worker('w2', { agent: 'reviewer', brief: 'Review the fix.', depends_on: ['w1'] })] };
const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-p1', tools: ['StructuredOutput'] };
const answer = (plan: unknown) => ({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: '', structured_output: plan });
const NO_PLAN = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'Here is my plan: …' };
const MAX_TURNS = { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', errors: ['max turns'] };
const ABORTED = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', errors: ['aborted'] };
const NO_CONVERSATION = {
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  num_turns: 0,
  errors: ['No conversation found with session ID: sdk-p1'],
};
const USAGE = { input_tokens: 1_000, output_tokens: 1_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 2_000 };
const apiMessage = (id: string) => ({ type: 'assistant', message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: '…' }], usage: USAGE } });

/** Plays SDK messages and waits until app has handled them. */
async function play(taskId: string, ...list: object[]) {
  for (const message of list) runner.peer.notify('session.event', { id: pid(taskId), message });
  await flush();
}
async function flush() {
  await h.ctx.runner.request('auth.status', {});
  await new Promise((r) => setImmediate(r));
}
/** Until the draft has an outcome. */
const settled = (taskId: string) => waitUntil(() => task(taskId).plannerStatus !== 'drafting');
async function end(taskId: string, reason: 'idle_timeout' | 'closed' | 'error' | 'exited', error: string | null = null) {
  runner.live.delete(pid(taskId));
  runner.peer.notify('session.ended', { id: pid(taskId), subtype: null, reason, error });
  await flush();
}
/** A call on the token, as Claude Code makes it. */
async function gateway(token: string, url = '/v1/messages/count_tokens') {
  const res = await h.internalServer.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload: { model: 'claude-opus-5-5', max_tokens: 10, messages: [] } });
  const body = res.json() as { error?: { type: string; message: string } };
  return { status: res.statusCode, retry: res.headers['x-should-retry'], type: body.error?.type, message: body.error?.message };
}
/** Every start stored the hash of its own token before session.start, and no two tokens are the same. */
function expectFreshTokens(count: number) {
  expect(atStart).toHaveLength(count);
  for (const { stored, given } of atStart) {
    expect(given).not.toBeNull();
    expect(stored).toBe(given);
  }
  expect(new Set(atStart.map((s) => s.given)).size).toBe(count);
}

afterEach(() => h.dispose());

describe('a new task with the Planner', () => {
  it('stores the task as planning with its first turn, and starts a Planner that has no row in sessions', async () => {
    await boot();
    const taskId = await createTask({ plannerEffort: 'high', budgetUsd: 3 });
    expect(task(taskId)).toMatchObject({
      status: 'planning',
      title: 'Fix the login bug',
      plannerModel: 'claude-opus-5-5',
      plannerEffort: 'high',
      plannerStatus: 'drafting',
      plannerTokenHash: null,
      budgetCapUsd: 3,
    });
    const [first] = turns(taskId);
    expect(turns(taskId)).toHaveLength(1);
    expect(first).toMatchObject({ role: 'user', planId: null });
    expect(messages()).toEqual([first!.content]);
    expect(first!.content).toContain(`<task_request>\n${REQUEST}\n</task_request>`);
    expect(first!.content).toContain('a.txt');
    expect(first!.content).not.toContain(taskId);

    const name = h.ctx.db.select().from(workspaces).all()[0]!.name;
    expect(starts()).toHaveLength(1);
    expect(starts()[0]).toMatchObject({
      sessionId: pid(taskId),
      auth: 'plan',
      model: 'claude-opus-5-5',
      effort: 'high',
      tools: [],
      allowedTools: [],
      permissionMode: 'dontAsk',
      maxTurns: 3,
      cwd: `/workspaces/${name}`,
      mcpServers: {},
      outputFormat: { type: 'json_schema', schema: planJsonSchema(5) },
    });
    expect(starts()[0]!.systemPrompt).toEqual(h.ctx.plannerPrompt);
    expect(starts()[0]!.resume).toBeUndefined();
    expect(starts()[0]!.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(h.ctx.db.select().from(sessions).all()).toEqual([]);
    expect(sent).toContainEqual({ type: 'task.updated', taskId });

    const { planner, plans: versions } = await detail(taskId);
    expect(planner).toMatchObject({ state: 'drafting', model: 'claude-opus-5-5', effort: 'high', lastDraft: null, costUsd: 0 });
    expect(planner.startedAt).toBe(first!.createdAt);
    expect(versions).toEqual([]);
  });

  it('writes nothing when the runner is away, the workspace is unknown, or api_key mode has no key', async () => {
    await boot();
    expect(await post('/tasks', { request: 'x', workspaceId: 'nope' })).toMatchObject({ status: 404, code: 'workspace_not_found' });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect(await post('/tasks', { request: 'x', workspaceId: addWorkspace() })).toMatchObject({ status: 400, code: 'api_key_missing' });
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect(await post('/tasks', { request: 'x', workspaceId: addWorkspace() })).toMatchObject({ status: 503, code: 'runner_offline' });
    expect(h.ctx.db.select().from(tasks).all()).toEqual([]);
  });

  it('fails the draft when the Planner cannot start, and keeps the task to retry', async () => {
    await boot({}, { onSession: (method) => { if (method === 'session.start') throw new Error('no room'); } });
    const taskId = await createTask();
    expect(task(taskId)).toMatchObject({ status: 'planning', plannerStatus: 'failed', plannerErrorJson: { code: 'start_failed' }, plannerTokenHash: null });
    expect((await detail(taskId)).planner).toMatchObject({ state: 'failed', lastDraft: { outcome: 'failed', error: { code: 'start_failed', reason: null }, finishedAt: expect.any(Number) } });
  });
});

describe('a draft', () => {
  it('stores a plan that passes as v1 proposed; the task takes its title; usage on the plan has no session', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, apiMessage('m1'), answer({ ...PLAN, title: 'ก'.repeat(70) }));
    await settled(taskId);

    const [v1] = versions(taskId);
    expect(versions(taskId)).toHaveLength(1);
    // Cut to 60 before it is checked.
    expect(v1).toMatchObject({ version: 1, status: 'proposed', json: { ...PLAN, title: 'ก'.repeat(60) } });
    expect(task(taskId)).toMatchObject({ title: 'ก'.repeat(60), plannerStatus: 'ready', plannerErrorJson: null, plannerSdkSessionId: 'sdk-p1' });
    expect(turns(taskId).map((t) => [t.role, t.planId])).toEqual([
      ['user', null],
      ['assistant', v1!.id],
    ]);
    expect(h.ctx.db.select().from(usage).all()).toMatchObject([{ taskId, sessionId: null, kind: 'planner', source: 'sdk', model: 'claude-opus-5-5', input: 1_000, cacheRead: 2_000 }]);
    expect(sent).toContainEqual({ type: 'plan.updated', taskId, planId: v1!.id });

    const { planner, plans: dtos } = await detail(taskId);
    expect(planner).toMatchObject({ state: 'waiting' });
    expect(planner.costUsd).toBeGreaterThan(0);
    expect(dtos).toMatchObject([{ id: v1!.id, warnings: [], message: REQUEST, cacheHitRate: 0.5 }]);
    expect(dtos[0]!.costUsd).toBe(planner.costUsd);
    expect(dtos[0]!.durationMs).toBe(turns(taskId)[1]!.createdAt - turns(taskId)[0]!.createdAt);
  });

  it("counts only the Planner's rows for a version and for the Planner, not other rows without a session", async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, apiMessage('m1'), answer(PLAN));
    await settled(taskId);
    const planner = (await detail(taskId)).plans[0]!;
    // A local job (P4) that names the task, metered within the draft.
    const at = turns(taskId)[1]!.createdAt;
    h.ctx.db.insert(usage).values({ taskId, sessionId: null, kind: 'local_job', source: 'gateway', provider: 'ollama', model: 'ollama:x', input: 50_000, costUsd: 1, createdAt: at }).run();
    const view = await detail(taskId);
    expect(view.plans[0]).toMatchObject({ costUsd: planner.costUsd, cacheHitRate: planner.cacheHitRate });
    expect(view.planner.costUsd).toBe(planner.costUsd);
    expect(view.costUsd).toBeCloseTo(planner.costUsd! + 1, 10);
  });

  it('sends a plan that does not pass back once, then stores the next one with its warnings', async () => {
    await boot();
    const taskId = await createTask();
    const startedAt = (await detail(taskId)).planner.startedAt;
    const bad = { ...PLAN, main: { ...PLAN.main, agent: 'nobody' } };
    await play(taskId, INIT, answer(bad));
    await waitUntil(() => messages().length === 2);
    expect(messages()[1]).toMatch(new RegExp(`^${RETRY_MESSAGE_START}`));
    expect(messages()[1]).toContain('nobody');
    expect(task(taskId).plannerStatus).toBe('drafting');
    // The harness's message is part of the same draft.
    expect((await detail(taskId)).planner.startedAt).toBe(startedAt);
    expect(starts()).toHaveLength(1);

    await play(taskId, INIT, answer(bad));
    await settled(taskId);
    expect(versions(taskId)).toMatchObject([{ version: 1, status: 'proposed', json: bad }]);
    expect((await detail(taskId)).plans[0]!.warnings).not.toEqual([]);
    expect(turns(taskId).map((t) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages()).toHaveLength(2);
  });

  it('sends an answer without a plan back once; a second ends the draft with no_plan', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, NO_PLAN);
    await waitUntil(() => messages().length === 2);
    expect(messages()[1]).toContain('StructuredOutput');
    // Out of turns without calling the tool is an answer without a plan too.
    await play(taskId, INIT, MAX_TURNS);
    await settled(taskId);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'no_plan', reason: 'max_turns' } });
    expect(versions(taskId)).toEqual([]);
  });

  it('a second answer that does not parse either ends the draft with no_plan, reason invalid_twice', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, answer({ ...PLAN, mode: 'parallel' }));
    await waitUntil(() => messages().length === 2);
    await play(taskId, INIT, answer({ ...PLAN, workers: 'none' }));
    await settled(taskId);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'no_plan', reason: 'invalid_twice', resetsAt: null } });
    expect((await detail(taskId)).planner).toMatchObject({ state: 'failed', lastDraft: { outcome: 'failed', error: { code: 'no_plan', reason: 'invalid_twice' } } });
    expect(versions(taskId)).toEqual([]);
  });

  it('takes the limit on workers from Settings: in the first message, in the schema and in the checks', async () => {
    await boot();
    await h.ctx.settings.update({ 'workers.max_per_plan': 1 });
    const taskId = await createTask();
    expect(messages()[0]).toContain('- Workers per plan: at most 1.');
    expect(starts()[0]!.outputFormat).toEqual({ type: 'json_schema', schema: planJsonSchema(1) });
    await play(taskId, INIT, answer(TEAM));
    await waitUntil(() => messages().length === 2);
    expect(messages()[1]).toContain('- 2 workers exceed the maximum of 1');
    const fewer: Plan = { ...TEAM, workers: [worker('w1')] };
    await play(taskId, INIT, answer(fewer));
    await settled(taskId);
    expect(versions(taskId)).toMatchObject([{ version: 1, status: 'proposed', json: fewer }]);
  });

  it.each([
    ['a worker', { ...TEAM, workers: [{ ...worker('w1'), auto_accept: true }] }],
    ['a worker, in another spelling', { ...TEAM, workers: [{ ...worker('w1'), autoAccept: true }] }],
    ['main', { ...TEAM, main: { ...TEAM.main, auto_accept: true } }],
    ['the plan', { ...TEAM, auto_accept: ['main', 'w1'] }],
  ])('refuses an answer that turns on auto-accept for %s, and stores nothing of it', async (_where, plan) => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, answer(plan));
    await waitUntil(() => messages().length === 2);
    expect(messages()[1]).toMatch(/auto_?accept/iu);
    await play(taskId, INIT, answer(plan));
    await settled(taskId);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'no_plan', reason: 'invalid_twice' } });
    expect(versions(taskId)).toEqual([]);
  });

  it('sends a plan that does not parse back once', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, answer({ ...PLAN, mode: 'parallel' }));
    await waitUntil(() => messages().length === 2);
    expect(messages()[1]).toContain('mode');
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    expect(versions(taskId)).toMatchObject([{ version: 1, status: 'proposed' }]);
  });

  it('logs tools other than StructuredOutput and makes health amber', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, { ...INIT, tools: ['StructuredOutput', 'Bash'] });
    expect((await h.ctx.health.check()).claude).toMatchObject({ state: 'warn', code: 'unexpected_tools', detail: 'Planner: Bash' });
    expect(lines.filter((l) => l.msg === 'Planner has tools other than StructuredOutput')).toMatchObject([{ taskId, tools: ['Bash'] }]);
    await play(taskId, INIT);
    expect((await h.ctx.health.check()).claude.state).toBe('ok');
  });

  it('fails with the error of a crash, and with limited and the reset time on the plan', async () => {
    await boot();
    const crashed = await createTask();
    await play(crashed, INIT);
    await end(crashed, 'error', 'Claude Code exited with code 1');
    expect(task(crashed)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'session_crashed', message: 'Claude Code exited with code 1' } });

    const limited = await createTask();
    const resetsAt = Math.round(Date.now() / 1000) + 3_600;
    await play(
      limited,
      INIT,
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } },
      { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, terminal_reason: 'api_error', result: "API Error: 429 You've hit your limit" },
    );
    expect(task(limited)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'limited', resetsAt: resetsAt * 1000 } });
    expect(h.ctx.db.select().from(planLimits).all()).toMatchObject([{ window: 'five_hour', status: 'rejected' }]);
  });
});

describe('revise, stop and retry', () => {
  async function ready(): Promise<{ taskId: string; v1: string }> {
    const taskId = await createTask();
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    return { taskId, v1: versions(taskId)[0]!.id };
  }

  it('revises in the same process: one message with feedback, answers and edits; v2 supersedes v1', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    const edited = { ...PLAN, main: { ...PLAN.main, model: 'claude-haiku-5-5' } };
    await h.ctx.planner.saveEdits(v1, { edited, autoAccept: [] });
    await h.ctx.planner.revise(v1, { feedback: 'Use pnpm, not npm.' });
    expect(starts()).toHaveLength(1);
    expect(messages()).toHaveLength(2);
    expect(messages()[1]).toContain('Use pnpm, not npm.');
    expect(messages()[1]).toContain('main.model');
    expect(task(taskId).plannerStatus).toBe('drafting');

    await expect(h.ctx.planner.revise(v1, { feedback: 'Again' })).rejects.toMatchObject({ statusCode: 409, code: 'planner_busy' });
    await play(taskId, INIT, answer({ ...PLAN, title: 'Fix login with pnpm' }));
    await settled(taskId);
    expect(versions(taskId).map((v) => [v.version, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'proposed'],
    ]);
    expect(task(taskId).title).toBe('Fix login with pnpm');
    const { plans: dtos } = await detail(taskId);
    expect(dtos.map((p) => p.message)).toEqual([messages()[1], REQUEST]);
    // v1 keeps the edits that went with its revise; v2 starts without any.
    expect(dtos.map((p) => p.edited)).toEqual([null, edited]);
    await expect(h.ctx.planner.revise(v1, { feedback: 'Old' })).rejects.toMatchObject({ statusCode: 409, code: 'plan_superseded' });
  });

  it('an idle timeout as a message goes out never stops the draft: the message goes to a new process', async () => {
    let idleOnNextSend = false;
    await boot(
      {},
      {
        // The runner's idle timer fires just before the message arrives: it reports the end, then refuses the message.
        onSession: (method, id) => {
          if (method !== 'session.send' || !idleOnNextSend) return;
          idleOnNextSend = false;
          runner.live.delete(id);
          runner.peer.notify('session.ended', { id, subtype: 'success', reason: 'idle_timeout', error: null });
        },
      },
    );
    const { taskId, v1 } = await ready();
    idleOnNextSend = true;
    await h.ctx.planner.revise(v1, { feedback: 'Shorter.' });
    expect(starts()).toHaveLength(2);
    expect(starts()[1]).toMatchObject({ resume: 'sdk-p1' });
    expect(messages().slice(1)).toEqual([turns(taskId).at(-1)!.content, turns(taskId).at(-1)!.content]);
    expect(task(taskId).plannerStatus).toBe('drafting');
    await play(taskId, INIT, answer({ ...PLAN, title: 'Shorter' }));
    await settled(taskId);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'ready', title: 'Shorter' });
    expect(versions(taskId)).toHaveLength(2);
  });

  it('Stop task interrupts the draft; its late result is dropped, its usage kept; Retry sends the same message again', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    const stored = turns(taskId).at(-1)!.createdAt;
    expect((await detail(taskId)).planner).toMatchObject({ state: 'waiting', lastDraft: { outcome: 'plan', error: null, finishedAt: stored } });
    await h.ctx.planner.revise(v1, { feedback: 'Shorter.' });
    const revision = turns(taskId).at(-1)!;
    expect((await detail(taskId)).planner).toMatchObject({ state: 'drafting', lastDraft: null });
    expect(task(taskId).plannerFinishedAt).toBeNull();
    expect(await post(`/tasks/${taskId}/stop`)).toMatchObject({ status: 200 });
    expect(calls('session.interrupt').map((c) => c.id)).toEqual([pid(taskId)]);
    expect(task(taskId).plannerStatus).toBe('stopped');
    // Still waiting with v1, and the card can tell that the revision stopped.
    const view = await detail(taskId);
    expect(view.planner).toMatchObject({ state: 'waiting', lastDraft: { outcome: 'stopped', error: null } });
    expect(view.planner.lastDraft!.finishedAt).toBeGreaterThanOrEqual(revision.createdAt);

    await play(taskId, INIT, apiMessage('m2'), answer({ ...PLAN, title: 'Late' }));
    await flush();
    expect(versions(taskId)).toHaveLength(1);
    expect(task(taskId)).toMatchObject({ title: PLAN.title, plannerStatus: 'stopped' });
    expect(h.ctx.db.select().from(usage).all()).toHaveLength(1);

    await new Promise((r) => setTimeout(r, 2));
    await h.ctx.planner.retry(taskId);
    expect(messages().at(-1)).toBe(revision.content);
    // The same row, sent again.
    expect(turns(taskId)).toHaveLength(3);
    expect(turns(taskId).at(-1)).toMatchObject({ id: revision.id });
    expect(turns(taskId).at(-1)!.createdAt).toBeGreaterThan(revision.createdAt);
    expect((await detail(taskId)).planner).toMatchObject({ state: 'drafting', startedAt: turns(taskId).at(-1)!.createdAt, lastDraft: null });
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    expect(versions(taskId).map((v) => v.status)).toEqual(['superseded', 'proposed']);
    expect((await detail(taskId)).planner.lastDraft).toEqual({ outcome: 'plan', error: null, finishedAt: turns(taskId).at(-1)!.createdAt });
  });

  it('an interrupt that nobody asked for stops the draft', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, ABORTED);
    expect(task(taskId).plannerStatus).toBe('stopped');
  });

  it('checks the caps before each draft: a reached cap fails it with budget and sends nothing', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    h.ctx.db.insert(usage).values({ taskId, sessionId: null, source: 'sdk', provider: 'anthropic', model: 'claude-opus-5-5', costUsd: 5 }).run();
    await h.ctx.planner.revise(v1, { feedback: 'More.' });
    expect(messages()).toHaveLength(1);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'budget', reason: 'task_cap' } });
    expect((await detail(taskId)).planner.state).toBe('waiting');
    expect(h.ctx.approvals.pendingForTask(taskId)).toEqual([]);
  });

  it('names the cap a draft stopped at: the daily cap, or the task cap when both are reached', async () => {
    await bootApiKey();
    await h.ctx.settings.update({ 'budget.daily_usd': 1 });
    const taskId = await createTask({ budgetUsd: 10 });
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    const spend = (task: string | null, costUsd: number) =>
      h.ctx.db.insert(usage).values({ taskId: task, sessionId: null, source: 'gateway', provider: 'anthropic', model: 'claude-opus-5-5', costUsd }).run();
    // Other work spent the day's budget.
    spend(null, 2);
    await h.ctx.planner.revise(versions(taskId)[0]!.id, { feedback: 'More.' });
    expect(task(taskId).plannerErrorJson).toMatchObject({ code: 'budget', reason: 'daily_cap', message: expect.stringMatching(/^day budget/) });
    spend(taskId, 10);
    await h.ctx.planner.retry(taskId);
    expect(task(taskId).plannerErrorJson).toMatchObject({ code: 'budget', reason: 'task_cap', message: expect.stringContaining('day budget') });
    expect(messages()).toHaveLength(1);
  });

  it('restart while drafting: a Planner the runner does not list stops; one it lists goes on', async () => {
    await boot();
    const kept = await createTask();
    const lost = await createTask();
    await restart({ liveSessionIds: [pid(kept)] });
    expect(task(lost).plannerStatus).toBe('stopped');
    expect(task(kept).plannerStatus).toBe('drafting');
    // The session core does not close a Planner it has no row for.
    expect(calls('session.close')).toEqual([]);
    await play(kept, INIT, answer(PLAN));
    await settled(kept);
    expect(versions(kept)).toHaveLength(1);
  });
});

describe('the Planner process and its token', () => {
  it('a fresh token, stored before session.start, on every path that opens the process', async () => {
    await bootApiKey();
    const taskId = await createTask();
    // First draft.
    expect(starts()[0]).toMatchObject({ auth: 'gateway' });
    expect(await gateway(tokenOf(0))).toMatchObject({ status: 200 });
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);

    // Revise after the idle timeout: reopened with resume.
    await end(taskId, 'idle_timeout');
    expect(task(taskId).plannerTokenHash).toBeNull();
    expect(await gateway(tokenOf(0))).toEqual({ status: 401, retry: 'false', type: 'authentication_error', message: 'Unknown session token.' });
    await h.ctx.planner.revise(versions(taskId)[0]!.id, { feedback: 'Shorter.' });
    expect(starts()[1]).toMatchObject({ resume: 'sdk-p1' });
    expect(await gateway(tokenOf(1))).toMatchObject({ status: 200 });

    // Retry after the process ended in the middle of a draft.
    await end(taskId, 'closed');
    expect(task(taskId).plannerStatus).toBe('stopped');
    await h.ctx.planner.retry(taskId);
    expect(starts()[2]).toMatchObject({ resume: 'sdk-p1' });
    expect(await gateway(tokenOf(2))).toMatchObject({ status: 200 });

    // The transcript is gone: the conversation is replayed from planner_turns in a new SDK session.
    await play(taskId, NO_CONVERSATION);
    await waitUntil(() => starts().length === 4);
    await flush();
    expect(starts()[3]!.resume).toBeUndefined();
    expect(calls('session.close').map((c) => c.id)).toEqual([pid(taskId)]);
    const replay = messages().at(-1)!;
    const [first, plan, revision] = turns(taskId);
    expect(replay.startsWith(first!.content)).toBe(true);
    expect(replay).toContain('<plan_answer>');
    expect(replay).toContain(plan!.content.replaceAll('<', '&lt;'));
    expect(replay.endsWith(revision!.content)).toBe(true);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'drafting', plannerSdkSessionId: null });
    expect(await gateway(tokenOf(3))).toMatchObject({ status: 200 });
    for (const n of [0, 1, 2]) expect((await gateway(tokenOf(n))).status).toBe(401);

    await play(taskId, { ...INIT, session_id: 'sdk-p2' }, answer(PLAN));
    await settled(taskId);
    expect(task(taskId)).toMatchObject({ plannerStatus: 'ready', plannerSdkSessionId: 'sdk-p2' });
    expect(versions(taskId)).toHaveLength(2);
    expectFreshTokens(4);
  });

  it('the gateway serves it only while the task plans, meters it without a session, and checks the task and day caps without a card', async () => {
    await bootApiKey();
    const taskId = await createTask({ budgetUsd: 0.05 });
    const token = tokenOf(0);
    expect(await gateway(token, '/v1/messages')).toMatchObject({ status: 200 });
    await waitUntil(() => h.ctx.db.select().from(usage).all().length === 1);
    expect(h.ctx.db.select().from(usage).all()).toMatchObject([{ taskId, sessionId: null, kind: 'planner', source: 'gateway', provider: 'anthropic', model: 'claude-opus-5-5', input: 1_000 }]);

    h.ctx.db.insert(usage).values({ taskId, sessionId: null, source: 'gateway', provider: 'anthropic', model: 'claude-opus-5-5', costUsd: 1 }).run();
    expect(await gateway(token, '/v1/messages')).toMatchObject({ status: 400, message: expect.stringContaining('HARNESS_BUDGET_EXCEEDED') });
    expect(h.ctx.approvals.pendingForTask(taskId)).toEqual([]);
    // What Claude Code then reports ends the draft with budget.
    await play(taskId, INIT, { type: 'result', subtype: 'success', is_error: true, api_error_status: 400, terminal_reason: 'api_error', result: 'API Error: 400 HARNESS_BUDGET_EXCEEDED: task' });
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'budget', reason: 'task_cap' } });

    // Not planning any more (Confirm and Cancel come in step 5): refused, with the reason in the log.
    h.ctx.db.update(tasks).set({ status: 'cancelled' }).where(eq(tasks.id, taskId)).run();
    expect(await gateway(token)).toEqual({ status: 403, retry: 'false', type: 'permission_error', message: 'The task is cancelled, so the harness gateway does not serve its Planner.' });
    expect(lines.filter((l) => l.msg === 'gateway: refused a known token')).toMatchObject([{ sessionId: null, taskId, caller: pid(taskId) }]);
  });

  it('the gateway refuses it in subscription mode, and the draft fails with auth_mode_changed', async () => {
    await bootApiKey();
    const taskId = await createTask();
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    expect(await gateway(tokenOf(0))).toMatchObject({ status: 403, retry: 'false', message: expect.stringContaining('Retry the draft') });
    await play(taskId, INIT, { type: 'result', subtype: 'success', is_error: true, api_error_status: 403, terminal_reason: 'api_error', result: 'API Error: 403 subscription' });
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerErrorJson: { code: 'auth_mode_changed' } });
    // Retry reopens it on the plan.
    await h.ctx.planner.retry(taskId);
    expect(calls('session.close').map((c) => c.id)).toEqual([pid(taskId)]);
    expect(starts()[1]).toMatchObject({ auth: 'plan', resume: 'sdk-p1' });
    expect(starts()[1]!.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(task(taskId).plannerTokenHash).toBeNull();
    expect((await gateway(tokenOf(0))).status).toBe(401);
  });

  it('the token is cleared at hello for a Planner the runner does not list, and kept for one it lists', async () => {
    await bootApiKey();
    const kept = await createTask();
    const lost = await createTask();
    const [keptToken, lostToken] = [tokenOf(0), tokenOf(1)];
    await restart({ liveSessionIds: [pid(kept)] });
    expect(task(lost).plannerTokenHash).toBeNull();
    expect((await gateway(lostToken)).status).toBe(401);
    expect(task(kept).plannerTokenHash).toBe(sha256Hex(keptToken));
    expect((await gateway(keptToken)).status).toBe(200);
  });

  it('the token is cleared when the start fails', async () => {
    await bootApiKey({ onSession: (method) => { if (method === 'session.start') throw new Error('no room'); } });
    const taskId = await createTask();
    expect(task(taskId)).toMatchObject({ plannerStatus: 'failed', plannerTokenHash: null });
  });
});

describe('the routes: revise, Confirm, Cancel, Retry and Revise without a plan', () => {
  async function ready(overrides: object = {}): Promise<{ taskId: string; v1: string }> {
    const taskId = await createTask(overrides);
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    return { taskId, v1: versions(taskId)[0]!.id };
  }
  const mainRows = (taskId: string) => h.ctx.db.select().from(sessions).where(eq(sessions.taskId, taskId)).all();
  const firstMessage = (sessionId: string) => h.ctx.db.select().from(events).where(eq(events.sessionId, sessionId)).all()[0]?.payloadJson;

  it('revise: 202, one message with the card edits; while drafting planner_busy; an old version plan_superseded', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    const edited = { ...PLAN, main: { ...PLAN.main, prompt: 'Fix it.\nAdd a test.' } };
    expect((await saveEdits(v1, edited)).status).toBe(200);
    // The edits come from the plan, never from the body.
    expect(await post(`/plans/${v1}/revise`, { feedback: 'x', edited })).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(await post(`/plans/${v1}/revise`, { feedback: 'Keep it small.', answers: { 'ใช้ npm ไหม': ['ใช่'] } })).toMatchObject({ status: 202, body: { ok: true } });
    expect(messages().at(-1)).toContain('Keep it small.');
    expect(messages().at(-1)).toContain('ใช้ npm ไหม → ใช่');
    expect(messages().at(-1)).toContain('<edited_text field="main.prompt">\nFix it.\nAdd a test.\n</edited_text>');
    expect(await post(`/plans/${v1}/revise`, { feedback: 'Again' })).toMatchObject({ status: 409, code: 'planner_busy' });
    expect(await post(`/plans/${v1}/approve`)).toMatchObject({ status: 409, code: 'planner_busy' });
    await play(taskId, INIT, answer({ ...PLAN, title: 'v2' }));
    await settled(taskId);
    expect(await post(`/plans/${v1}/revise`, { feedback: 'Old' })).toMatchObject({ status: 409, code: 'plan_superseded' });
    expect(await post(`/plans/${v1}/approve`)).toMatchObject({ status: 409, code: 'plan_superseded' });
    expect(await post('/plans/nope/revise', { feedback: 'x' })).toMatchObject({ status: 404, code: 'plan_not_found' });
    expect(await post(`/plans/${v1}/revise`, {})).toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('Confirm with edits: the edited plan approved, the task running with its title, the Planner closed, main started on the plan', async () => {
    await boot();
    const { taskId, v1 } = await ready({ budgetUsd: 3 });
    const edited = { ...PLAN, title: 'แก้ login', main: { ...PLAN.main, model: 'claude-haiku-5-5', effort: 'low' as const, budget_usd: 2.5, prompt: 'Fix the login bug. Add a test.' } };
    expect((await saveEdits(v1, edited)).status).toBe(200);
    expect(await post(`/plans/${v1}/approve`, { edited: PLAN })).toMatchObject({ status: 400, code: 'invalid_request' });
    const res = await post(`/plans/${v1}/approve`);
    expect(res.status).toBe(200);
    const { sessionId } = res.body as { sessionId: string };

    expect(versions(taskId)).toMatchObject([{ id: v1, status: 'approved', json: PLAN, editedJson: edited }]);
    expect(task(taskId)).toMatchObject({ status: 'running', title: 'แก้ login', plannerTokenHash: null, plannerStatus: 'ready' });
    expect(mainRows(taskId)).toMatchObject([{ id: sessionId, role: 'main', agent: 'coder', provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'low', budgetUsd: 2.5, status: 'running' }]);
    const main = starts().find((c) => c.sessionId === sessionId)!;
    expect(main).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low', permissionMode: 'acceptEdits' });
    expect(JSON.stringify(main.systemPrompt)).toContain('You are the main session of task \\"แก้ login\\".');
    expect(calls('session.send').at(-1)).toMatchObject({ id: sessionId, message: 'Fix the login bug. Add a test.' });
    expect(firstMessage(sessionId)).toEqual({ origin: 'plan', text: 'Fix the login bug. Add a test.', planVersion: 1, beginsRound: true, snapshot: '1766150000000' });
    await waitUntil(() => calls('session.close').length === 1);
    expect(calls('session.close').map((c) => c.id)).toEqual([pid(taskId)]);
    expect(sent).toContainEqual({ type: 'plan.updated', taskId, planId: v1 });

    const view = await detail(taskId);
    expect(view.planner.state).toBe('approved');
    expect(view.plans[0]).toMatchObject({ status: 'approved', edited, warnings: [] });
    // Nothing to plan any more.
    expect(await post(`/plans/${v1}/approve`)).toMatchObject({ status: 409, code: 'plan_superseded' });
    expect(await post(`/tasks/${taskId}/cancel`)).toMatchObject({ status: 409, code: 'not_planning' });
    expect(await post(`/tasks/${taskId}/planner/retry`)).toMatchObject({ status: 409, code: 'not_planning' });
  });

  it('Confirm without edits, or with edits equal to the plan, stores no edited plan; the budget stays within the cap', async () => {
    await boot();
    // The plan asks for $2 and the cap is $1: sent back once, then stored with its warning.
    const a = { taskId: await createTask({ budgetUsd: 1 }), v1: '' };
    await play(a.taskId, INIT, answer(PLAN));
    await waitUntil(() => messages().length === 2);
    await play(a.taskId, INIT, answer(PLAN));
    await settled(a.taskId);
    a.v1 = versions(a.taskId)[0]!.id;
    expect(await post(`/plans/${a.v1}/approve`)).toMatchObject({ status: 400, code: 'plan_invalid', body: { error: { details: [expect.stringContaining('budget')] } } });
    const fits = { ...PLAN, main: { ...PLAN.main, budget_usd: 1 } };
    expect(await saveEdits(a.v1, fits)).toMatchObject({ status: 200, body: { edited: fits, warnings: [] } });
    expect((await post(`/plans/${a.v1}/approve`)).status).toBe(200);
    expect(versions(a.taskId)[0]!.editedJson).toEqual(fits);
    expect(mainRows(a.taskId)[0]).toMatchObject({ budgetUsd: 1, model: 'claude-sonnet-5-5', effort: 'high' });

    const b = await ready();
    expect(await saveEdits(b.v1, PLAN)).toMatchObject({ status: 200, body: { edited: null } });
    expect((await post(`/plans/${b.v1}/approve`)).status).toBe(200);
    expect(versions(b.taskId)[0]).toMatchObject({ status: 'approved', editedJson: null });
    expect(task(b.taskId).title).toBe(PLAN.title);
  });

  it('Confirm refuses a plan with errors with the list, and writes nothing', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    const bad = { ...PLAN, title: 'ก'.repeat(61), main: { ...PLAN.main, agent: 'nobody', model: 'gpt-9' } };
    expect(await saveEdits(v1, bad)).toMatchObject({ status: 200, body: { edited: bad, warnings: expect.arrayContaining([expect.stringContaining('title')]) } });
    const res = await post(`/plans/${v1}/approve`);
    expect(res).toMatchObject({ status: 400, code: 'plan_invalid' });
    expect(res.body.error.details).toEqual(expect.arrayContaining([expect.stringContaining('title'), expect.stringContaining('nobody'), expect.stringContaining('gpt-9')]));
    expect(versions(taskId)[0]).toMatchObject({ status: 'proposed', editedJson: bad });
    expect(task(taskId).status).toBe('planning');
    expect(mainRows(taskId)).toEqual([]);
    expect(calls('session.close')).toEqual([]);
  });

  it('PUT edits: stored for the plan that waits, so a reload has them; equal to the plan clears them; checked as Confirm checks', async () => {
    await boot();
    const { taskId, v1 } = await ready({ budgetUsd: 3 });
    const before = sent.length;
    const edited = { ...PLAN, title: 'แก้ login', main: { ...PLAN.main, budget_usd: 5 } };
    expect(await saveEdits(v1, edited)).toMatchObject({ status: 200, body: { edited, warnings: [expect.stringContaining('budget')] } });
    expect(versions(taskId)[0]!.editedJson).toEqual(edited);
    // A reload: the task view has them, and the warnings are of the plan Confirm would approve.
    expect((await detail(taskId)).plans[0]).toMatchObject({ plan: PLAN, edited, warnings: [expect.stringContaining('budget')] });
    // The tab that edits has them already: no refetch for every save.
    expect(sent.slice(before)).toEqual([]);

    expect(await saveEdits(v1, PLAN)).toMatchObject({ status: 200, body: { edited: null, warnings: [] } });
    expect(versions(taskId)[0]!.editedJson).toBeNull();
    expect((await saveEdits(v1, edited)).status).toBe(200);
    expect(await saveEdits(v1, null)).toMatchObject({ status: 200, body: { edited: null } });
    expect(versions(taskId)[0]!.editedJson).toBeNull();

    const put = (planId: string, payload: unknown) => h.publicServer.inject({ method: 'PUT', url: `/api/plans/${planId}/edits`, headers: { ...browser(), cookie }, payload: payload as object });
    expect((await put(v1, { edited: { ...PLAN, extra: 1 } })).statusCode).toBe(400);
    expect((await put(v1, {})).statusCode).toBe(400);
    expect(await saveEdits('nope', PLAN)).toMatchObject({ status: 404, code: 'plan_not_found' });

    // Not while drafting, and never on a version that no longer waits.
    expect((await post(`/plans/${v1}/revise`, { feedback: 'More.' })).status).toBe(202);
    expect(await saveEdits(v1, edited)).toMatchObject({ status: 409, code: 'planner_busy' });
    await play(taskId, INIT, answer({ ...PLAN, title: 'v2' }));
    await settled(taskId);
    expect(await saveEdits(v1, edited)).toMatchObject({ status: 409, code: 'plan_superseded' });
    expect(versions(taskId)[0]!.editedJson).toBeNull();
  });

  it('auto-accept toggles: stored with the plan but no edit, off in a new version, and Confirm starts main in auto', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    expect(await saveEdits(v1, PLAN, ['main'])).toMatchObject({ status: 200, body: { edited: null, autoAccept: ['main'], warnings: [] } });
    // A reload has them.
    expect((await detail(taskId)).plans[0]).toMatchObject({ edited: null, autoAccept: ['main'] });
    // Left out, none is on.
    expect((await saveEdits(v1, PLAN)).body.autoAccept).toEqual([]);
    expect(versions(taskId)[0]!.autoAcceptJson).toBeNull();
    expect((await saveEdits(v1, PLAN, ['main'])).status).toBe(200);

    // The Planner never hears of it, and the plan it draws next starts with the toggles off.
    expect((await post(`/plans/${v1}/revise`, { feedback: 'More.' })).status).toBe(202);
    expect(messages().at(-1)).not.toMatch(/auto/i);
    await play(taskId, INIT, answer({ ...PLAN, title: 'v2' }));
    await settled(taskId);
    const v2 = versions(taskId)[1]!.id;
    expect((await detail(taskId)).plans.map((p) => [p.version, p.autoAccept])).toEqual([[2, []], [1, ['main']]]);

    expect((await saveEdits(v2, null, ['main'])).status).toBe(200);
    const { sessionId } = (await post(`/plans/${v2}/approve`)).body as { sessionId: string };
    expect(starts().find((c) => c.sessionId === sessionId)!.permissionMode).toBe('auto');
    expect(mainRows(taskId)).toMatchObject([{ id: sessionId, autoAccept: true, configJson: { permissionMode: 'acceptEdits' } }]);
    expect((await detail(taskId)).sessions[0]).toMatchObject({ autoAccept: true, permissionMode: 'auto' });
    // The approved prompt stays the first message.
    expect(firstMessage(sessionId)).toMatchObject({ origin: 'plan' });
    const changes = h.ctx.db.select().from(events).where(eq(events.sessionId, sessionId)).all().filter((e) => e.type === 'harness.auto_accept');
    expect(changes.map((e) => e.payloadJson)).toEqual([{ enabled: true, refused: null }]);
  });

  it('auto-accept toggles of workers are kept; a session on Ollama and one the plan does not have are refused, and nothing is stored', async () => {
    await boot();
    h.ctx.models.addOllamaModels(['qwen3:4b']);
    const { taskId, v1 } = await ready();
    const edited: Plan = { ...PLAN, mode: 'orchestrated', workers: [worker('w1', { model: 'claude-haiku-5-5' }), worker('w2', { model: 'ollama:qwen3:4b' })] };
    // In the plan's order, once each.
    expect((await saveEdits(v1, edited, ['w1', 'main', 'w1'])).body.autoAccept).toEqual(['main', 'w1']);
    expect(await saveEdits(v1, { ...edited, title: 'x' }, ['main', 'w2'])).toMatchObject({ status: 409, code: 'auto_accept_unavailable' });
    expect(await saveEdits(v1, { ...edited, title: 'x' }, ['w3'])).toMatchObject({ status: 400, code: 'invalid_request' });
    const local: Plan = { ...PLAN, main: { ...PLAN.main, model: 'ollama:qwen3:4b' } };
    expect(await saveEdits(v1, local, ['main'])).toMatchObject({ status: 409, code: 'auto_accept_unavailable' });
    expect(versions(taskId)[0]).toMatchObject({ editedJson: edited, autoAcceptJson: ['main', 'w1'] });

    expect((await saveEdits(v1, local, [])).status).toBe(200);
    // Whatever is stored, a session on Ollama keeps its agent's mode.
    h.ctx.db.update(plans).set({ autoAcceptJson: ['main'] }).where(eq(plans.id, v1)).run();
    const { sessionId } = (await post(`/plans/${v1}/approve`)).body as { sessionId: string };
    expect(starts().find((c) => c.sessionId === sessionId)).toMatchObject({ model: 'ollama:qwen3:4b', permissionMode: 'acceptEdits' });
    expect(mainRows(taskId)).toMatchObject([{ provider: 'ollama', autoAccept: false }]);
  });

  describe('a plan with workers', () => {
    const spawn = (main: string, key: string) => runner.peer.request('harness.call', { id: main, toolUseId: newId(), tool: 'spawn_worker', args: { key } });
    const keyed = (taskId: string, key: string) => mainRows(taskId).find((s) => s.key === key)!;
    async function team(): Promise<{ taskId: string; v1: string }> {
      const taskId = await createTask();
      await play(taskId, INIT, answer(TEAM));
      await settled(taskId);
      return { taskId, v1: versions(taskId)[0]!.id };
    }

    it('waits with every switch off; Confirm starts main alone, which knows its workers and can start them', async () => {
      await boot();
      const { taskId, v1 } = await team();
      expect((await detail(taskId)).plans).toMatchObject([{ plan: TEAM, autoAccept: [], warnings: [] }]);
      const { status, body } = await post(`/plans/${v1}/approve`);
      expect(status).toBe(200);
      expect(mainRows(taskId).map((s) => [s.key, s.agent, s.autoAccept])).toEqual([['main', 'orchestrator', false]]);
      const protocol = JSON.stringify(starts().find((c) => c.sessionId === body.sessionId)!.systemPrompt);
      expect(protocol).toContain('- w1: coder (claude-sonnet-5-5): Fix it.\\n- w2: reviewer (claude-sonnet-5-5): Review the fix.');
      expect(await spawn(body.sessionId, 'w1')).toEqual({ content: 'started' });
      expect((await spawn(body.sessionId, 'w2')).content).toMatch(/^queued: it waits for the report of w1/);
      expect(mainRows(taskId).map((s) => [s.key, s.agent, s.autoAccept])).toEqual([['main', 'orchestrator', false], ['w1', 'coder', false], ['w2', 'reviewer', false]]);
    });

    it.each([
      [['main'], { main: 'auto', w1: 'acceptEdits', w2: 'dontAsk' }],
      [['w1'], { main: 'default', w1: 'auto', w2: 'dontAsk' }],
      [['w2'], { main: 'default', w1: 'acceptEdits', w2: 'auto' }],
    ])('only %j on: each session starts in the mode of its own row', async (on, modes) => {
      await boot();
      const { taskId, v1 } = await team();
      expect((await saveEdits(v1, null, on)).body.autoAccept).toEqual(on);
      const { sessionId: main } = (await post(`/plans/${v1}/approve`)).body as { sessionId: string };
      await spawn(main, 'w1');
      await spawn(main, 'w2');
      const modeOf = (id: string) => starts().find((c) => c.sessionId === id)?.permissionMode;
      await waitUntil(() => modeOf(keyed(taskId, 'w1').id) !== undefined);
      // w2 waits for the report of w1.
      await runner.peer.request('harness.call', { id: keyed(taskId, 'w1').id, toolUseId: newId(), tool: 'submit_report', args: { status: 'done', summary: 'npm test: 12 passed.', artifacts: [], open_issues: [] } });
      tell(runner, keyed(taskId, 'w1').id, [{ ...INIT, session_id: 'sdk-w1' }, { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'Done.' }, IDLE]);
      await waitUntil(() => modeOf(keyed(taskId, 'w2').id) !== undefined);
      expect(Object.fromEntries(mainRows(taskId).map((s) => [s.key, modeOf(s.id)]))).toEqual(modes);
      expect(mainRows(taskId).filter((s) => s.autoAccept).map((s) => s.key)).toEqual(on);
    });
  });

  it('Confirm approves the edits saved before it; an edit that comes after it finds the plan approved', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    const first = { ...PLAN, main: { ...PLAN.main, prompt: 'First.' } };
    expect((await saveEdits(v1, first)).status).toBe(200);
    const late = { ...PLAN, main: { ...PLAN.main, prompt: 'Too late.' } };
    // Asked for in this order: the edit waits for Confirm, which scans the workspace first.
    const approving = h.ctx.planner.approve(v1);
    const after = h.ctx.planner.saveEdits(v1, { edited: late, autoAccept: [] });
    const { sessionId } = await approving;
    await expect(after).rejects.toMatchObject({ statusCode: 409, code: 'plan_superseded' });
    expect(versions(taskId)[0]).toMatchObject({ status: 'approved', editedJson: first });
    expect(calls('session.send').at(-1)).toMatchObject({ id: sessionId, message: 'First.' });
  });

  it('Confirm: a main session that cannot start shows why, and Resume sends the approved prompt', async () => {
    let refuse = true;
    await boot(
      {},
      {
        onSession: (method, id) => {
          if (method === 'session.start' && !id.startsWith('planner-') && refuse) throw new Error('no room');
        },
      },
    );
    const { taskId, v1 } = await ready();
    const { sessionId } = (await post(`/plans/${v1}/approve`)).body as { sessionId: string };
    expect(mainRows(taskId)[0]).toMatchObject({ status: 'error' });
    expect((await detail(taskId)).sessions[0]!.lastError).toMatchObject({ code: 'start_failed' });
    refuse = false;
    expect((await post(`/sessions/${sessionId}/resume`)).status).toBe(200);
    expect(calls('session.send').at(-1)).toMatchObject({ id: sessionId, message: PLAN.main.prompt });
  });

  it('Cancel during a draft: the task and the waiting plan cancelled, the Planner closed, a late result dropped and its usage kept', async () => {
    await boot();
    const { taskId, v1 } = await ready();
    expect(await post(`/plans/${v1}/revise`, { feedback: 'More detail.' })).toMatchObject({ status: 202 });
    expect(await post(`/tasks/${taskId}/cancel`)).toMatchObject({ status: 200 });
    expect(task(taskId)).toMatchObject({ status: 'cancelled', plannerStatus: 'stopped', plannerTokenHash: null, plannerFinishedAt: expect.any(Number) });
    expect(versions(taskId).map((v) => v.status)).toEqual(['cancelled']);
    expect(calls('session.close').map((c) => c.id)).toEqual([pid(taskId)]);
    // Events that were on their way before the process ended.
    runner.live.add(pid(taskId));
    await play(taskId, apiMessage('late'), answer({ ...PLAN, title: 'Late' }));
    expect(versions(taskId)).toHaveLength(1);
    expect(task(taskId).title).toBe(PLAN.title);
    expect(h.ctx.db.select().from(usage).all()).toHaveLength(0);
    expect((await detail(taskId)).planner.state).toBe('cancelled');
    expect(await post(`/tasks/${taskId}/cancel`)).toMatchObject({ status: 409, code: 'not_planning' });
    expect(await post('/tasks/nope/cancel')).toMatchObject({ status: 404, code: 'task_not_found' });
  });

  it('Done is refused while planning, drafting or not, and after Cancel, which is the way out', async () => {
    await boot();
    const taskId = await createTask();
    expect(await post(`/tasks/${taskId}/done`)).toMatchObject({ status: 409, code: 'task_planning' });
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    expect(await post(`/tasks/${taskId}/done`)).toMatchObject({ status: 409, code: 'task_planning' });
    expect(await post(`/plans/${versions(taskId)[0]!.id}/revise`, { feedback: 'More.' })).toMatchObject({ status: 202 });
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    expect(await post(`/tasks/${taskId}/done`)).toMatchObject({ status: 409, code: 'task_planning' });
    expect(task(taskId)).toMatchObject({ status: 'planning', plannerStatus: 'stopped' });
    expect(calls('session.close')).toEqual([]);

    expect((await post(`/tasks/${taskId}/cancel`)).status).toBe(200);
    expect(task(taskId).status).toBe('cancelled');
    // A cancelled task stays cancelled.
    expect(await post(`/tasks/${taskId}/done`)).toMatchObject({ status: 409, code: 'task_cancelled' });
    expect(task(taskId).status).toBe('cancelled');
  });

  it('the Planner token is refused after Confirm and after Cancel', async () => {
    await bootApiKey();
    const confirmed = await ready();
    const confirmedToken = tokenOf(0);
    expect((await gateway(confirmedToken)).status).toBe(200);
    expect((await post(`/plans/${confirmed.v1}/approve`)).status).toBe(200);
    expect(await gateway(confirmedToken)).toMatchObject({ status: 401, retry: 'false' });

    const cancelled = await createTask();
    const cancelledToken = starts().filter((c) => c.sessionId === pid(cancelled))[0]!.env.ANTHROPIC_AUTH_TOKEN!;
    expect((await gateway(cancelledToken)).status).toBe(200);
    expect((await post(`/tasks/${cancelled}/cancel`)).status).toBe(200);
    expect(await gateway(cancelledToken)).toMatchObject({ status: 401, retry: 'false' });
  });

  it("a late 401 to the old Planner token after Confirm or Cancel never turns Claude's health red", async () => {
    // What Claude Code reports when the gateway refuses the token it still holds, sent by the
    // process as it is closed: before the runner reports its end, as the real runner does.
    const refused = { type: 'result', subtype: 'success', is_error: true, api_error_status: 401, terminal_reason: 'api_error', result: 'API Error: 401 Unknown session token.' };
    const lateOnClose = new Set<string>();
    await bootApiKey({
      onSession: (method, id) => {
        if (method !== 'session.close' || !lateOnClose.has(id)) return;
        runner.peer.notify('session.event', { id, message: { type: 'assistant', error: 'authentication_failed', message: {} } });
        runner.peer.notify('session.event', { id, message: refused });
      },
    });
    const claude = async () => (await h.ctx.health.check()).claude;

    const confirmed = await ready();
    await post(`/plans/${confirmed.v1}/revise`, { feedback: 'More.' });
    await play(confirmed.taskId, INIT, answer(PLAN));
    await settled(confirmed.taskId);
    lateOnClose.add(pid(confirmed.taskId));
    expect((await post(`/plans/${versions(confirmed.taskId)[1]!.id}/approve`)).status).toBe(200);
    await waitUntil(() => calls('session.close').length === 1);
    await flush();
    expect((await claude()).state).toBe('ok');

    const cancelled = await createTask();
    lateOnClose.add(pid(cancelled));
    expect((await post(`/tasks/${cancelled}/cancel`)).status).toBe(200);
    await flush();
    expect((await claude()).state).toBe('ok');
    expect(lines.filter((l) => l.msg === 'Planner: ignored an event of a process that is not open')).toEqual([]);

    // While the task plans, a refused login is a real one.
    const planning = await createTask();
    await play(planning, INIT, refused);
    expect(await claude()).toMatchObject({ state: 'error', code: 'session_auth_failed' });
  });

  it('out of turns without a plan: a visible failure, then Retry or Revise without a plan', async () => {
    await boot();
    const taskId = await createTask();
    await play(taskId, INIT, MAX_TURNS);
    await waitUntil(() => messages().length === 2);
    await play(taskId, INIT, NO_PLAN);
    await settled(taskId);
    const failed = await detail(taskId);
    expect(failed.planner).toMatchObject({
      state: 'failed',
      lastDraft: { outcome: 'failed', error: { code: 'no_plan', reason: 'max_turns', message: expect.stringContaining('ran out of turns without a plan') } },
    });
    expect(failed.plans).toEqual([]);

    // Retry: the request again.
    expect(await post(`/tasks/${taskId}/planner/retry`)).toMatchObject({ status: 202 });
    expect(messages().at(-1)).toBe(turns(taskId)[0]!.content);
    await play(taskId, INIT, NO_PLAN);
    await waitUntil(() => messages().length === 4);
    await play(taskId, INIT, NO_PLAN);
    await settled(taskId);
    expect(task(taskId).plannerErrorJson).toMatchObject({ code: 'no_plan' });

    // Revise without a plan: the user's words, and a plan is still due.
    expect(await post(`/tasks/${taskId}/planner/revise`, { feedback: 'Just fix the reset flow.' })).toMatchObject({ status: 202 });
    expect(messages().at(-1)).toMatch(/^There is no plan yet/);
    expect(messages().at(-1)).toContain('Just fix the reset flow.');
    expect(await post(`/tasks/${taskId}/planner/revise`, { feedback: 'x' })).toMatchObject({ status: 409, code: 'planner_busy' });
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    const view = await detail(taskId);
    expect(view.planner.state).toBe('waiting');
    expect(view.plans[0]!.message).toBe(messages().at(-1));
    // With a plan, its own revise carries the card's answers and edits.
    expect(await post(`/tasks/${taskId}/planner/revise`, { feedback: 'x' })).toMatchObject({ status: 409, code: 'plan_proposed' });
    expect(await post(`/tasks/${taskId}/planner/revise`, {})).toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('Revise without a plan after a stopped first draft', async () => {
    await boot();
    const taskId = await createTask();
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    expect(task(taskId).plannerStatus).toBe('stopped');
    expect(await post(`/tasks/${taskId}/planner/revise`, { feedback: 'Smaller.' })).toMatchObject({ status: 202 });
    expect(task(taskId).plannerStatus).toBe('drafting');
    expect(turns(taskId).map((t) => t.role)).toEqual(['user', 'user']);
    expect(await post(`/tasks/${taskId}/planner/retry`)).toMatchObject({ status: 409, code: 'planner_busy' });
  });

  it('Revise without a plan after a first draft that never started: the Planner gets the task too', async () => {
    let refuse = true;
    await boot({}, { onSession: (method) => { if (method === 'session.start' && refuse) throw new Error('no room'); } });
    const taskId = await createTask();
    expect([task(taskId).plannerErrorJson?.code, messages()]).toEqual(['start_failed', []]);
    refuse = false;
    expect(await post(`/tasks/${taskId}/planner/revise`, { feedback: 'Smaller.' })).toMatchObject({ status: 202 });
    const [first, revision] = turns(taskId).map((t) => t.content);
    expect(messages()).toEqual([expect.stringContaining(REQUEST)]);
    expect([messages()[0]!.startsWith(first!), messages()[0]!.endsWith(revision!)]).toEqual([true, true]);
    // Once it has started, a message goes alone.
    await play(taskId, INIT, answer(PLAN));
    await settled(taskId);
    expect(await post(`/plans/${versions(taskId)[0]!.id}/revise`, { feedback: 'Shorter.' })).toMatchObject({ status: 202 });
    expect(messages()[1]).toBe(turns(taskId).at(-1)!.content);
  });
});

describe('the agents and models that the Planner gets', () => {
  const agentMd = (name: string, model: string, role = 'both') =>
    `---\nname: ${name}\ndescription: Tests\nrole: ${role}\nmodel: ${model}\n${model.startsWith('ollama:') ? '' : 'effort: low\n'}max_turns: 10\ntools: [Read]\npermission_mode: default\nsystem_prompt: custom\n---\nTest.\n`;
  const QWEN = { ollama: { models: [{ name: 'qwen3:8b' }] } };
  const CHANGED = 'The agents and models that you can choose from have changed.';
  /** What a message offers: the agents and the models, by name. */
  const offered = (message: string) => ({
    agents: [...message.matchAll(/^## (.+)$/gmu)].map((m) => m[1]),
    models: message.slice(message.indexOf('# Models')).split('\n').flatMap((line) => /^- (\S+)(?: \(.+\))?: (?:\$|local|price)/u.exec(line)?.[1] ?? []),
  });
  const pick = (id: string, on: boolean) => h.ctx.catalog.setPlannerPicks(id, on);
  /** With the list of models read: only what is in it has a switch. */
  const start = async (options: Parameters<typeof startHarness>[0] = {}) => {
    await boot(options);
    await h.ctx.catalog.refresh();
  };
  /** An app with only these agents from the start. */
  const bootWith = async (agents: Record<string, string>, options: Parameters<typeof startHarness>[0] = {}) => {
    const { dir } = tempDir();
    for (const [name, text] of Object.entries(agents)) {
      mkdirSync(path.join(dir, 'agents', name), { recursive: true });
      writeFileSync(path.join(dir, 'agents', name, 'AGENT.md'), text);
    }
    await start({ root: dir, ...options });
  };
  async function waiting(plan: Plan = PLAN): Promise<string> {
    const taskId = await createTask();
    await play(taskId, INIT, answer(plan));
    await settled(taskId);
    return taskId;
  }
  /** Revises the plan that waits, gives what went to the Planner, and lets it answer. */
  async function revise(taskId: string, feedback: string, { answered = true } = {}): Promise<string> {
    expect(await post(`/plans/${versions(taskId).at(-1)!.id}/revise`, { feedback })).toMatchObject({ status: 202 });
    const message = messages().at(-1)!;
    expect(message.endsWith(`Revise the plan.\n\nFeedback from the user:\n${feedback}`)).toBe(true);
    if (answered) {
      await play(taskId, INIT, answer(PLAN));
      await settled(taskId);
    }
    return message;
  }

  it('are the models that are on, and each agent with the price of its own model when the list has that not', async () => {
    await start();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5'));
    await pick('haiku', false);
    await createTask();
    expect(offered(messages()[0]!).models).toEqual(['opus', 'sonnet']);
    expect(messages()[0]).toContain('## old\nDescription: Tests\nRole: both\nModel: claude-opus-5\nModel price: $5 input and $25 output per million tokens, context 1000000 tokens\nEffort: low');
    expect(messages()[0]).toMatch(/## coder\n.*\nRole: both\nModel: sonnet\nEffort: high/u);

    // Every switch off: the agents keep their own models, which have a price each now.
    for (const id of ['opus', 'sonnet']) await pick(id, false);
    await createTask();
    expect(offered(messages()[1]!)).toEqual({ agents: ['assistant', 'coder', 'old', 'orchestrator', 'researcher', 'reviewer', 'writer'], models: [] });
    expect(messages()[1]).toContain('There is no model in this list now: give every session the model of its agent.');
    expect(messages()[1]).toMatch(/## coder\n.*\nRole: both\nModel: sonnet\nModel price: \$2 input and \$10 output/u);
  });

  it('are without Ollama while it does not answer, in what the Planner reads and nowhere else', async () => {
    await start(QWEN);
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    h.ctx.agents.save('local', agentMd('local', 'ollama:qwen3:8b', 'worker'));
    await h.ctx.settings.update({ 'ollama.worker_model': 'ollama:qwen3:8b' });
    const plan: Plan = { ...PLAN, mode: 'orchestrated', main: { ...PLAN.main, agent: 'orchestrator' }, workers: [worker('w1', { agent: 'local', model: 'ollama:qwen3:8b' })] };
    const taskId = await waiting(plan);
    expect(offered(messages()[0]!)).toMatchObject({ agents: expect.arrayContaining(['local']), models: ['opus', 'sonnet', 'haiku', 'ollama:qwen3:8b'] });

    h.ollama.version = null;
    await createTask();
    expect(offered(messages()[1]!)).toEqual({ agents: ['assistant', 'coder', 'orchestrator', 'researcher', 'reviewer', 'writer'], models: ['opus', 'sonnet', 'haiku'] });
    // The plan that waits is as good as it was, and the agent is ready.
    expect((await detail(taskId)).plans[0]!.warnings).toEqual([]);
    expect(h.ctx.agents.ready().map((a) => a.name)).toContain('local');
    expect(await post(`/plans/${versions(taskId)[0]!.id}/approve`)).toMatchObject({ status: 200 });
  });

  it('go again with a revise only when they have changed since the last ones that the Planner got', async () => {
    await start(QWEN);
    const taskId = await waiting();
    const first = turns(taskId)[0]!.content;
    expect(await revise(taskId, 'One.')).not.toContain(CHANGED);

    await pick('opus', false);
    const news = await revise(taskId, 'Two.');
    expect(news.startsWith(CHANGED)).toBe(true);
    expect(offered(news)).toEqual({ agents: offered(first).agents, models: ['sonnet', 'haiku'] });
    expect(await revise(taskId, 'Three.')).not.toContain(CHANGED);

    // Back to the first ones: the last that it got are the others.
    await pick('opus', true);
    expect(offered(await revise(taskId, 'Four.')).models).toEqual(['opus', 'sonnet', 'haiku']);
    expect(await revise(taskId, 'Five.')).not.toContain(CHANGED);

    // Fable, Ollama and an AGENT.md change them too.
    await h.ctx.settings.update({ 'models.fable_included': true });
    expect(await revise(taskId, 'Six.')).not.toContain(CHANGED);
    await pick('fable', true);
    expect(offered(await revise(taskId, 'Seven.')).models).toEqual(['opus', 'sonnet', 'fable', 'haiku']);
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    await h.ctx.settings.update({ 'models.fable_included': false, 'ollama.worker_model': 'ollama:qwen3:8b' });
    expect(offered(await revise(taskId, 'Eight.')).models).toEqual(['opus', 'sonnet', 'haiku', 'ollama:qwen3:8b']);
    h.ollama.version = null;
    expect(offered(await revise(taskId, 'Nine.')).models).toEqual(['opus', 'sonnet', 'haiku']);
    h.ctx.agents.save('late', agentMd('late', 'sonnet'));
    expect(offered(await revise(taskId, 'Ten.')).agents).toContain('late');

    expect(turns(taskId)[0]!.content).toBe(first);
    expect(messages()[0]).toBe(first);
    expect(starts()).toHaveLength(1);
  });

  it('go again until an answer shows that they arrived', async () => {
    await start();
    const taskId = await waiting();
    await pick('opus', false);
    expect(await revise(taskId, 'One.', { answered: false })).toContain(CHANGED);
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    await play(taskId, ABORTED);
    expect(await revise(taskId, 'Two.', { answered: false })).toContain(CHANGED);
    expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
    await play(taskId, ABORTED);
    // Turned back meanwhile: which ones it has is not known, so these go.
    await pick('opus', true);
    expect(offered(await revise(taskId, 'Three.')).models).toEqual(['opus', 'sonnet', 'haiku']);
    expect(await revise(taskId, 'Four.')).not.toContain(CHANGED);
  });

  it('go with a message without a plan by the same rule, and Retry sends its message as it was', async () => {
    await start();
    const taskId = await createTask();
    await play(taskId, INIT, NO_PLAN);
    await waitUntil(() => messages().length === 2);
    await play(taskId, INIT, NO_PLAN);
    await settled(taskId);
    const redraft = async (feedback: string) => {
      expect(await post(`/tasks/${taskId}/planner/revise`, { feedback })).toMatchObject({ status: 202 });
      expect(messages().at(-1)!.endsWith(`Draft the plan.\n\nFeedback from the user:\n${feedback}`)).toBe(true);
      expect((await post(`/tasks/${taskId}/stop`)).status).toBe(200);
      await play(taskId, ABORTED);
      return messages().at(-1)!;
    };
    expect(await redraft('One.')).not.toContain(CHANGED);
    await pick('opus', false);
    const news = await redraft('Two.');
    expect(offered(news).models).toEqual(['sonnet', 'haiku']);
    await pick('opus', true);
    expect((await post(`/tasks/${taskId}/planner/retry`)).status).toBe(202);
    expect(messages().at(-1)).toBe(news);
  });

  it('do not let a second revise pass while Ollama is asked for the first', async () => {
    const ollama = fakeFetch({ version: '0.14.2', models: [], calls: [] });
    let slow = false;
    const asked: (() => void)[] = [];
    await start({
      fetch: (async (...request: Parameters<typeof fetch>) => {
        if (slow) await new Promise<void>((resolve) => asked.push(resolve));
        return ollama(...request);
      }) as typeof fetch,
    });
    /** Ollama answers only when both messages wait for it. */
    const both = async (url: string) => {
      slow = true;
      const sent = ['One.', 'Two.'].map((feedback) => post(url, { feedback }));
      await waitUntil(() => asked.length === 2);
      slow = false;
      for (const answer of asked.splice(0)) answer();
      return (await Promise.all(sent)).map((r) => r.code ?? r.status).sort();
    };
    const taskId = await waiting();
    expect(await both(`/plans/${versions(taskId)[0]!.id}/revise`)).toEqual([202, 'planner_busy']);
    expect(turns(taskId).map((t) => t.role)).toEqual(['user', 'assistant', 'user']);

    const other = await createTask();
    expect((await post(`/tasks/${other}/stop`)).status).toBe(200);
    expect(await both(`/tasks/${other}/planner/revise`)).toEqual([202, 'planner_busy']);
    expect(turns(other)).toHaveLength(2);
  });

  it('without an agent for main: New task is refused with the reason for each, before anything is stored or sent', async () => {
    await bootWith(
      {
        local: agentMd('local', 'ollama:qwen3:8b'),
        lead: agentMd('lead', 'claude-fable-5-1', 'main'),
        broken: '---\nname: broken\n---\nNothing.\n',
        reader: agentMd('reader', 'sonnet', 'worker'),
      },
      QWEN,
    );
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    h.ollama.version = null;
    const refused = await post('/tasks', { request: REQUEST, workspaceId: addWorkspace() });
    expect(refused).toMatchObject({ status: 409, code: 'no_main_agent' });
    expect(refused.body.error.details).toEqual([
      expect.stringMatching(/^broken: /),
      expect.stringMatching(/^lead: model: Fable 5\.1 is off, because it can use paid credits\./),
      'local: ollama:qwen3:8b runs on Ollama, which does not answer.',
    ]);
    expect(h.ctx.db.select().from(tasks).all()).toEqual([]);
    expect(runner.calls).toEqual([]);

    h.ollama.version = '0.14.2';
    await createTask();
    expect(offered(messages()[0]!).agents).toEqual(['local', 'reader']);
  });

  describe('and the models that the user picked in the card', () => {
    const OPUS = 'claude-opus-5-5';
    const EARLIER = 'The user picked these models in the card of an earlier version.';
    const GONE = 'The user picked these models in the card, but they cannot run now.';
    const team = (w1: Partial<PlanWorker>, main: Partial<Plan['main']> = {}): Plan => ({ ...TEAM, main: { ...TEAM.main, ...main }, workers: [{ ...TEAM.workers[0]!, ...w1 }, TEAM.workers[1]!] });
    const latest = async (taskId: string) => (await detail(taskId)).plans[0]!;
    /** Changes the plan that waits in the card, revises it, and lets the Planner answer with `next`. Gives what the Planner got. */
    async function card(taskId: string, edited: Plan | null, next: Plan): Promise<string> {
      const { id } = versions(taskId).at(-1)!;
      if (edited) expect((await saveEdits(id, edited)).status).toBe(200);
      const before = messages().length;
      expect(await post(`/plans/${id}/revise`, { feedback: 'Shorter briefs.' })).toMatchObject({ status: 202 });
      await play(taskId, INIT, answer(next));
      await settled(taskId);
      // One message, so nothing was sent back.
      expect(messages()).toHaveLength(before + 1);
      return messages().at(-1)!;
    }

    it('a model whose switch is off is no error: nothing goes back to the Planner, and Confirm works', async () => {
      await start();
      await pick('opus', false);
      const taskId = await waiting(team({ model: 'opus' }, { model: OPUS }));
      expect(messages()).toHaveLength(1);
      expect(await latest(taskId)).toMatchObject({ version: 1, warnings: [], picks: [] });
      expect((await post(`/plans/${versions(taskId)[0]!.id}/approve`)).status).toBe(200);
    });

    it('are in every later message, each once, while the plan has them, and the newest at a row counts', async () => {
      await start();
      await pick('opus', false);
      const taskId = await waiting(TEAM);
      const first = await card(taskId, team({ model: OPUS }, { model: 'claude-haiku-5-5' }), team({ model: 'opus' }, { model: 'haiku' }));
      expect(first).toContain(`- main.model from "claude-sonnet-5-5" to "claude-haiku-5-5"\n- workers.w1.model from "claude-sonnet-5-5" to "${OPUS}"`);
      expect(first).not.toContain(EARLIER);
      expect((await latest(taskId)).picks).toEqual([{ key: 'main', model: 'claude-haiku-5-5', kept: true }, { key: 'w1', model: OPUS, kept: true }]);

      const second = await card(taskId, null, team({ model: 'opus' }, { model: 'haiku' }));
      expect(second).toContain(`${EARLIER} Keep them unless the feedback asks for something else:\n- main.model: "haiku"\n- workers.w1.model: "opus"`);

      const third = await card(taskId, team({ model: 'opus' }, { model: 'claude-sonnet-5-5' }), team({ model: 'opus' }, { model: 'sonnet' }));
      expect(third).toContain('- main.model from "haiku" to "claude-sonnet-5-5"');
      expect(third.match(/main\.model/gu)).toHaveLength(1);
      expect(third.match(/workers\.w1\.model/gu)).toHaveLength(1);
      expect((await latest(taskId)).picks).toEqual([{ key: 'main', model: 'claude-sonnet-5-5', kept: true }, { key: 'w1', model: 'opus', kept: true }]);
    });

    it('a new version with another model says so once, and the pick is over with the next revise', async () => {
      await start();
      const taskId = await waiting(TEAM);
      await card(taskId, team({ model: OPUS }), team({ model: 'haiku' }));
      // App does not put it back.
      expect(versions(taskId).at(-1)).toMatchObject({ editedJson: null, json: { workers: [{ model: 'haiku' }, {}] } });
      expect((await latest(taskId)).picks).toEqual([{ key: 'w1', model: OPUS, kept: false }]);
      const next = await card(taskId, null, team({ model: OPUS }));
      expect(next).toBe('Revise the plan.\n\nFeedback from the user:\nShorter briefs.');
      // Back by the Planner's own choice.
      expect((await latest(taskId)).picks).toEqual([]);
      const older = (await detail(taskId)).plans.slice(1);
      expect(older.map((p) => p.picks)).toEqual([[], []]);
    });

    it('one that cannot run any more: the message says why and asks for another, in its own version and in a later one', async () => {
      await start();
      await h.ctx.settings.update({ 'models.fable_included': true });
      await h.ctx.catalog.add('claude-opus-8');
      const taskId = await waiting(TEAM);
      await card(taskId, team({ model: 'claude-opus-8' }), team({ model: 'claude-opus-8' }));
      h.ctx.catalog.remove('claude-opus-8');
      const edited = team({ model: 'claude-opus-8' }, { model: 'claude-fable-5-2', budget_usd: 1 });
      expect((await saveEdits(versions(taskId).at(-1)!.id, edited)).status).toBe(200);
      await h.ctx.settings.update({ 'models.fable_included': false });
      const message = await card(taskId, null, TEAM);
      expect(message).toContain(
        `${GONE} Choose another model for each of these rows:\n- main.model: "claude-fable-5-2" is off, because it can use paid credits\n- workers.w1.model: "claude-opus-8" is not in the list of models\n\n`,
      );
      expect(message).not.toContain(EARLIER);
      expect(message).not.toContain('main.model from');
      expect(message).toContain('- main.budget_usd from 2 to 1');
      expect(await latest(taskId)).toMatchObject({ warnings: [], picks: [{ key: 'main', model: 'claude-fable-5-2', kept: false }, { key: 'w1', model: 'claude-opus-8', kept: false }] });
    });

    it('one on Ollama stays while Ollama does not answer', async () => {
      await start(QWEN);
      h.ctx.models.addOllamaModels(['qwen3:8b']);
      const local = team({ model: 'ollama:qwen3:8b' });
      const taskId = await waiting(TEAM);
      await card(taskId, local, local);
      h.ollama.version = null;
      const message = await card(taskId, null, local);
      expect(message).toContain(`${EARLIER} Keep them unless the feedback asks for something else:\n- workers.w1.model: "ollama:qwen3:8b"`);
      expect(message).not.toContain(GONE);
      expect((await latest(taskId)).warnings).toEqual([]);
    });

    it('a model of the list that cannot run goes back once, with its reason', async () => {
      await start();
      const taskId = await createTask();
      await play(taskId, INIT, answer(team({}, { model: 'claude-fable-5-2' })));
      await waitUntil(() => messages().length === 2);
      expect(messages()[1]).toContain('- main: model "claude-fable-5-2" is off, because it can use paid credits\n');
      await play(taskId, INIT, answer(team({}, { model: 'claude-fable-5-2' })));
      await settled(taskId);
      const waits = await latest(taskId);
      expect(waits.warnings).toEqual(['main: model "claude-fable-5-2" is off, because it can use paid credits']);
      const refused = await post(`/plans/${waits.id}/approve`);
      expect(refused).toMatchObject({ status: 400, code: 'plan_invalid' });
      expect(refused.body.error.details).toEqual(waits.warnings);
    });
  });
});
