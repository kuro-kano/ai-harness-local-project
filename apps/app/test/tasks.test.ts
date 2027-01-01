import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Plan, PlannerError, TaskDetail, TaskListItem } from '@harness/shared';
import { plannerTurns, plans, tasks, usage, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { browser, connectRunner, login, startHarness } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

let h: TestHarness;
let cookie: string;

beforeEach(async () => {
  h = await startHarness();
  cookie = await login(h);
});

afterEach(() => h.dispose());

async function get<T>(url: string): Promise<T> {
  const res = await h.publicServer.inject({ method: 'GET', url: `/api${url}`, headers: { ...browser(), cookie } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as T;
}

const detail = (id: string) => get<TaskDetail>(`/tasks/${id}`);
const listed = async (id: string) => (await get<{ tasks: TaskListItem[] }>('/tasks')).tasks.find((t) => t.id === id)!;

/** A task the Planner works on, written the way PlannerService will (P2 step 4). */
function planningTask(patch: Partial<typeof tasks.$inferInsert> = {}): string {
  const workspaceId = newId();
  h.ctx.db.insert(workspaces).values({ id: workspaceId, name: `ws-${workspaceId.slice(-8)}` }).run();
  const id = newId();
  h.ctx.db
    .insert(tasks)
    .values({
      id,
      title: 'Add a README',
      request: 'Add a README with install steps',
      workspaceId,
      status: 'planning',
      budgetCapUsd: 2,
      plannerEffort: 'high',
      plannerModel: 'claude-opus-5-5',
      plannerStatus: 'drafting',
      ...patch,
    })
    .run();
  return id;
}

const plan = (patch: Partial<Plan['main']> = {}): Plan => ({
  title: 'Add a README',
  summary_th: 'writer เขียน README',
  mode: 'single',
  main: { agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 1, prompt: 'Write a README.', ...patch },
  workers: [],
  questions: [],
  assumptions: [],
});

const addPlan = (taskId: string, version: number, status: 'proposed' | 'superseded', json: Plan) =>
  h.ctx.db.insert(plans).values({ id: newId(), taskId, version, json, status, createdAt: 2000 + version }).run();

describe('a planning task', () => {
  it('is drafting before its first plan, with no versions yet', async () => {
    const id = planningTask();
    expect((await detail(id)).planner).toEqual({ state: 'drafting', model: 'claude-opus-5-5', effort: 'high', startedAt: null, lastDraft: null, costUsd: 0 });
    expect((await detail(id)).plans).toEqual([]);
    expect(await listed(id)).toMatchObject({ status: 'planning', plannerState: 'drafting' });
  });

  it('waits with its plans newest first, and warns only about the proposed one', async () => {
    const id = planningTask({ plannerStatus: 'ready' });
    h.ctx.db.insert(plannerTurns).values({ id: newId(), taskId: id, role: 'user', content: 'catalog… task', createdAt: 1000 }).run();
    h.ctx.db.insert(plannerTurns).values({ id: newId(), taskId: id, role: 'user', content: 'shorter please', createdAt: 1500 }).run();
    h.ctx.db.insert(plannerTurns).values({ id: newId(), taskId: id, role: 'assistant', content: '{}', createdAt: 1600 }).run();
    addPlan(id, 1, 'superseded', plan({ model: 'gpt-9' }));
    addPlan(id, 2, 'proposed', plan({ model: 'gpt-9', budget_usd: 3 }));

    const d = await detail(id);
    expect(d.planner).toMatchObject({ state: 'waiting', startedAt: 1500 });
    expect(d.plans.map((p) => [p.version, p.status, p.warnings])).toEqual([
      [2, 'proposed', ['main: model "gpt-9" is not in the list of models', 'total budget $3.00 exceeds the task cap $2.00']],
      [1, 'superseded', []],
    ]);
    expect(d.plans[0]).toMatchObject({ plan: { main: { budget_usd: 3 } }, edited: null, message: null, costUsd: null, durationMs: null, cacheHitRate: null });
    expect(await listed(id)).toMatchObject({ plannerState: 'waiting' });
  });

  it('keeps the reason a draft failed, also while an earlier plan waits', async () => {
    const error: PlannerError = { code: 'limited', message: 'plan limit reached', resetsAt: 1_900_000_000_000, reason: null };
    const id = planningTask({ plannerStatus: 'failed', plannerErrorJson: error, plannerFinishedAt: 4000 });
    expect((await detail(id)).planner).toMatchObject({ state: 'failed', lastDraft: { outcome: 'failed', error, finishedAt: 4000 } });
    expect(await listed(id)).toMatchObject({ plannerState: 'failed' });

    addPlan(id, 1, 'proposed', plan());
    expect((await detail(id)).planner).toMatchObject({ state: 'waiting', lastDraft: { outcome: 'failed', error, finishedAt: 4000 } });
  });

  it('tells a stopped revision from a plan with nothing after it: both wait, the last draft differs', async () => {
    const id = planningTask({ plannerStatus: 'ready', plannerFinishedAt: 3000 });
    addPlan(id, 1, 'proposed', plan());
    expect((await detail(id)).planner).toMatchObject({ state: 'waiting', lastDraft: { outcome: 'plan', error: null, finishedAt: 3000 } });

    const stopped = planningTask({ plannerStatus: 'stopped', plannerFinishedAt: 5000 });
    addPlan(stopped, 1, 'proposed', plan());
    expect((await detail(stopped)).planner).toMatchObject({ state: 'waiting', lastDraft: { outcome: 'stopped', error: null, finishedAt: 5000 } });
    // Not recorded (before migration 0004).
    expect((await detail(planningTask({ plannerStatus: 'stopped' }))).planner.lastDraft).toEqual({ outcome: 'stopped', error: null, finishedAt: null });
  });

  it('reads an error stored before the reason existed, and shows no error for a corrupt record of one', async () => {
    const old = planningTask({ plannerStatus: 'failed', plannerErrorJson: { code: 'no_plan', message: 'no plan', resetsAt: null } as unknown as PlannerError });
    expect((await detail(old)).planner.lastDraft?.error).toEqual({ code: 'no_plan', message: 'no plan', resetsAt: null, reason: null });
    const id = planningTask({ plannerStatus: 'failed', plannerErrorJson: { code: 'teleported' } as unknown as PlannerError });
    expect((await detail(id)).planner).toMatchObject({ state: 'failed', lastDraft: { outcome: 'failed', error: null } });
  });

  it('warns about the plan as edited, which is what Confirm checks', async () => {
    const id = planningTask({ plannerStatus: 'ready' });
    addPlan(id, 1, 'proposed', plan());
    h.ctx.db.update(plans).set({ editedJson: plan({ model: 'gpt-9' }) }).where(eq(plans.taskId, id)).run();
    expect((await detail(id)).plans[0]).toMatchObject({ edited: plan({ model: 'gpt-9' }), warnings: ['main: model "gpt-9" is not in the list of models'] });
  });

  it("charges the Planner's usage rows to the Planner, not other rows without a session", async () => {
    const id = planningTask();
    h.ctx.db.insert(usage).values({ taskId: id, sessionId: null, kind: 'planner', source: 'sdk', provider: 'anthropic', model: 'claude-opus-5-5', costUsd: 0.25 }).run();
    h.ctx.db.insert(usage).values({ taskId: id, sessionId: null, kind: 'planner', source: 'sdk', provider: 'anthropic', model: 'claude-opus-5-5', costUsd: 0.5 }).run();
    // A local job (P4) that names the task: the task's cost, not the Planner's.
    h.ctx.db.insert(usage).values({ taskId: id, sessionId: null, kind: 'local_job', source: 'gateway', provider: 'ollama', model: 'ollama:x', costUsd: 0.125 }).run();
    const d = await detail(id);
    expect(d.planner.costUsd).toBeCloseTo(0.75, 10);
    expect(d.costUsd).toBeCloseTo(0.875, 10);
  });

  it('is stopped, cancelled or approved as the task moves on', async () => {
    expect((await detail(planningTask({ plannerStatus: 'stopped' }))).planner.state).toBe('stopped');
    expect((await detail(planningTask({ status: 'cancelled', plannerStatus: 'stopped' }))).planner.state).toBe('cancelled');
    expect((await detail(planningTask({ status: 'running', plannerStatus: 'ready' }))).planner.state).toBe('approved');
  });
});

describe('plan validation for the card', () => {
  it('names the agents that can start, the models, the limit on workers of now, and the cap', async () => {
    const id = planningTask();
    await connectRunner(h);
    await h.ctx.catalog.refresh();
    const { planValidation } = await detail(id);
    // local-helper has no Ollama model in a fresh harness, but a plan names the model of each session itself.
    expect(planValidation).toEqual({
      agents: [
        { name: 'assistant', role: 'main', model: 'sonnet' },
        { name: 'coder', role: 'both', model: 'sonnet' },
        { name: 'local-helper', role: 'worker', model: 'ollama:choose-a-model' },
        { name: 'orchestrator', role: 'main', model: 'opus' },
        { name: 'researcher', role: 'worker', model: 'sonnet' },
        { name: 'reviewer', role: 'worker', model: 'sonnet' },
        { name: 'writer', role: 'both', model: 'sonnet' },
      ],
      modelIds: ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
      modelProblems: ['fable', 'claude-fable-5-2'].map((id) => ({ id, reason: 'is off, because it can use paid credits' })),
      maxWorkers: 5,
      taskBudgetCapUsd: 2,
    });
    expect(h.ctx.agents.list().find((a) => a.name === 'local-helper')?.state).not.toBe('valid');
    await h.ctx.settings.update({ 'workers.max_per_plan': 2 });
    expect((await detail(id)).planValidation.maxWorkers).toBe(2);
  });
});
