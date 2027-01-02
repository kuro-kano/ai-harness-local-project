import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Plan, PlanWorker } from '@harness/shared';
import { approvals, events, mailbox, plannerTurns, plans, sessions, tasks, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, addReader, browser, connectRunner, login, startHarness, tell } from './helpers.ts';
import type { FakeRunner, TestHarness } from './helpers.ts';

/** Commands of Claude Code that app never sends (DESIGN.md "เลือก model ได้อิสระ", decision 58), wherever a text can come in. */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
beforeEach(async () => {
  h = await startHarness();
  addReader(h);
  cookie = await login(h);
  runner = await connectRunner(h);
});
afterEach(() => h.dispose());

async function call(method: 'POST' | 'PUT', url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method, url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined, message: res.json().error?.message as string | undefined };
}
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}
const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
const workspace = () => {
  const id = newId();
  h.ctx.db.insert(workspaces).values({ id, name: `ws-${id.slice(-8)}` }).run();
  return id;
};
const sends = () => runner.calls.flatMap((c) => (c.method === 'session.send' ? [c.message] : []));
const refusal = (text: string, command: string) =>
  `${text} begins with ${command}, a command of Claude Code that can change the model, the effort, the speed or what a session costs, so it is not sent. Begin with other words.`;

const WORKER: PlanWorker = { key: 'w1', agent: 'reader', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Read.', depends_on: [], run: 'auto' };
/** A main session in its first turn. */
async function main(workers: PlanWorker[] = [WORKER]) {
  const { body } = await call('POST', '/tasks', { request: 'Do it', workspaceId: workspace(), skipPlanner: true, agent: 'orchestrator' });
  const { taskId, sessionId: id } = body as { taskId: string; sessionId: string };
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers } }).where(eq(plans.id, plan.id)).run();
  await play(id, INIT);
  return { taskId, id };
}
const use = (id: string, tool: string, args: object) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);

describe('what the user writes', () => {
  it('a message: 400 with a code, and nothing is sent or stored. /compact, and a message that only mentions one, go out', async () => {
    const { id } = await main();
    await play(id, SUCCESS, IDLE);
    const before = h.ctx.db.select().from(events).all().length;
    expect(await call('POST', `/sessions/${id}/messages`, { text: '/model haiku' })).toMatchObject({ status: 400, code: 'command_refused', message: refusal('The message', '/model') });
    expect(await call('POST', `/sessions/${id}/messages`, { text: '  \n/code-review ultra' })).toMatchObject({ status: 400, code: 'command_refused' });
    expect([sends(), h.ctx.db.select().from(events).all().length]).toEqual([['Do it'], before]);
    for (const text of ['What does /model do?', '/compact']) expect((await call('POST', `/sessions/${id}/messages`, { text })).status).toBe(200);
    expect(sends().slice(1)).toEqual(['What does /model do?', '/compact']);
  });

  it('also during a turn', async () => {
    const { id } = await main();
    expect((await call('POST', `/sessions/${id}/messages`, { text: '/effort max' })).code).toBe('command_refused');
    expect(sends()).toEqual(['Do it']);
  });

  it.each([{ skipPlanner: true, agent: 'coder' }, {}])('the request of a new task (%j): no task', async (how) => {
    expect(await call('POST', '/tasks', { request: '/model haiku', workspaceId: workspace(), ...how })).toMatchObject({ status: 400, code: 'command_refused' });
    expect([h.ctx.db.select().from(tasks).all(), runner.calls]).toEqual([[], []]);
  });

  describe('to the Planner', () => {
    const PLAN: Plan = {
      title: 'Fix it',
      summary_th: 'แก้',
      mode: 'single',
      main: { agent: 'coder', model: 'claude-sonnet-5-5', effort: 'high', budget_usd: 2, prompt: 'Fix it.' },
      workers: [],
      questions: [],
      assumptions: [],
    };
    /** A task whose Planner has answered: with a plan, or without one. */
    async function drafted(plan: Plan | null) {
      const { body } = await call('POST', '/tasks', { request: 'Do it', workspaceId: workspace() });
      const taskId = body.taskId as string;
      await play(`planner-${taskId}`, { ...INIT, tools: ['StructuredOutput'] }, plan ? { ...SUCCESS, structured_output: plan } : { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', errors: ['x'] });
      return { taskId, planId: h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()?.id };
    }
    const turns = () => h.ctx.db.select().from(plannerTurns).all().length;

    it('feedback on a plan, and without one: the Planner is not asked', async () => {
      const { planId } = await drafted(PLAN);
      const before = [turns(), sends().length];
      for (const feedback of ['/effort max', '/heapdump']) expect(await call('POST', `/plans/${planId}/revise`, { feedback }), feedback).toMatchObject({ status: 400, code: 'command_refused' });
      expect([turns(), sends().length]).toEqual(before);
      // Answers alone have no such text.
      expect((await call('POST', `/plans/${planId}/revise`, { answers: {} })).code).not.toBe('command_refused');

      const { taskId } = await drafted(null);
      const then = [turns(), sends().length];
      expect(await call('POST', `/tasks/${taskId}/planner/revise`, { feedback: '/model haiku' })).toMatchObject({ status: 400, code: 'command_refused' });
      expect([turns(), sends().length]).toEqual(then);
    });

    it('a prompt or a brief that the user has edited on the Plan card: Confirm says which one', async () => {
      const { planId } = await drafted(PLAN);
      const edited: Plan = { ...PLAN, mode: 'orchestrated', main: { ...PLAN.main, agent: 'orchestrator', prompt: '/fast on' }, workers: [{ ...WORKER, brief: '/config model=haiku' }] };
      expect((await call('PUT', `/plans/${planId}/edits`, { edited })).status).toBe(200);
      const res = await call('POST', `/plans/${planId}/approve`);
      expect(res).toMatchObject({ code: 'plan_invalid' });
      expect(JSON.stringify(res.body)).toContain(refusal('main: the prompt', '/fast'));
      expect(JSON.stringify(res.body)).toContain(refusal('w1: the brief', '/config'));
      expect(h.ctx.db.select().from(sessions).all()).toEqual([]);
    });
  });
});

describe('what main writes', () => {
  it('a message to a worker: an error of the tool, and the worker gets nothing', async () => {
    const { id } = await main();
    await use(id, 'spawn_worker', { key: 'w1' });
    await settle();
    const before = [sends().length, h.ctx.db.select().from(mailbox).all().length];
    expect(await use(id, 'message_worker', { key: 'w1', text: '/model opus' })).toEqual({ isError: true, content: refusal('The message', '/model') });
    await settle();
    expect([sends().length, h.ctx.db.select().from(mailbox).all().length]).toEqual(before);
    expect(await use(id, 'message_worker', { key: 'w1', text: '/compact' })).toEqual({ content: 'delivered' });
  });

  it('a brief: no worker starts, no card opens, and no second brief reaches one', async () => {
    const { id } = await main([WORKER, { ...WORKER, key: 'w2', run: 'manual' }]);
    const error = { isError: true, content: refusal('The brief', '/effort') };
    for (const args of [{ key: 'w1' }, { key: 'w2' }, { key: 'w3', agent: 'reader' }]) expect(await use(id, 'spawn_worker', { ...args, brief: '/effort max' }), args.key).toEqual(error);
    expect(h.ctx.db.select().from(sessions).all()).toHaveLength(1);
    expect(h.ctx.db.select().from(approvals).all()).toEqual([]);
    // In plan mode app answers before the tool runs.
    const asked = await runner.peer.request('permission.request', { id, toolName: 'mcp__harness__spawn_worker', input: { key: 'w2', brief: '/effort max' }, toolUseId: 'toolu_1' } as Parameters<typeof runner.peer.request<'permission.request'>>[1]);
    expect(asked).toMatchObject({ behavior: 'deny', message: error.content });
    expect(h.ctx.db.select().from(approvals).all()).toEqual([]);
  });
});

/** It writes the memory of Claude Code, with the plan's token, to a file that the Bash of every agent can read. */
it('/heapdump is refused like the others, by the user and by main', async () => {
  const request = { request: '/heapdump', workspaceId: workspace() };
  expect((await call('POST', '/tasks', request)).code).toBe('command_refused');
  expect((await call('POST', '/tasks', { ...request, skipPlanner: true, agent: 'coder' })).code).toBe('command_refused');
  const { body } = await call('POST', '/tasks', { request: 'Plan it', workspaceId: workspace() });
  await play(`planner-${body.taskId}`, { ...INIT, tools: ['StructuredOutput'] }, { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', errors: ['x'] });
  expect((await call('POST', `/tasks/${body.taskId}/planner/revise`, { feedback: '/heapdump' })).code).toBe('command_refused');

  const { id } = await main([WORKER, { ...WORKER, key: 'w2' }]);
  await use(id, 'spawn_worker', { key: 'w1' });
  const refused = (text: string) => ({ isError: true, content: expect.stringContaining(`${text} begins with /heapdump, a command of Claude Code that writes its memory to a file`) });
  expect(await use(id, 'message_worker', { key: 'w1', text: '/heapdump' })).toEqual(refused('The message'));
  expect(await use(id, 'spawn_worker', { key: 'w2', brief: '/heapdump' })).toEqual(refused('The brief'));
  await play(id, SUCCESS, IDLE);
  expect(await call('POST', `/sessions/${id}/messages`, { text: '/heapdump' })).toMatchObject({ status: 400, code: 'command_refused' });
  expect(sends().filter((text) => text.includes('heapdump'))).toEqual([]);
});
