import { eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { ApprovalDecision, PendingApproval, PermissionRequestParams, PermissionResult, TaskDetail, TaskListItem, WsEvent } from '@harness/shared';
import { approvals, events, permissionRules, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId, sha256Hex } from '../src/ids.ts';
import { ANTHROPIC_MODELS_URL_FOR_TEST, browser, connectRunner, fakeFetch, insertUsage, login, recordBroadcasts, startHarness, tell, usageRows, waitUntil, withEnd } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/** The session core through the public API, with a fake runner that plays the SDK's messages. */

const WITH_KEY = { config: { anthropicApiKey: 'sk-ant-test' } };

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
let sent: WsEvent[];

/** Kept for restart(). */
let resumeDelay: number | undefined;

async function boot(options: Parameters<typeof startHarness>[0] = {}, runnerOptions: FakeRunnerOptions = {}) {
  resumeDelay = options.limitResumeDelayMs;
  h = await startHarness(options);
  cookie = await login(h);
  sent = recordBroadcasts(h);
  runner = await connectRunner(h, runnerOptions);
}

/** Replaces the runner (and app, with `app`) the way a restart does. */
async function restart(options: FakeRunnerOptions & { app?: boolean } = {}) {
  if (options.app) {
    await h.close();
    h = await startHarness({ root: h.root, limitResumeDelayMs: resumeDelay });
    cookie = await login(h);
    sent = recordBroadcasts(h);
  } else {
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
  }
  runner = await connectRunner(h, options);
}

async function post(url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method: 'POST', url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
async function get<T>(url: string): Promise<T> {
  const res = await h.publicServer.inject({ method: 'GET', url: `/api${url}`, headers: { ...browser(), cookie } });
  expect(res.statusCode).toBe(200);
  return res.json() as T;
}

type Ids = { taskId: string; sessionId: string };

function addWorkspace(name = `ws-${newId().slice(-8)}`): string {
  const id = newId();
  h.ctx.db.insert(workspaces).values({ id, name }).run();
  return id;
}
async function createTask(overrides: object = {}): Promise<Ids> {
  const res = await post('/tasks', { request: 'Fix the bug', workspaceId: addWorkspace(), skipPlanner: true, agent: 'coder', ...overrides });
  expect(res.status).toBe(201);
  return res.body as Ids;
}

const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const taskStatus = (id: string) => h.ctx.db.select().from(tasks).where(eq(tasks.id, id)).get()!.status;
const stored = (id: string) => h.ctx.db.select().from(events).where(eq(events.sessionId, id)).orderBy(events.seq).all();
const ofType = (id: string, type: string) => stored(id).filter((e) => e.type === type).map((e) => e.payloadJson);
const cards = (id: string) => h.ctx.approvals.pendingForSession(id);
const rules = () => h.ctx.db.select({ agent: permissionRules.agent, rule: permissionRules.rule, decision: permissionRules.decision }).from(permissionRules).all();
const calls = (method: string) => runner.calls.filter((c) => c.method === method);
const starts = () => runner.calls.flatMap((c) => (c.method === 'session.start' ? [c.config] : []));
const messages = () => runner.calls.flatMap((c) => (c.method === 'session.send' ? [c.message] : []));

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
const ABORTED = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['x'] };
const apiError = (status: number, text: string) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: status,
  terminal_reason: 'api_error',
  result: `API Error: ${status} ${text}`,
});

/** Plays SDK messages and waits until app has handled them. */
async function play(id: string, ...list: object[]) {
  tell(runner, id, withEnd(list));
  await flush();
}
/** Everything sent before this has been handled once its answer is back: the channel keeps its order. */
async function flush() {
  await h.ctx.runner.request('auth.status', {});
  await new Promise((r) => setImmediate(r));
}

type Ask = { result: PermissionResult | null; failed: boolean };
let nextCall = 0;
async function ask(id: string, params: Partial<PermissionRequestParams> = {}): Promise<Ask> {
  const state: Ask = { result: null, failed: false };
  runner.peer
    .request('permission.request', { id, toolName: 'Bash', input: { command: 'npm test' }, toolUseId: `toolu_${++nextCall}`, ...params }, { timeoutMs: null })
    .then(
      (r) => (state.result = r),
      () => (state.failed = true),
    );
  await flush();
  return state;
}
async function answer(card: PendingApproval, decision: ApprovalDecision) {
  const res = await post(`/approvals/${card.id}`, decision);
  await flush();
  return res;
}
const tool = (decision: 'allow_once' | 'allow_always' | 'deny', message?: string): ApprovalDecision => ({ kind: 'tool', decision, ...(message && { message }) });

afterEach(() => h.dispose());

describe('creating a task', () => {
  it('stores the task, an approved plan v1 and the first message, and starts the session on the plan', async () => {
    await boot({}, { claudeMd: 'Use tabs.' });
    const workspaceId = addWorkspace('shop');
    const { taskId, sessionId } = await createTask({ workspaceId, request: `${'ก'.repeat(90)}\nsecond line` });

    const [config] = starts();
    expect(config).toMatchObject({ sessionId, auth: 'plan', model: row(sessionId).model, cwd: '/workspaces/shop', idleTimeoutMs: 600_000, permissionMode: 'acceptEdits' });
    expect(config!.env).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' });
    expect(config).not.toHaveProperty('resume');
    expect(JSON.stringify(config!.systemPrompt)).toContain('Use tabs.');
    expect(messages()).toEqual([`${'ก'.repeat(90)}\nsecond line`]);

    const detail = await get<TaskDetail>(`/tasks/${taskId}`);
    // The interim title is the first line cut at 80, as on the Planner path; a plan's title stays within 60.
    expect(detail.task).toMatchObject({ title: 'ก'.repeat(80), status: 'running', budgetCapUsd: 5 });
    expect(detail.planner).toEqual({ state: 'skipped', model: null, effort: 'xhigh', startedAt: null, lastDraft: null, costUsd: 0 });
    expect(detail.plans).toMatchObject([{ version: 1, status: 'approved', plan: { title: 'ก'.repeat(60) }, edited: null, warnings: [], message: null, costUsd: null }]);
    expect(detail.sessions).toMatchObject([{ id: sessionId, role: 'main', key: 'main', agent: 'coder', status: 'running', budgetUsd: 5, lastError: null }]);
    expect(h.ctx.db.select().from(plans).get()!.json).toMatchObject({ mode: 'single', main: { agent: 'coder', budget_usd: 5 }, workers: [] });
    expect(stored(sessionId)).toMatchObject([{ seq: 1, type: 'harness.message', payloadJson: { origin: 'user' } }]);
    expect(row(sessionId).tokenHash).toBeNull();
    expect(row(sessionId).configJson).not.toHaveProperty('env');
  });

  it('uses the gateway with a fresh token in api_key mode, and stores only its hash', async () => {
    await boot(WITH_KEY);
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    const { sessionId } = await createTask({ budgetUsd: 0.25 });
    const { env, auth } = starts()[0]!;
    expect(auth).toBe('gateway');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://app:3001');
    expect(row(sessionId)).toMatchObject({ tokenHash: sha256Hex(env.ANTHROPIC_AUTH_TOKEN!), budgetUsd: 0.25 });
    expect(JSON.stringify(row(sessionId))).not.toContain(env.ANTHROPIC_AUTH_TOKEN);
  });

  it('writes nothing when it cannot start', async () => {
    h = await startHarness();
    cookie = await login(h);
    const body = { request: 'x', workspaceId: addWorkspace(), skipPlanner: true, agent: 'coder' };
    expect(await post('/tasks', body)).toMatchObject({ status: 503, code: 'runner_offline' });
    runner = await connectRunner(h);
    expect(await post('/tasks', { ...body, workspaceId: 'nope' })).toMatchObject({ status: 404, code: 'workspace_not_found' });
    expect(await post('/tasks', { ...body, agent: 'nobody' })).toMatchObject({ status: 404, code: 'agent_not_found' });
    expect(await post('/tasks', { ...body, agent: 'researcher' })).toMatchObject({ status: 400, code: 'agent_role_mismatch' });
    expect(await post('/tasks', { ...body, request: '  ' })).toMatchObject({ status: 400, code: 'invalid_request' });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect(await post('/tasks', body)).toMatchObject({ status: 400, code: 'api_key_missing' });
    expect(h.ctx.db.select().from(tasks).all()).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it('refuses an agent without skipPlanner, and writes nothing', async () => {
    await boot();
    const workspaceId = addWorkspace();
    expect(await post('/tasks', { request: 'x', workspaceId, agent: 'coder' })).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(h.ctx.db.select().from(tasks).all()).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it('keeps the Planner effort asked for, though the Planner was skipped', async () => {
    await boot();
    const { taskId } = await createTask({ plannerEffort: 'high' });
    expect((await get<TaskDetail>(`/tasks/${taskId}`)).planner).toMatchObject({ state: 'skipped', effort: 'high' });
  });

  it('writes no task when the folder of the workspace is gone', async () => {
    const gone = () => {
      throw new RpcError(RPC_ERROR.INVALID_PARAMS, 'gone');
    };
    await boot({}, { workspaceScan: gone });
    expect(await post('/tasks', { request: 'x', workspaceId: addWorkspace(), skipPlanner: true, agent: 'coder' })).toMatchObject({ status: 404, code: 'workspace_folder_missing' });
    expect(h.ctx.db.select().from(tasks).all()).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it('keeps the task with its error when the runner refuses, and Resume sends the request again', async () => {
    let refuse = true;
    await boot({}, {
      onSession: (method) => {
        if (method === 'session.start' && refuse) throw new RpcError(RPC_ERROR.INVALID_PARAMS, 'no such folder');
      },
    });
    const { taskId, sessionId } = await createTask();
    const detail = await get<TaskDetail>(`/tasks/${taskId}`);
    expect(detail.task.status).toBe('idle');
    expect(detail.sessions[0]).toMatchObject({ status: 'error', lastError: { code: 'start_failed', message: 'no such folder' } });

    expect(await post(`/sessions/${sessionId}/resume`)).toMatchObject({ status: 502, code: 'session_start_failed' });
    expect(row(sessionId).status).toBe('error');
    refuse = false;
    expect((await post(`/sessions/${sessionId}/messages`, { text: 'And the docs' })).status).toBe(200);
    expect(messages()).toEqual(['Fix the bug\n\nAnd the docs']);
    expect(starts().at(-1)).not.toHaveProperty('resume');
    expect(row(sessionId).status).toBe('running');
  });

  it('needs a login', async () => {
    await boot();
    cookie = '';
    for (const url of ['/tasks', '/tasks/x/stop', '/sessions/x/messages', '/approvals/x']) expect((await post(url)).status).toBe(401);
  });
});

describe('a turn', () => {
  let ids: Ids;
  beforeEach(async () => {
    await boot();
    ids = await createTask();
  });

  it('stores every message except deltas, which only go to the browser', async () => {
    const delta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } };
    const assistant = { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hi' }] } };
    await play(ids.sessionId, INIT, { type: 'stream_event', event: delta }, assistant, SUCCESS);

    // Its text is the result of the round, once the turn is over (DESIGN.md "ผลของงาน").
    expect(stored(ids.sessionId).map((e) => [e.seq, e.type])).toEqual([[1, 'harness.message'], [2, 'system'], [3, 'assistant'], [4, 'result'], [5, 'harness.result']]);
    expect(sent.filter((e) => e.type === 'session.delta')).toEqual([{ type: 'session.delta', sessionId: ids.sessionId, delta }]);
    expect(sent).toContainEqual({ type: 'session.event', sessionId: ids.sessionId, seq: 3, eventType: 'assistant', payload: assistant });
    expect(row(ids.sessionId)).toMatchObject({ status: 'idle', sdkSessionId: 'sdk-1' });
    expect(taskStatus(ids.taskId)).toBe('idle');

    const page = await get<{ events: { seq: number }[]; hasMore: boolean }>(`/sessions/${ids.sessionId}/events?after=2`);
    expect(page.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(page.hasMore).toBe(false);
  });

  it('neither stores nor sends the counts of thinking tokens and whether Claude Code is at work, and keeps the other system messages', async () => {
    const thinking = (tokens: number) => ({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: tokens, estimated_tokens_delta: 50, session_id: 'sdk-1' });
    const compact = { type: 'system', subtype: 'compact_boundary', session_id: 'sdk-1' };
    const state = (now: string) => ({ type: 'system', subtype: 'session_state_changed', state: now, session_id: 'sdk-1' });
    await play(ids.sessionId, state('running'), INIT, thinking(50), thinking(100), compact, SUCCESS, state('idle'));
    expect(stored(ids.sessionId).map((e) => [e.seq, e.type])).toEqual([[1, 'harness.message'], [2, 'system'], [3, 'system'], [4, 'result']]);
    expect(ofType(ids.sessionId, 'system')).toEqual([INIT, compact]);
    expect(sent.filter((e) => e.type === 'session.event' && e.eventType === 'system')).toHaveLength(2);
    expect(row(ids.sessionId).status).toBe('idle');
  });

  it('sends the next message to the open session, also in the middle of a turn', async () => {
    await play(ids.sessionId, INIT);
    expect((await post(`/sessions/${ids.sessionId}/messages`, { text: 'Also this' })).status).toBe(200);
    await play(ids.sessionId, SUCCESS);
    expect(row(ids.sessionId).status).toBe('idle');
    // The message came too late for that turn and gets its own.
    await play(ids.sessionId, INIT);
    expect(row(ids.sessionId).status).toBe('running');
    expect(taskStatus(ids.taskId)).toBe('running');
    expect(messages()).toEqual(['Fix the bug', 'Also this']);
    expect(starts()).toHaveLength(1);
  });

  it('shows why a turn failed, and the next message continues', async () => {
    await play(ids.sessionId, INIT, { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', errors: ['Reached maximum number of turns (80)'] });
    const detail = await get<TaskDetail>(`/tasks/${ids.taskId}`);
    expect(detail.sessions[0]).toMatchObject({ status: 'error', lastError: { code: 'max_turns', message: 'Reached maximum number of turns (80)' } });
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'Go on' });
    expect(row(ids.sessionId).status).toBe('running');
    expect((await get<TaskDetail>(`/tasks/${ids.taskId}`)).sessions[0]!.lastError).toBeNull();
  });

  it('gives the rail the status of each task\'s own main session', async () => {
    const other = await createTask();
    const list = async () => Object.fromEntries((await get<{ tasks: TaskListItem[] }>('/tasks')).tasks.map((t) => [t.id, [t.status, t.line, t.plannerState]]));
    await play(ids.sessionId, INIT, apiError(529, 'Overloaded'));
    expect(await list()).toEqual({ [ids.taskId]: ['idle', { kind: 'error', goesOn: false }, 'skipped'], [other.taskId]: ['running', { kind: 'working', count: 1 }, 'skipped'] });
    await post(`/tasks/${other.taskId}/stop`);
    expect(await list()).toEqual({ [ids.taskId]: ['idle', { kind: 'error', goesOn: false }, 'skipped'], [other.taskId]: ['idle', { kind: 'interrupted', keys: ['main'] }, 'skipped'] });
  });

  it('reports a crash in the middle of a turn, and not one between turns', async () => {
    await play(ids.sessionId, INIT, SUCCESS);
    runner.peer.notify('session.ended', { id: ids.sessionId, subtype: 'success', reason: 'error', error: 'killed' });
    await flush();
    expect(row(ids.sessionId).status).toBe('idle');

    runner.live.clear();
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'More' });
    expect(starts().at(-1)!.resume).toBe('sdk-1');
    const open = await ask(ids.sessionId);
    runner.peer.notify('session.ended', { id: ids.sessionId, subtype: null, reason: 'error', error: 'exit code 1' });
    await flush();
    expect(row(ids.sessionId).status).toBe('error');
    expect(ofType(ids.sessionId, 'harness.error')).toEqual([{ code: 'session_crashed', message: 'exit code 1' }]);
    expect(cards(ids.sessionId)).toEqual([]);
    expect(open.result).toMatchObject({ behavior: 'deny' });
  });

  it('turns Claude health red when the login is refused, until a session works again', async () => {
    const claude = async () => (await h.ctx.health.check()).claude;
    expect((await claude()).state).toBe('ok');
    await play(ids.sessionId, INIT, { type: 'assistant', error: 'authentication_failed', message: {} }, { ...SUCCESS, is_error: true, result: 'Please run /login' });
    expect(await claude()).toMatchObject({ state: 'error', code: 'session_auth_failed', detail: 'Please run /login' });
    expect((await get<TaskDetail>(`/tasks/${ids.taskId}`)).sessions[0]!.lastError!.code).toBe('auth_failed');

    await post(`/sessions/${ids.sessionId}/resume`);
    await play(ids.sessionId, INIT, apiError(529, 'Overloaded'));
    expect((await claude()).code).toBe('session_auth_failed');
    await post(`/sessions/${ids.sessionId}/resume`);
    await play(ids.sessionId, INIT, SUCCESS);
    expect((await claude()).state).toBe('ok');
  });
});

it('warns in health and in the log about a tool that is not on the list, until a turn without it', async () => {
  const lines: Record<string, unknown>[] = [];
  await boot({ log: pino({ level: 'warn' }, { write: (line: string) => void lines.push(JSON.parse(line)) }) });
  const { sessionId } = await createTask();
  const claude = async () => (await h.ctx.health.check()).claude;
  const logged = () => lines.filter((l) => String(l.msg).includes('not on its list'));
  const { tools } = starts()[0]!;
  await play(sessionId, { ...INIT, tools }, SUCCESS);
  expect((await claude()).state).toBe('ok');
  expect(logged()).toEqual([]);

  const withNew = { ...INIT, tools: [...tools, 'Teleport'] };
  await play(sessionId, withNew, SUCCESS, withNew, SUCCESS);
  expect(await claude()).toMatchObject({ state: 'warn', code: 'unexpected_tools', detail: 'coder: Teleport' });
  // Every turn has an init, but the log says it once.
  expect(logged()).toMatchObject([{ session: sessionId, agent: 'coder', tools: ['Teleport'] }]);

  // The login is the more urgent problem.
  await play(sessionId, withNew, apiError(401, 'bad token'));
  expect((await claude()).code).toBe('session_auth_failed');

  await post(`/sessions/${sessionId}/resume`);
  await play(sessionId, { ...INIT, tools }, SUCCESS);
  expect((await claude()).state).toBe('ok');
});

describe('resume', () => {
  let ids: Ids;
  beforeEach(async () => {
    await boot();
    ids = await createTask();
    await play(ids.sessionId, INIT, SUCCESS);
  });

  it('reopens a session that the idle timeout closed, with the options it started with', async () => {
    runner.live.clear();
    runner.peer.notify('session.ended', { id: ids.sessionId, subtype: 'success', reason: 'idle_timeout', error: null });
    await flush();
    expect(row(ids.sessionId).status).toBe('idle');

    const coder = h.ctx.agents.get('coder')!;
    h.ctx.agents.save('coder', `${coder.content}\nA new instruction.\n`);
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'Next' });
    expect(starts()[1]).toEqual({ ...starts()[0], resume: 'sdk-1' });
    expect(messages()).toEqual(['Fix the bug', 'Next']);
  });

  it('reopens when the session closed just before the message', async () => {
    runner.live.clear();
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'Next' });
    expect(runner.calls.slice(-3).map((c) => c.method)).toEqual(['session.send', 'session.start', 'session.send']);
    expect(row(ids.sessionId).status).toBe('running');
    expect(ofType(ids.sessionId, 'harness.message')).toHaveLength(2);
  });

  it('changes nothing when the runner is away', async () => {
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect(await post(`/sessions/${ids.sessionId}/messages`, { text: 'Next' })).toMatchObject({ status: 503, code: 'runner_offline' });
    expect(row(ids.sessionId).status).toBe('idle');
    expect(ofType(ids.sessionId, 'harness.message')).toHaveLength(1);
  });

  it('has nothing to resume while the session works or is idle', async () => {
    expect(await post(`/sessions/${ids.sessionId}/resume`)).toMatchObject({ status: 409, code: 'nothing_to_resume' });
    expect(await post('/sessions/nope/resume')).toMatchObject({ status: 404, code: 'session_not_found' });
  });
});

describe('approval cards', () => {
  let ids: Ids;
  const SUGGESTED = [{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }] }];
  beforeEach(async () => {
    await boot();
    ids = await createTask();
    await play(ids.sessionId, INIT);
  });

  it('waits for the user, and allow once runs the call', async () => {
    const call = await ask(ids.sessionId, { suggestions: SUGGESTED, title: 'Run the tests', defaultToNo: true });
    expect(row(ids.sessionId).status).toBe('waiting');
    expect(taskStatus(ids.taskId)).toBe('waiting');
    const [card] = cards(ids.sessionId);
    expect(card).toMatchObject({ kind: 'tool', request: { toolName: 'Bash', title: 'Run the tests', alwaysRules: ['Bash(npm test *)'], defaultToNo: true, blockedPath: null } });
    expect(call.result).toBeNull();

    expect((await answer(card!, tool('allow_once'))).status).toBe(200);
    expect(call.result).toEqual({ behavior: 'allow' });
    expect(row(ids.sessionId).status).toBe('running');
    expect(rules()).toEqual([]);
    expect(await answer(card!, tool('deny'))).toMatchObject({ status: 409, code: 'approval_already_decided' });
  });

  it('deny tells the agent what the user said', async () => {
    const first = await ask(ids.sessionId);
    await answer(cards(ids.sessionId)[0]!, tool('deny', 'Use pnpm'));
    expect(first.result).toEqual({ behavior: 'deny', message: 'The user denied this call and said: Use pnpm' });
  });

  it('keeps waiting until every card is answered', async () => {
    await ask(ids.sessionId);
    await ask(ids.sessionId);
    const [a, b] = cards(ids.sessionId);
    await answer(a!, tool('allow_once'));
    expect(row(ids.sessionId).status).toBe('waiting');
    await answer(b!, tool('allow_once'));
    expect(row(ids.sessionId).status).toBe('running');
  });

  it.each([
    ['the suggested rule', { suggestions: SUGGESTED }, 'Bash(npm test *)', { toolName: 'Bash', ruleContent: 'npm test *' }],
    ['the exact command', { input: { command: 'node -e "f(1)"' } }, 'Bash(node -e "f\\(1\\)")', { toolName: 'Bash', ruleContent: 'node -e "f(1)"' }],
    ['the tool name', { toolName: 'mcp__docs__search', input: {} }, 'mcp__docs__search', { toolName: 'mcp__docs__search' }],
    ['the workspace for a file in it', { toolName: 'Write', input: { file_path: 'notes/a.txt', content: 'x' } }, 'Edit(./**)', { toolName: 'Edit', ruleContent: './**' }],
  ])('always stores %s for this agent, applies it to this session and to later ones', async (_name, params, rule, value) => {
    const call = await ask(ids.sessionId, params);
    expect((await answer(cards(ids.sessionId)[0]!, tool('allow_always'))).status).toBe(200);
    expect(rules()).toEqual([{ agent: 'coder', rule, decision: 'allow' }]);
    expect(call.result).toEqual({
      behavior: 'allow',
      updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [value] }],
    });
    await createTask();
    expect(starts()[1]!.allowedTools).toContain(rule);
    await createTask({ agent: 'assistant' });
    expect(starts()[2]!.allowedTools).not.toContain(rule);
  });

  describe.each([
    ['Bash with a suggestion', { suggestions: SUGGESTED }],
    ['Bash without one', {}],
    ['another tool with a suggestion', { toolName: 'WebFetch', input: { url: 'https://a.example' }, suggestions: [{ ...SUGGESTED[0], rules: [{ toolName: 'WebFetch' }] }] }],
    ['another tool without one', { toolName: 'WebFetch', input: { url: 'https://a.example' } }],
  ])('suppressAlwaysAllowRule: %s', (_name, params) => {
    it.each(['allow_once', 'deny'] as const)('refuses always and still takes %s', async (decision) => {
      const call = await ask(ids.sessionId, { ...params, suppressAlwaysAllowRule: true });
      const [card] = cards(ids.sessionId);
      expect(card).toMatchObject({ request: { alwaysRules: null } });

      expect(await answer(card!, tool('allow_always'))).toMatchObject({ status: 400, code: 'always_not_allowed' });
      expect(cards(ids.sessionId)).toEqual([card]);
      expect(rules()).toEqual([]);
      expect(call.result).toBeNull();
      expect(row(ids.sessionId).status).toBe('waiting');

      expect((await answer(card!, tool(decision))).status).toBe(200);
      expect(call.result).toMatchObject({ behavior: decision === 'deny' ? 'deny' : 'allow' });
      expect(call.result).not.toHaveProperty('updatedPermissions');
      expect(rules()).toEqual([]);
    });
  });

  it.each([
    ['a command that would turn into other rules', { input: { command: 'echo "), Write, ("' } }],
    ['a file outside the workspace', { toolName: 'Edit', input: { file_path: '/workspaces/other/a.txt', old_string: 'a', new_string: 'b' } }],
  ])('never offers always for %s', async (_name, params) => {
    await ask(ids.sessionId, params);
    const [card] = cards(ids.sessionId);
    expect(card).toMatchObject({ request: { alwaysRules: null } });
    expect(await answer(card!, tool('allow_always'))).toMatchObject({ status: 400, code: 'always_not_allowed' });
    expect(rules()).toEqual([]);
  });

  it("refuses another session's files without a card, and the session goes on", async () => {
    const call = await ask(ids.sessionId, { toolName: 'Read', input: { file_path: '/sessions/other/projects/x/a.jsonl' } });
    expect(call.result).toEqual({ behavior: 'deny', message: expect.stringContaining('other sessions') });
    expect(cards(ids.sessionId)).toEqual([]);
    expect(row(ids.sessionId).status).toBe('running');
    await ask(ids.sessionId, { toolName: 'Read', input: { file_path: `/sessions/${ids.sessionId}/.claude.json` } });
    expect(cards(ids.sessionId)).toHaveLength(1);
  });

  it('answers questions in the form the SDK reads', async () => {
    const questions = [
      { question: 'Which?', header: 'W', multiSelect: true, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
      { question: 'Name?', header: 'N', multiSelect: false, options: [{ label: 'C', description: 'c' }] },
    ];
    const call = await ask(ids.sessionId, { toolName: 'AskUserQuestion', input: { questions } });
    const [card] = cards(ids.sessionId);
    expect(card).toMatchObject({ kind: 'question', request: { questions } });

    const give = (answers: Record<string, string[]>) => answer(card!, { kind: 'question', answers });
    expect(await give({ 'Which?': ['A'] })).toMatchObject({ status: 400, code: 'invalid_answers' });
    expect(await give({ 'Which?': ['A'], 'Name?': ['C', 'D'] })).toMatchObject({ status: 400, code: 'invalid_answers' });
    expect(await give({ 'Which?': ['A'], 'Name?': ['C'], 'Other?': ['x'] })).toMatchObject({ status: 400, code: 'invalid_answers' });
    expect(await answer(card!, tool('allow_once'))).toMatchObject({ status: 400, code: 'wrong_decision_kind' });
    expect(call.result).toBeNull();

    expect((await give({ 'Which?': ['A', 'B'], 'Name?': ['my own'] })).status).toBe(200);
    expect(call.result).toEqual({ behavior: 'allow', updatedInput: { questions, answers: { 'Which?': 'A, B', 'Name?': 'my own' } } });
  });

  it('refuses questions it cannot show', async () => {
    const call = await ask(ids.sessionId, { toolName: 'AskUserQuestion', input: { questions: 'what?' } });
    expect(call.result).toMatchObject({ behavior: 'deny' });
    expect(row(ids.sessionId).status).toBe('running');
  });

  it('closes the card when the SDK cancels the call, and still answers the request', async () => {
    const call = await ask(ids.sessionId, { toolUseId: 'toolu_gone' });
    const [card] = cards(ids.sessionId);
    runner.peer.notify('permission.cancelled', { id: ids.sessionId, toolUseId: 'toolu_gone' });
    await flush();
    expect(call.result).toMatchObject({ behavior: 'deny' });
    expect(row(ids.sessionId).status).toBe('running');
    expect(ofType(ids.sessionId, 'harness.not_run')).toEqual([{ toolUseId: 'toolu_gone', toolName: 'Bash' }]);
    expect(await answer(card!, tool('allow_once'))).toMatchObject({ status: 409, code: 'approval_expired' });
  });

  it('lets the user send a message while a card waits', async () => {
    await ask(ids.sessionId);
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'By the way' });
    expect(row(ids.sessionId).status).toBe('waiting');
    expect(cards(ids.sessionId)).toHaveLength(1);
  });
});

describe('stop and done', () => {
  let ids: Ids;
  beforeEach(async () => {
    await boot();
    ids = await createTask();
    await play(ids.sessionId, INIT);
  });

  it('interrupts first and only then answers the waiting call', async () => {
    const order: string[] = [];
    const receive = runner.peer.receive.bind(runner.peer);
    runner.peer.receive = async (text) => {
      order.push((JSON.parse(text) as { method?: string }).method ?? 'answer');
      await receive(text);
    };
    const call = await ask(ids.sessionId);
    order.length = 0;
    expect((await post(`/sessions/${ids.sessionId}/interrupt`)).status).toBe(200);
    expect(order).toEqual(['session.interrupt', 'answer']);
    expect(call.result).toMatchObject({ behavior: 'deny' });
    expect(cards(ids.sessionId)).toEqual([]);
    await play(ids.sessionId, ABORTED);
    expect(row(ids.sessionId).status).toBe('interrupted');
    expect(taskStatus(ids.taskId)).toBe('idle');
    expect(await post(`/sessions/${ids.sessionId}/interrupt`)).toMatchObject({ status: 409, code: 'session_not_running' });

    await post(`/sessions/${ids.sessionId}/resume`);
    expect(messages().at(-1)).toBe('The session was interrupted. Continue where you left off. Your last Bash call was waiting for approval and did not run.');
    expect(starts()).toHaveLength(1);
  });

  it('closes the session when a queued message starts a turn after Stop', async () => {
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'queued' });
    await post(`/tasks/${ids.taskId}/stop`);
    await play(ids.sessionId, ABORTED, INIT);
    await waitUntil(() => calls('session.close').length === 1);
    await flush();
    expect(row(ids.sessionId).status).toBe('interrupted');
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'Now this' });
    expect(starts().at(-1)!.resume).toBe('sdk-1');
  });

  it('keeps a message that follows Stop at once', async () => {
    await post(`/sessions/${ids.sessionId}/interrupt`);
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'Do this instead' });
    await play(ids.sessionId, ABORTED, INIT);
    expect(row(ids.sessionId).status).toBe('running');
    expect(calls('session.close')).toEqual([]);
  });

  it('stops without a runner, and tells it when it is back', async () => {
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect((await post(`/tasks/${ids.taskId}/stop`)).status).toBe(200);
    expect(row(ids.sessionId).status).toBe('interrupted');
    runner = await connectRunner(h, { liveSessionIds: [ids.sessionId] });
    const late = await ask(ids.sessionId);
    expect(late.result).toMatchObject({ behavior: 'deny', interrupt: true });
    await waitUntil(() => calls('session.close').length === 1);
  });

  it('closes a task that has stopped, and a message opens it again', async () => {
    expect(await post(`/tasks/${ids.taskId}/done`)).toMatchObject({ status: 409, code: 'task_active' });
    expect(await post('/tasks/nope/done')).toMatchObject({ status: 404, code: 'task_not_found' });
    await play(ids.sessionId, SUCCESS);
    expect((await post(`/tasks/${ids.taskId}/done`)).status).toBe(200);
    expect([taskStatus(ids.taskId), row(ids.sessionId).status]).toEqual(['done', 'done']);
    await waitUntil(() => runner.live.size === 0);
    await flush();
    expect(taskStatus(ids.taskId)).toBe('done');
    await post(`/sessions/${ids.sessionId}/messages`, { text: 'One more thing' });
    expect([taskStatus(ids.taskId), row(ids.sessionId).status]).toEqual(['running', 'running']);
  });
});

describe('restarts', () => {
  let ids: Ids;
  beforeEach(async () => {
    await boot();
    ids = await createTask();
    await play(ids.sessionId, INIT);
  });

  it.each([true, false])('expires a pending approval when the session is gone (app restarts too: %s)', async (app) => {
    await ask(ids.sessionId);
    const [card] = cards(ids.sessionId);
    await restart({ app });

    expect([row(ids.sessionId).status, taskStatus(ids.taskId)]).toEqual(['interrupted', 'idle']);
    expect(await answer(card!, tool('allow_once'))).toMatchObject({ status: 409, code: 'approval_expired' });
    expect(ofType(ids.sessionId, 'harness.not_run')).toMatchObject([{ toolName: 'Bash' }]);

    expect((await post(`/sessions/${ids.sessionId}/resume`)).status).toBe(200);
    expect(starts()).toMatchObject([{ sessionId: ids.sessionId, resume: 'sdk-1' }]);
    expect(messages()).toEqual(['The session was interrupted. Continue where you left off. Your last Bash call was waiting for approval and did not run.']);
    expect(ofType(ids.sessionId, 'harness.message').at(-1)).toMatchObject({ origin: 'harness' });

    // The session knows about that call now.
    await restart();
    await post(`/sessions/${ids.sessionId}/resume`);
    expect(messages()).toEqual(['The session was interrupted. Continue where you left off.']);
  });

  it('keeps the card when only app restarts: the runner asks again about the same call', async () => {
    const params = { toolUseId: 'toolu_same' };
    await ask(ids.sessionId, params);
    const [card] = cards(ids.sessionId);
    await restart({ app: true, liveSessionIds: [ids.sessionId], turns: { inTurn: [ids.sessionId] } });
    expect(row(ids.sessionId).status).toBe('waiting');
    // Connected, but the call has not been asked about again.
    expect(await answer(card!, tool('allow_once'))).toMatchObject({ status: 409, code: 'runner_offline' });

    const again = await ask(ids.sessionId, params);
    expect(cards(ids.sessionId)).toEqual([card]);
    expect((await answer(card!, tool('allow_once'))).status).toBe(200);
    expect(again.result).toEqual({ behavior: 'allow' });
    expect(calls('session.close')).toEqual([]);
  });

  it('keeps the card while the runner is away', async () => {
    await ask(ids.sessionId);
    const [card] = cards(ids.sessionId);
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect((await post(`/approvals/${card!.id}`, tool('allow_once')))).toMatchObject({ status: 409, code: 'runner_offline' });
    expect(cards(ids.sessionId)).toEqual([card]);
  });

  it('repeats an answer that was lost with the connection, for the same input only', async () => {
    const params = { toolUseId: 'toolu_lost' };
    await ask(ids.sessionId, params);
    await answer(cards(ids.sessionId)[0]!, tool('allow_once'));
    await restart({ liveSessionIds: [ids.sessionId], turns: { inTurn: [ids.sessionId] } });
    expect((await ask(ids.sessionId, params)).result).toEqual({ behavior: 'allow' });
    expect(cards(ids.sessionId)).toEqual([]);
    expect((await ask(ids.sessionId, { ...params, input: { command: 'rm -rf .' } })).result).toBeNull();
    expect(cards(ids.sessionId)).toHaveLength(1);
  });

  it('keeps a budget card, which needs no open session', async () => {
    h.ctx.budget.raiseCard(ids.sessionId, [{ scope: 'session', capUsd: 1, usedUsd: 1.1 }]);
    const [card] = cards(ids.sessionId);
    await restart({ app: true });
    expect(row(ids.sessionId).status).toBe('waiting');
    expect(cards(ids.sessionId)).toEqual([card]);
  });

  it('leaves idle sessions alone and closes sessions nobody expects', async () => {
    await play(ids.sessionId, SUCCESS);
    await restart({ liveSessionIds: ['unknown'] });
    await waitUntil(() => runner.live.size === 0);
    expect(runner.calls).toEqual([{ method: 'session.close', id: 'unknown' }]);
    expect(row(ids.sessionId).status).toBe('idle');
  });

  it('reads the result of a turn that ended while app was away', async () => {
    await restart({ app: true, liveSessionIds: [ids.sessionId] });
    await play(ids.sessionId, SUCCESS);
    runner.peer.notify('session.ended', { id: ids.sessionId, subtype: 'success', reason: 'idle_timeout', error: null });
    await flush();
    expect(row(ids.sessionId).status).toBe('idle');
  });
});

describe('auth mode changes', () => {
  it('works out auth again on resume and keeps the rest of the snapshot', async () => {
    const fetch = fakeFetch({ version: null, models: [], calls: [] }, { [ANTHROPIC_MODELS_URL_FOR_TEST]: () => Response.json({ data: [] }) });
    await boot({ ...WITH_KEY, fetch });
    const { sessionId } = await createTask();
    await play(sessionId, INIT, SUCCESS);
    const [first] = starts();

    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    await post(`/sessions/${sessionId}/messages`, { text: 'On the API' });
    expect(runner.calls.slice(-3).map((c) => c.method)).toEqual(['session.close', 'session.start', 'session.send']);
    const second = starts()[1]!;
    const token = second.env.ANTHROPIC_AUTH_TOKEN!;
    expect(second).toEqual({ ...first, auth: 'gateway', resume: 'sdk-1', env: { ...first!.env, ANTHROPIC_BASE_URL: 'http://app:3001', ANTHROPIC_AUTH_TOKEN: token } });
    expect(row(sessionId)).toMatchObject({ status: 'running', tokenHash: sha256Hex(token), configJson: { auth: 'gateway' } });
    await play(sessionId, INIT);

    // The gateway refuses the next request, and the session says why.
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    const refused = await h.internalServer.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(refused.statusCode).toBe(403);
    await play(sessionId, { type: 'assistant', error: 'authentication_failed', message: {} }, apiError(403, 'refused'));
    expect(ofType(sessionId, 'harness.error')).toMatchObject([{ code: 'auth_mode_changed' }]);
    expect((await h.ctx.health.check()).claude.state).toBe('ok');
    // Nor is the API key to blame.
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect((await h.ctx.health.check()).claude).toMatchObject({ mode: 'api_key', state: 'ok' });
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });

    await post(`/sessions/${sessionId}/resume`);
    expect(starts()[2]).toEqual({ ...first, resume: 'sdk-1' });
    expect(row(sessionId)).toMatchObject({ status: 'running', tokenHash: null, configJson: { auth: 'plan' } });
  });

  it('a refused API key turns the session and Claude health red, and only in api_key mode', async () => {
    const fetch = fakeFetch({ version: null, models: [], calls: [] }, { [ANTHROPIC_MODELS_URL_FOR_TEST]: () => Response.json({ data: [] }) });
    await boot({ ...WITH_KEY, fetch });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    const { sessionId } = await createTask();
    await play(sessionId, INIT, { type: 'assistant', error: 'authentication_failed', message: {} }, apiError(401, 'invalid x-api-key'));
    expect(row(sessionId).status).toBe('error');
    expect(ofType(sessionId, 'harness.error')).toMatchObject([{ code: 'auth_failed' }]);
    expect((await h.ctx.health.check()).claude).toMatchObject({ mode: 'api_key', state: 'error', code: 'session_auth_failed' });
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    expect((await h.ctx.health.check()).claude.state).toBe('ok');
  });

  it('changes nothing when there is no API key', async () => {
    await boot();
    const { sessionId } = await createTask();
    await play(sessionId, INIT);
    await post(`/sessions/${sessionId}/interrupt`);
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect(await post(`/sessions/${sessionId}/resume`)).toMatchObject({ status: 400, code: 'api_key_missing' });
    expect(row(sessionId).status).toBe('interrupted');
    expect(calls('session.close')).toEqual([]);
    expect(ofType(sessionId, 'harness.message')).toHaveLength(1);
  });

  it('lets a turn on the plan finish there', async () => {
    await boot(WITH_KEY);
    const { sessionId } = await createTask();
    await play(sessionId, INIT);
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    await post(`/sessions/${sessionId}/messages`, { text: 'Part of this turn' });
    expect(starts()).toHaveLength(1);
    await play(sessionId, SUCCESS);
    await post(`/sessions/${sessionId}/messages`, { text: 'A new turn' });
    expect(starts()[1]!.auth).toBe('gateway');
  });
});

describe('budget cards', () => {
  let ids: Ids;
  let token: string;
  beforeEach(async () => {
    await boot(WITH_KEY);
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    ids = await createTask({ budgetUsd: 1 });
    token = starts()[0]!.env.ANTHROPIC_AUTH_TOKEN!;
    await play(ids.sessionId, INIT);
    insertUsage(h, { ...ids, costUsd: 1.2 });
    const res = await h.internalServer.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${token}` }, payload: {} });
    await play(ids.sessionId, apiError(400, res.json().error.message));
  });

  it('wait through the failed turn, and "add" raises the caps and continues', async () => {
    expect(row(ids.sessionId).status).toBe('waiting');
    expect(ofType(ids.sessionId, 'harness.error')).toEqual([]);
    const [card] = cards(ids.sessionId);
    expect((await answer(card!, { kind: 'budget', decision: 'add', amountUsd: 1 })).status).toBe(200);
    expect(messages().at(-1)).toBe('Budget raised. Continue where you left off.');
    expect(row(ids.sessionId)).toMatchObject({ status: 'running', budgetUsd: 2 });
    expect(h.ctx.db.select().from(tasks).get()!.budgetCapUsd).toBe(2);
  });

  it('keep the card and the caps when the runner is away', async () => {
    const [card] = cards(ids.sessionId);
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect(await post(`/approvals/${card!.id}`, { kind: 'budget', decision: 'add', amountUsd: 1 })).toMatchObject({ status: 409, code: 'runner_offline' });
    expect(cards(ids.sessionId)).toEqual([card]);
    expect(row(ids.sessionId)).toMatchObject({ status: 'waiting', budgetUsd: 1 });
  });

  it('"stop" interrupts', async () => {
    await answer(cards(ids.sessionId)[0]!, { kind: 'budget', decision: 'stop' });
    expect([row(ids.sessionId).status, taskStatus(ids.taskId)]).toEqual(['interrupted', 'idle']);
    expect(h.ctx.db.select().from(approvals).get()!.decisionJson).toEqual({ kind: 'budget', decision: 'stop' });
  });

  it.each(['messages', 'resume'])('close on %s, and the gateway checks again', async (action) => {
    const [card] = cards(ids.sessionId);
    expect((await post(`/sessions/${ids.sessionId}/${action}`, action === 'messages' ? { text: 'Go' } : {})).status).toBe(200);
    expect(cards(ids.sessionId)).toEqual([]);
    expect(row(ids.sessionId).status).toBe('running');
    await h.internalServer.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(cards(ids.sessionId)).toHaveLength(1);
    expect(cards(ids.sessionId)[0]!.id).not.toBe(card!.id);
  });
});

const USAGE = { input_tokens: 1_000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const apiMessage = (id: string) => ({ id, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Hi' }], usage: USAGE });
const stream = (event: object) => ({ type: 'stream_event', event });
const assistantPart = (id: string) => ({ type: 'assistant', message: apiMessage(id) });
/** What the SDK sends for one API message that costs $0.002 + $0.01 per 1,000 output tokens. */
const wholeMessage = (id: string, output = 1_000) => [
  stream({ type: 'message_start', message: apiMessage(id) }),
  assistantPart(id),
  assistantPart(id),
  stream({ type: 'message_delta', usage: { ...USAGE, output_tokens: output } }),
  stream({ type: 'message_stop' }),
];

describe('the subscription ledger', () => {
  it('has one row per API message, priced at API rates, that does not count as money spent', async () => {
    await boot();
    const ids = await createTask();
    await play(ids.sessionId, INIT, ...wholeMessage('m1'), ...wholeMessage('m2', 2_000), SUCCESS);
    expect(usageRows(h)).toMatchObject([
      { ...ids, source: 'sdk', provider: 'anthropic', model: 'claude-sonnet-5-5', input: 1_000, output: 1_000, costUsd: expect.closeTo(0.012, 10) },
      { ...ids, source: 'sdk', output: 2_000, costUsd: expect.closeTo(0.022, 10) },
    ]);
    expect((await get<TaskDetail>(`/tasks/${ids.taskId}`)).costUsd).toBeCloseTo(0.034, 10);
    expect(h.ctx.usage.dayTotal()).toBe(0);
    expect(sent).toContainEqual({ type: 'usage.updated', taskId: ids.taskId });
  });

  it('keeps the row when the connection breaks in the middle of a message', async () => {
    await boot();
    const ids = await createTask();
    await play(ids.sessionId, INIT, stream({ type: 'message_start', message: apiMessage('m1') }));
    await restart({ liveSessionIds: [ids.sessionId] });
    await play(ids.sessionId, assistantPart('m1'), ...wholeMessage('m2'));
    expect(usageRows(h).map((r) => r.output)).toEqual([1, 1_000]);
  });

  it('leaves gateway sessions to the gateway', async () => {
    await boot(WITH_KEY);
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    const { sessionId } = await createTask({ budgetUsd: 0.001 });
    await play(sessionId, INIT, ...wholeMessage('m1'), { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } });
    expect(usageRows(h)).toEqual([]);
    expect(cards(sessionId)).toEqual([]);
    expect(h.ctx.usage.summary().planLimits).toEqual([]);
  });
});

describe('caps on the plan', () => {
  it('interrupt once and show one card, and "add" continues', async () => {
    await boot();
    const ids = await createTask({ budgetUsd: 0.005 });
    await play(ids.sessionId, INIT, ...wholeMessage('m1').slice(0, 3));
    expect(calls('session.interrupt')).toEqual([]);
    await play(ids.sessionId, ...wholeMessage('m1').slice(3), assistantPart('m1'), ABORTED);

    expect(calls('session.interrupt')).toHaveLength(1);
    const [card, ...others] = cards(ids.sessionId);
    expect(others).toEqual([]);
    const used = expect.closeTo(0.012, 10);
    expect(card).toMatchObject({ kind: 'budget', request: { exceeded: [{ scope: 'session', capUsd: 0.005, usedUsd: used }, { scope: 'task', capUsd: 0.005, usedUsd: used }] } });
    expect([row(ids.sessionId).status, taskStatus(ids.taskId)]).toEqual(['waiting', 'waiting']);

    expect((await answer(card!, { kind: 'budget', decision: 'add', amountUsd: 1 })).status).toBe(200);
    expect(messages().at(-1)).toBe('Budget raised. Continue where you left off.');
    await play(ids.sessionId, INIT, ...wholeMessage('m2'), SUCCESS);
    expect(row(ids.sessionId)).toMatchObject({ status: 'idle', budgetUsd: 1.005 });
    expect(calls('session.interrupt')).toHaveLength(1);
  });

  it('check again in the next turn when the user goes on without raising them', async () => {
    await boot();
    const { sessionId } = await createTask({ budgetUsd: 0.005 });
    await play(sessionId, INIT, ...wholeMessage('m1'), ABORTED);
    await post(`/sessions/${sessionId}/messages`, { text: 'Go on' });
    expect(cards(sessionId)).toEqual([]);
    await play(sessionId, INIT, ...wholeMessage('m2'), ABORTED);
    expect(cards(sessionId)).toHaveLength(1);
    expect(calls('session.interrupt')).toHaveLength(2);
  });

  it('close the approval card of a call that will not run', async () => {
    await boot();
    const { sessionId } = await createTask({ budgetUsd: 0.005 });
    await play(sessionId, INIT, ...wholeMessage('m1').slice(0, 3));
    const call = await ask(sessionId);
    await play(sessionId, ...wholeMessage('m1').slice(3));
    expect(call.result).toMatchObject({ behavior: 'deny' });
    expect(cards(sessionId).map((c) => c.kind)).toEqual(['budget']);
  });

  it('interrupt again when the connection broke before the runner knew', async () => {
    await boot({}, { onSession: async (method) => (method === 'session.interrupt' ? new Promise(() => {}) : undefined) });
    const { sessionId } = await createTask({ budgetUsd: 0.005 });
    await play(sessionId, INIT, ...wholeMessage('m1'));
    await restart({ liveSessionIds: [sessionId] });
    await play(sessionId, ...wholeMessage('m2'));
    expect(calls('session.interrupt')).toHaveLength(1);
    expect(cards(sessionId)).toHaveLength(1);
  });

  it('do not include the daily cap, also when the setting changes during the turn', async () => {
    await boot(WITH_KEY);
    const ids = await createTask();
    insertUsage(h, { ...(await createTask()), costUsd: 50 });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    await play(ids.sessionId, INIT, ...wholeMessage('m1'));
    expect(cards(ids.sessionId)).toEqual([]);
  });
});

describe('plan limits', () => {
  const HOUR = 3_600;
  const inSeconds = (s: number) => Math.round(Date.now() / 1000) + s;
  const limit = (status: string, resetsAt: number, extra: object = {}) => ({ type: 'rate_limit_event', rate_limit_info: { status, rateLimitType: 'five_hour', resetsAt, ...extra } });
  const REFUSED = [{ type: 'assistant', error: 'rate_limit', message: { id: 'e', model: '<synthetic>', usage: {} } }, apiError(429, "You've hit your 5-hour limit")];
  const RESET_MESSAGE = 'The plan usage limit has reset. Continue where you left off.';
  const soon = { limitResumeDelayMs: 20 };

  it('a refused call makes the session limited until the reset', async () => {
    await boot();
    const ids = await createTask();
    const resetsAt = inSeconds(HOUR);
    await play(ids.sessionId, INIT, limit('rejected', resetsAt), ...REFUSED);
    expect([row(ids.sessionId).status, taskStatus(ids.taskId)]).toEqual(['limited', 'running']);
    expect((await get<TaskDetail>(`/tasks/${ids.taskId}`)).sessions[0]).toMatchObject({ lastError: null, limit: { window: 'five_hour', resetsAt: resetsAt * 1000, extraUsage: false } });
    expect(usageRows(h)).toEqual([]);
    expect(calls('session.interrupt')).toEqual([]);

    // Too early: Claude Code refuses again, this time without another rate_limit_event.
    await post(`/sessions/${ids.sessionId}/resume`);
    expect(messages().at(-1)).toBe('The session was interrupted. Continue where you left off.');
    await play(ids.sessionId, INIT, ...REFUSED);
    expect(row(ids.sessionId).status).toBe('limited');
    expect((await post(`/sessions/${ids.sessionId}/interrupt`)).status).toBe(200);
    expect(row(ids.sessionId).status).toBe('interrupted');
  });

  it('continues by itself after the reset', async () => {
    await boot(soon);
    const { sessionId } = await createTask();
    await play(sessionId, INIT, limit('rejected', inSeconds(-1)), ...REFUSED);
    await waitUntil(() => messages().length === 2);
    await flush();
    expect(messages()[1]).toBe(RESET_MESSAGE);
    await play(sessionId, INIT, ...wholeMessage('m1'), limit('allowed', inSeconds(5 * HOUR)), SUCCESS);
    expect(row(sessionId).status).toBe('idle');
    // That limit is over: another failure is an ordinary one.
    await post(`/sessions/${sessionId}/messages`, { text: 'More' });
    await play(sessionId, INIT, apiError(429, 'Too many requests'));
    expect(row(sessionId).status).toBe('error');
  });

  it.each([true, false])('continues after a restart too (app restarts: %s)', async (app) => {
    await boot(soon);
    const { sessionId } = await createTask();
    await play(sessionId, INIT, limit('rejected', inSeconds(1)), ...REFUSED);
    runner.live.clear();
    await restart({ app });
    expect(row(sessionId).status).toBe('limited');
    await waitUntil(() => messages().length === 1, 3000);
    expect(starts()[0]!.resume).toBe('sdk-1');
    expect(messages()).toEqual([RESET_MESSAGE]);
  });

  it('waits for the user when auto-resume is off, when Claude now uses the API key, or when the session was stopped', async () => {
    await boot({ ...WITH_KEY, ...soon });
    const reach = async () => {
      const ids = await createTask();
      await play(ids.sessionId, INIT, limit('rejected', inSeconds(-1)), ...REFUSED);
      return ids.sessionId;
    };
    const quiet = async () => {
      const before = messages().length;
      await new Promise((r) => setTimeout(r, 80));
      expect(messages()).toHaveLength(before);
    };
    await h.ctx.settings.update({ 'limits.auto_resume': false });
    const first = await reach();
    await quiet();
    expect(row(first).status).toBe('limited');
    await post(`/sessions/${first}/resume`);
    expect(messages().at(-1)).toBe(RESET_MESSAGE);

    await h.ctx.settings.update({ 'limits.auto_resume': true });
    const second = await reach();
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    await quiet();
    expect(row(second).status).toBe('limited');

    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    const third = await reach();
    await post(`/sessions/${third}/interrupt`);
    await quiet();
    expect(row(third).status).toBe('interrupted');
  });

  it('shows why a session could not continue by itself', async () => {
    let refuse = false;
    await boot(soon, {
      onSession: (method) => {
        if (method === 'session.send' && refuse) throw new RpcError(RPC_ERROR.INVALID_PARAMS, 'no such folder');
      },
    });
    const { sessionId } = await createTask();
    refuse = true;
    await play(sessionId, INIT, limit('rejected', inSeconds(-1)), ...REFUSED);
    await waitUntil(() => row(sessionId).status === 'error');
    expect(ofType(sessionId, 'harness.error')).toEqual([{ code: 'start_failed', message: 'no such folder' }]);
  });

  describe('with extra usage turned on, where Claude Code goes on and spends credit', () => {
    const PAID = { isUsingOverage: true, overageStatus: 'allowed' };
    let id: string;
    beforeEach(async () => {
      await boot();
      id = (await createTask()).sessionId;
      await play(id, INIT, ...wholeMessage('m1'), limit('rejected', inSeconds(HOUR), PAID));
    });

    it('interrupts the turn, and the session is limited', async () => {
      expect(calls('session.interrupt')).toHaveLength(1);
      await play(id, ABORTED);
      expect(row(id).status).toBe('limited');
      expect(ofType(id, 'harness.limited')).toMatchObject([{ window: 'five_hour', extraUsage: true }]);
      // A queued message gets no turn of its own.
      await play(id, INIT);
      await waitUntil(() => calls('session.close').length === 1);
      await flush();
      expect(row(id).status).toBe('limited');
    });

    it('leaves a turn that was already finished idle, and opens a new process for the next message', async () => {
      await play(id, SUCCESS);
      expect(row(id).status).toBe('idle');
      await post(`/sessions/${id}/messages`, { text: 'Next' });
      // The old process would not report the extra usage again.
      expect(runner.calls.slice(-3).map((c) => c.method)).toEqual(['session.close', 'session.start', 'session.send']);
    });
  });
});

describe('gateway tokens (DESIGN.md "อายุของ token")', () => {
  const COUNT_TOKENS_URL = `${ANTHROPIC_MODELS_URL_FOR_TEST.split('/v1/')[0]}/v1/messages/count_tokens`;
  const apiFetch = () =>
    fakeFetch(
      { version: null, models: [], calls: [] },
      { [ANTHROPIC_MODELS_URL_FOR_TEST]: () => Response.json({ data: [] }), [COUNT_TOKENS_URL]: () => Response.json({ input_tokens: 1 }) },
    );
  const lines: { msg: string; level: number; sessionId?: string; taskId?: string; reason?: string }[] = [];
  /** At each session.start: the hash app has stored, and the hash of the token the process gets. */
  let atStart: { stored: string | null; given: string | null }[];
  const onSession: FakeRunnerOptions['onSession'] = (method, id) => {
    if (method !== 'session.start') return;
    const token = starts().at(-1)!.env.ANTHROPIC_AUTH_TOKEN;
    atStart.push({ stored: row(id).tokenHash, given: token ? sha256Hex(token) : null });
  };
  /** A call on the token, as Claude Code makes it. */
  async function gateway(token: string) {
    const res = await h.internalServer.inject({ method: 'POST', url: '/v1/messages/count_tokens', headers: { authorization: `Bearer ${token}` }, payload: { model: 'x', messages: [] } });
    return { status: res.statusCode, retry: res.headers['x-should-retry'], type: (res.json() as { error?: { type: string } }).error?.type };
  }
  const tokenOf = (n: number) => starts()[n]!.env.ANTHROPIC_AUTH_TOKEN!;
  /** Every start stored the hash of its own token before session.start, and no two tokens are the same. */
  function expectFreshTokens(count: number) {
    expect(atStart).toHaveLength(count);
    for (const { stored, given } of atStart) expect(stored).toBe(given);
    const given = atStart.map((s) => s.given).filter((g) => g !== null);
    expect(new Set(given).size).toBe(given.length);
  }

  async function bootApiKey(runnerOptions: FakeRunnerOptions = {}) {
    lines.length = 0;
    atStart = [];
    await boot({ ...WITH_KEY, fetch: apiFetch(), log: pino({ level: 'warn' }, { write: (line: string) => void lines.push(JSON.parse(line)) }) }, { onSession, ...runnerOptions });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
  }

  it('works while the session works, waits for a card or is idle, and not after Stop', async () => {
    await bootApiKey();
    const { sessionId, taskId } = await createTask();
    const token = tokenOf(0);
    expect(await gateway(token)).toMatchObject({ status: 200 });
    await play(sessionId, INIT);
    await ask(sessionId);
    expect(row(sessionId).status).toBe('waiting');
    expect(await gateway(token)).toMatchObject({ status: 200 });
    await answer(cards(sessionId)[0]!, tool('allow_once'));
    await play(sessionId, SUCCESS);
    expect(row(sessionId).status).toBe('idle');
    expect(await gateway(token)).toMatchObject({ status: 200 });

    // Stop: the process may still be open and finishing its call.
    await post(`/sessions/${sessionId}/messages`, { text: 'More' });
    await post(`/tasks/${taskId}/stop`);
    expect(row(sessionId).status).toBe('interrupted');
    expect(row(sessionId).tokenHash).toBe(sha256Hex(token));
    expect(await gateway(token)).toEqual({ status: 403, retry: 'false', type: 'permission_error' });
    expect(lines.filter((l) => l.msg === 'gateway: refused a known token')).toMatchObject([{ sessionId, taskId, reason: 'The session is interrupted, so the harness gateway does not serve it.' }]);
    // What Claude Code then reports is no login failure: Claude's health stays green.
    await play(sessionId, { ...apiError(403, 'The session is interrupted'), terminal_reason: 'api_error' });
    expect((await h.ctx.health.check()).claude.state).toBe('ok');
  });

  it('is cleared when the process ends, whatever the reason, and is then unknown', async () => {
    await bootApiKey();
    for (const reason of ['idle_timeout', 'closed', 'error', 'exited'] as const) {
      const { sessionId } = await createTask();
      const token = starts().at(-1)!.env.ANTHROPIC_AUTH_TOKEN!;
      await play(sessionId, INIT, SUCCESS);
      runner.live.delete(sessionId);
      runner.peer.notify('session.ended', { id: sessionId, subtype: 'success', reason, error: null });
      await flush();
      expect(row(sessionId).tokenHash, reason).toBeNull();
      expect(await gateway(token), reason).toEqual({ status: 401, retry: 'false', type: 'authentication_error' });
    }
    // An unknown token is never logged as a refusal of a known one.
    expect(lines.filter((l) => l.msg === 'gateway: refused a known token')).toEqual([]);
  });

  it('is cleared at hello for a session the runner does not list, and kept for one it lists', async () => {
    await bootApiKey();
    const gone = await createTask();
    const kept = await createTask();
    const [goneToken, keptToken] = [tokenOf(0), tokenOf(1)];
    await play(gone.sessionId, INIT, SUCCESS);
    await play(kept.sessionId, INIT, SUCCESS);
    await restart({ onSession, liveSessionIds: [kept.sessionId] });
    expect(row(gone.sessionId).tokenHash).toBeNull();
    expect(await gateway(goneToken)).toMatchObject({ status: 401 });
    expect(row(kept.sessionId).tokenHash).toBe(sha256Hex(keptToken));
    expect(await gateway(keptToken)).toMatchObject({ status: 200 });
  });

  it('is cleared when the runner refuses to start the process', async () => {
    await bootApiKey({ onSession: (method) => { if (method === 'session.start') throw new RpcError(RPC_ERROR.INTERNAL_ERROR, 'no'); } });
    const { sessionId } = await createTask();
    expect(row(sessionId)).toMatchObject({ status: 'error', tokenHash: null });
  });

  it('logs the subscription-mode refusal of a known token too', async () => {
    await bootApiKey();
    const { sessionId, taskId } = await createTask();
    await play(sessionId, INIT);
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    expect(await gateway(tokenOf(0))).toEqual({ status: 403, retry: 'false', type: 'permission_error' });
    expect(lines.filter((l) => l.msg === 'gateway: refused a known token')).toMatchObject([{ sessionId, taskId, reason: expect.stringContaining('subscription') }]);
  });

  describe('a fresh token, stored before session.start, on every path that opens a process', () => {
    it('the first start', async () => {
      await bootApiKey();
      await createTask();
      expectFreshTokens(1);
      expect(await gateway(tokenOf(0))).toMatchObject({ status: 200 });
    });

    it('a message after the idle timeout', async () => {
      await bootApiKey();
      const { sessionId } = await createTask();
      await play(sessionId, INIT, SUCCESS);
      runner.live.delete(sessionId);
      runner.peer.notify('session.ended', { id: sessionId, subtype: 'success', reason: 'idle_timeout', error: null });
      await flush();
      await post(`/sessions/${sessionId}/messages`, { text: 'Next' });
      expectFreshTokens(2);
      expect(await gateway(tokenOf(0))).toMatchObject({ status: 401 });
      expect(await gateway(tokenOf(1))).toMatchObject({ status: 200 });
    });

    it('a message just after the process closed, before app heard of it', async () => {
      // The runner opens the new process once the old one has ended, and reports that end first.
      const reportEnd: FakeRunnerOptions['onSession'] = (method, id) => {
        onSession(method, id);
        if (method === 'session.start' && atStart.length === 2) runner.peer.notify('session.ended', { id, subtype: 'success', reason: 'idle_timeout', error: null });
      };
      await bootApiKey({ onSession: reportEnd });
      const { sessionId } = await createTask();
      await play(sessionId, INIT, SUCCESS);
      runner.live.delete(sessionId);
      await post(`/sessions/${sessionId}/messages`, { text: 'Next' });
      await flush();
      expect(runner.calls.slice(-3).map((c) => c.method)).toEqual(['session.send', 'session.start', 'session.send']);
      expectFreshTokens(2);
      expect(await gateway(tokenOf(1))).toMatchObject({ status: 200 });
    });

    it('Resume', async () => {
      await bootApiKey();
      const { sessionId } = await createTask();
      await play(sessionId, INIT);
      runner.live.delete(sessionId);
      runner.peer.notify('session.ended', { id: sessionId, subtype: null, reason: 'error', error: 'exit code 1' });
      await flush();
      expect(row(sessionId).status).toBe('error');
      expect((await post(`/sessions/${sessionId}/resume`)).status).toBe(200);
      expectFreshTokens(2);
      expect(await gateway(tokenOf(1))).toMatchObject({ status: 200 });
    });

    it('reopening after the auth mode changed', async () => {
      atStart = [];
      await boot({ ...WITH_KEY, fetch: apiFetch() }, { onSession });
      const { sessionId } = await createTask();
      await play(sessionId, INIT, SUCCESS);
      await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
      await post(`/sessions/${sessionId}/messages`, { text: 'On the API' });
      await play(sessionId, INIT, SUCCESS);
      // And back: the plan process gets no token, and the old one is gone.
      await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
      await post(`/sessions/${sessionId}/messages`, { text: 'On the plan' });
      expectFreshTokens(3);
      expect(atStart.map((s) => s.given === null)).toEqual([true, false, true]);
      expect(await gateway(tokenOf(1))).toMatchObject({ status: 401 });
    });

    it('continuing by itself after a limit reset, on the plan, so with no token', async () => {
      atStart = [];
      await boot({ limitResumeDelayMs: 20 }, { onSession });
      const { sessionId } = await createTask();
      const resetsAt = Math.round(Date.now() / 1000) + 1;
      await play(
        sessionId,
        INIT,
        { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } },
        { type: 'assistant', error: 'rate_limit', message: { id: 'e', model: '<synthetic>', usage: {} } },
        apiError(429, "You've hit your 5-hour limit"),
      );
      runner.live.clear();
      await restart({ onSession });
      await waitUntil(() => atStart.length === 2, 3000);
      expectFreshTokens(2);
      expect(atStart[1]).toEqual({ stored: null, given: null });
    });
  });
});

describe('auto-accept', () => {
  async function setAutoAccept(id: string, enabled: unknown) {
    const res = await h.publicServer.inject({ method: 'PUT', url: `/api/sessions/${id}/auto-accept`, headers: { ...browser(), cookie }, payload: { enabled } });
    await flush();
    return { status: res.statusCode, code: res.json().error?.code as string | undefined, message: res.json().error?.message as string | undefined };
  }
  const modes = () => runner.calls.flatMap((c) => (c.method === 'session.setPermissionMode' ? [c.mode] : []));
  const changes = (id: string) => ofType(id, 'harness.auto_accept');
  const inMode = (permissionMode: string) => ({ ...INIT, permissionMode });
  const inStatus = (permissionMode: string) => ({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: 'sdk-1' });
  const dto = async (taskId: string) => (await get<TaskDetail>(`/tasks/${taskId}`)).sessions[0]!;
  const REFUSED = 'Cannot set permission mode to auto: auto mode unavailable for this model';
  const refuseAuto = (mode: string) => {
    if (mode === 'auto') throw new RpcError(RPC_ERROR.MODE_REFUSED, REFUSED);
    return mode;
  };

  it('changes an open session at once, also in a turn; off goes back to the mode of its agent', async () => {
    await boot();
    const { taskId, sessionId } = await createTask();
    await play(sessionId, inMode('acceptEdits'));
    expect(await dto(taskId)).toMatchObject({ status: 'running', autoAccept: false, permissionMode: 'acceptEdits' });
    const before = sent.length;
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    expect(modes()).toEqual(['auto']);
    expect(row(sessionId)).toMatchObject({ autoAccept: true, status: 'running', configJson: { permissionMode: 'acceptEdits' } });
    expect(await dto(taskId)).toMatchObject({ autoAccept: true, permissionMode: 'auto' });
    expect(sent.slice(before)).toContainEqual({ type: 'session.updated', taskId, sessionId });
    // Twice the same is nothing new.
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    // Claude Code reports the change: nothing to put right.
    await play(sessionId, inStatus('auto'), SUCCESS, inMode('auto'), SUCCESS);
    expect(modes()).toEqual(['auto']);

    expect((await setAutoAccept(sessionId, false)).status).toBe(200);
    expect(modes()).toEqual(['auto', 'acceptEdits']);
    expect(await dto(taskId)).toMatchObject({ autoAccept: false, permissionMode: 'acceptEdits' });
    expect(changes(sessionId)).toEqual([{ enabled: true, refused: null }, { enabled: false, refused: null }]);
  });

  it('Claude Code reports a change before it answers: that is the change on its way, not one to put right', async () => {
    await boot({}, {
      permissionMode: (mode, id) => {
        runner.peer.notify('session.event', { id, message: inStatus(mode) });
        return mode;
      },
    });
    const { sessionId } = await createTask();
    await play(sessionId, inMode('acceptEdits'));
    await setAutoAccept(sessionId, true);
    await setAutoAccept(sessionId, false);
    await flush();
    expect(modes()).toEqual(['auto', 'acceptEdits']);
    expect(row(sessionId).autoAccept).toBe(false);
  });

  it('a closed session only stores it, and every later start uses it, also after a restart of app', async () => {
    await boot();
    const { sessionId } = await createTask();
    await play(sessionId, INIT, SUCCESS);
    const close = () => {
      runner.live.delete(sessionId);
      runner.peer.notify('session.ended', { id: sessionId, subtype: 'success', reason: 'idle_timeout', error: null });
      return flush();
    };
    await close();
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    expect(modes()).toEqual([]);
    await post(`/sessions/${sessionId}/messages`, { text: 'Next' });
    expect(starts().at(-1)).toMatchObject({ resume: 'sdk-1', permissionMode: 'auto' });

    await restart({ app: true });
    expect(row(sessionId).status).toBe('interrupted');
    expect((await post(`/sessions/${sessionId}/resume`)).status).toBe(200);
    expect(starts().at(-1)).toMatchObject({ resume: 'sdk-1', permissionMode: 'auto' });
    await play(sessionId, inMode('auto'), SUCCESS);
    await close();
    expect((await setAutoAccept(sessionId, false)).status).toBe(200);
    await post(`/sessions/${sessionId}/messages`, { text: 'Last' });
    expect(starts().at(-1)!.permissionMode).toBe('acceptEdits');
  });

  it('one that closed a moment ago counts as closed', async () => {
    await boot();
    const { sessionId } = await createTask();
    await play(sessionId, INIT, SUCCESS);
    runner.live.delete(sessionId);
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    expect(row(sessionId).autoAccept).toBe(true);
  });

  it('never for a session on Ollama: 409 with a code, and it keeps its mode', async () => {
    await boot();
    const { taskId, sessionId } = await createTask();
    h.ctx.db.update(sessions).set({ provider: 'ollama' }).where(eq(sessions.id, sessionId)).run();
    for (const enabled of [true, false]) expect(await setAutoAccept(sessionId, enabled)).toMatchObject({ status: 409, code: 'auto_accept_unavailable' });
    expect(modes()).toEqual([]);
    expect(await dto(taskId)).toMatchObject({ autoAccept: false, permissionMode: 'acceptEdits' });
    expect(changes(sessionId)).toEqual([]);
  });

  it('Claude Code refuses, or runs in another mode: 409 with its reason, and nothing is stored', async () => {
    let answer: (mode: string) => string = refuseAuto;
    await boot({}, { permissionMode: (mode) => answer(mode) });
    const { sessionId } = await createTask();
    await play(sessionId, INIT);
    expect(await setAutoAccept(sessionId, true)).toEqual({ status: 409, code: 'auto_accept_refused', message: REFUSED });
    answer = () => 'default';
    expect(await setAutoAccept(sessionId, true)).toMatchObject({ status: 409, code: 'auto_accept_refused' });
    expect(row(sessionId).autoAccept).toBe(false);
    expect(changes(sessionId)).toEqual([]);
  });

  it('another failure: 502, nothing is stored, and the mode of the agent is set again in case the change still comes through', async () => {
    let broken = true;
    await boot({}, { permissionMode: (mode) => { if (broken) throw new Error('boom'); return mode; } });
    const { sessionId } = await createTask();
    await play(sessionId, INIT);
    expect(await setAutoAccept(sessionId, true)).toMatchObject({ status: 502, code: 'auto_accept_failed' });
    expect(modes()).toEqual(['auto', 'acceptEdits']);
    expect(row(sessionId).autoAccept).toBe(false);
    broken = false;
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    broken = true;
    // It may still run in auto, so the switch stays on.
    expect(await setAutoAccept(sessionId, false)).toMatchObject({ status: 502 });
    expect(row(sessionId).autoAccept).toBe(true);
  });

  it('without a runner an open session is refused, so that the switch never claims what does not run', async () => {
    await boot();
    const { sessionId } = await createTask();
    await play(sessionId, INIT);
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    const res = await h.publicServer.inject({ method: 'PUT', url: `/api/sessions/${sessionId}/auto-accept`, headers: { ...browser(), cookie }, payload: { enabled: true } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('runner_offline');
    expect(row(sessionId).autoAccept).toBe(false);
  });

  it('checks what it is sent', async () => {
    await boot();
    const { sessionId } = await createTask();
    expect((await setAutoAccept(sessionId, 'yes')).status).toBe(400);
    expect(await setAutoAccept('nope', true)).toMatchObject({ status: 404, code: 'session_not_found' });
    cookie = '';
    expect((await setAutoAccept(sessionId, true)).status).toBe(401);
  });

  it('a card that waits keeps waiting, and questions and budget cards still come', async () => {
    await boot();
    const { taskId, sessionId } = await createTask({ budgetUsd: 1 });
    await play(sessionId, INIT);
    const call = await ask(sessionId);
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    expect(cards(sessionId)).toHaveLength(1);
    expect(call.result).toBeNull();
    expect(row(sessionId).status).toBe('waiting');
    await answer(cards(sessionId)[0]!, tool('allow_once'));
    expect(call.result).toMatchObject({ behavior: 'allow' });
    const questions = [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: '' }] }];
    const question = await ask(sessionId, { toolName: 'AskUserQuestion', input: { questions } });
    expect(cards(sessionId)).toMatchObject([{ kind: 'question' }]);
    expect(question.result).toBeNull();
    await answer(cards(sessionId)[0]!, { kind: 'question', answers: { 'Which?': ['A'] } });
    insertUsage(h, { taskId, sessionId, costUsd: 1 });
    await play(sessionId, { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } } });
    expect(cards(sessionId)).toMatchObject([{ kind: 'budget' }]);
  });

  it('a turn that begins in another mode gets the stored one again', async () => {
    await boot();
    const { sessionId } = await createTask();
    await play(sessionId, INIT, SUCCESS);
    await setAutoAccept(sessionId, true);
    await play(sessionId, inMode('default'));
    expect(modes()).toEqual(['auto', 'auto']);
    expect(row(sessionId).autoAccept).toBe(true);
    await play(sessionId, SUCCESS);
    await setAutoAccept(sessionId, false);
    // As after a crash between Claude Code's answer and the database.
    await play(sessionId, inMode('auto'));
    expect(modes()).toEqual(['auto', 'auto', 'acceptEdits', 'acceptEdits']);
    // The agent's own changes are its own.
    await play(sessionId, inStatus('plan'), inStatus('default'));
    expect(modes()).toHaveLength(4);
  });

  it('a model that turns out to have no auto mode: it is turned off, the transcript says why, and the agent has its own mode', async () => {
    await boot({}, { permissionMode: refuseAuto });
    const { taskId, sessionId } = await createTask();
    h.ctx.db.update(sessions).set({ autoAccept: true }).where(eq(sessions.id, sessionId)).run();
    const before = sent.length;
    await play(sessionId, inMode('default'));
    await waitUntil(() => modes().length === 2);
    expect(modes()).toEqual(['auto', 'acceptEdits']);
    expect(await dto(taskId)).toMatchObject({ autoAccept: false, permissionMode: 'acceptEdits' });
    expect(changes(sessionId)).toEqual([{ enabled: false, refused: REFUSED }]);
    expect(sent.slice(before)).toContainEqual({ type: 'session.updated', taskId, sessionId });
  });

  it('in plan mode it waits until the agent leaves it, so that the plan is still asked about', async () => {
    await boot();
    const { taskId, sessionId } = await createTask();
    await play(sessionId, inMode('acceptEdits'), inStatus('plan'));
    expect((await setAutoAccept(sessionId, true)).status).toBe(200);
    expect(modes()).toEqual([]);
    expect(await dto(taskId)).toMatchObject({ autoAccept: true });
    await play(sessionId, SUCCESS, inMode('plan'));
    expect(modes()).toEqual([]);
    await play(sessionId, inStatus('acceptEdits'));
    expect(modes()).toEqual(['auto']);
    // And the other way: plan mode gives back the mode it came from.
    await play(sessionId, inStatus('auto'), inStatus('plan'));
    expect((await setAutoAccept(sessionId, false)).status).toBe(200);
    expect(modes()).toEqual(['auto']);
    await play(sessionId, inStatus('auto'));
    expect(modes()).toEqual(['auto', 'acceptEdits']);
  });
});
