import { z } from 'zod';
import { canRunAs } from './agent.ts';
import { AgentRole, Effort } from './enums.ts';

/**
 * Plan, as the Planner returns it through structured outputs.
 *
 * Structured outputs require every field and `additionalProperties: false` on every
 * object, so the schema is strict and has no optional fields. Length and count limits
 * (title ≤ 60 characters, budgets, worker count) are not part of it: they live in
 * validatePlan, which the harness runs after parsing (DESIGN.md "Plan"). Only planJsonSchema
 * also has the worker count.
 */
export const PlanMain = z.strictObject({
  agent: z.string(),
  model: z.string(),
  effort: Effort,
  budget_usd: z.number(),
  prompt: z.string(),
});
export type PlanMain = z.infer<typeof PlanMain>;

/** A worker's key stands in the tags around its reports, in messages and in the Plan card. */
export const WorkerKey = z.string().regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, "-" and "_"');

export const PlanWorker = z.strictObject({
  key: WorkerKey,
  agent: z.string(),
  model: z.string(),
  effort: Effort,
  budget_usd: z.number(),
  brief: z.string(),
  depends_on: z.array(z.string()),
  run: z.enum(['auto', 'manual']),
});
export type PlanWorker = z.infer<typeof PlanWorker>;

export const PlanQuestionOption = z.strictObject({
  label: z.string(),
  description: z.string(),
});

export const PlanQuestion = z.strictObject({
  header: z.string(),
  question: z.string(),
  multi_select: z.boolean(),
  options: z.array(PlanQuestionOption),
  /** The label of the option this plan already uses if the user does not answer. */
  assumed: z.string(),
});
export type PlanQuestion = z.infer<typeof PlanQuestion>;

/**
 * The option `assumed` names, or null when it matches no label exactly. A soft check (DESIGN.md
 * "Plan"): the card then has no "ถ้าไม่ตอบ แผนนี้ใช้ …" line for the question, and it is not a
 * validation error.
 */
export function assumedOption(question: PlanQuestion): z.infer<typeof PlanQuestionOption> | null {
  return question.options.find((o) => o.label === question.assumed) ?? null;
}

export const Plan = z.strictObject({
  title: z.string(),
  summary_th: z.string(),
  mode: z.enum(['single', 'orchestrated']),
  main: PlanMain,
  workers: z.array(PlanWorker),
  questions: z.array(PlanQuestion),
  assumptions: z.array(z.string()),
});
export type Plan = z.infer<typeof Plan>;

/**
 * The JSON schema the Planner answers with, for at most `maxWorkers` workers (`workers.max_per_plan`).
 * Claude Code refuses an answer with more by itself, and one with a key that WorkerKey does not allow
 * (measured with SDK 0.3.358), so the Planner corrects it within the same draft. It checks answers with
 * draft-07 and refuses to start with Zod's draft 2020-12 `$schema`, so the schema is made for draft-07
 * and sent without `$schema`.
 */
export function planJsonSchema(maxWorkers: number): Record<string, unknown> {
  const schema = Plan.extend({ workers: z.array(PlanWorker).max(maxWorkers) });
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { target: 'draft-7' });
  return rest;
}

export const PLAN_TITLE_MAX = 60;

/** What validatePlan checks a plan against. The Task view gets it too, to check inline edits. */
export const PlanValidationContext = z.object({
  agents: z.array(z.object({ name: z.string(), role: AgentRole })),
  modelIds: z.array(z.string()),
  /** `workers.max_per_plan`. */
  maxWorkers: z.number().int().nonnegative(),
  taskBudgetCapUsd: z.number(),
});
export type PlanValidationContext = z.infer<typeof PlanValidationContext>;

/**
 * The checks DESIGN.md "Plan" lists for after the Planner answers. Returns readable
 * English errors (they go back to the Planner once); an empty array means the plan passed.
 */
export function validatePlan(plan: Plan, ctx: PlanValidationContext): string[] {
  const errors: string[] = [];
  const agents = new Map(ctx.agents.map((a) => [a.name, a.role]));
  const models = new Set(ctx.modelIds);

  if ([...plan.title].length > PLAN_TITLE_MAX) {
    errors.push(`title is longer than ${PLAN_TITLE_MAX} characters`);
  }
  if (plan.mode === 'single' && plan.workers.length > 0) {
    errors.push('mode is "single" but workers is not empty');
  }
  if (plan.mode === 'orchestrated' && plan.workers.length === 0) {
    errors.push('mode is "orchestrated" but there are no workers');
  }
  if (plan.workers.length > ctx.maxWorkers) {
    errors.push(`${plan.workers.length} workers exceed the maximum of ${ctx.maxWorkers}`);
  }

  const mainRole = agents.get(plan.main.agent);
  if (mainRole === undefined) errors.push(`main: agent "${plan.main.agent}" does not exist`);
  else if (!canRunAs(mainRole, 'main')) errors.push(`main: agent "${plan.main.agent}" cannot run as main`);
  if (!models.has(plan.main.model)) errors.push(`main: model "${plan.main.model}" is not in the list of models`);
  if (!(plan.main.budget_usd > 0)) errors.push('main: budget_usd must be greater than 0');

  const keys = new Set<string>();
  for (const w of plan.workers) {
    if (w.key === 'main') errors.push('worker key "main" is reserved');
    if (keys.has(w.key)) errors.push(`worker key "${w.key}" is used more than once`);
    keys.add(w.key);
    const role = agents.get(w.agent);
    if (role === undefined) errors.push(`${w.key}: agent "${w.agent}" does not exist`);
    else if (!canRunAs(role, 'worker')) errors.push(`${w.key}: agent "${w.agent}" cannot run as a worker`);
    if (!models.has(w.model)) errors.push(`${w.key}: model "${w.model}" is not in the list of models`);
    if (!(w.budget_usd > 0)) errors.push(`${w.key}: budget_usd must be greater than 0`);
  }
  for (const w of plan.workers) {
    for (const dep of w.depends_on) {
      if (dep === w.key) errors.push(`${w.key}: depends on itself`);
      else if (!keys.has(dep)) errors.push(`${w.key}: depends_on "${dep}" is not a worker key`);
    }
  }
  const cycle = findDependencyCycle(plan.workers);
  if (cycle) errors.push(`depends_on has a cycle: ${cycle.join(' -> ')}`);

  const total = plan.main.budget_usd + plan.workers.reduce((sum, w) => sum + w.budget_usd, 0);
  if (total > ctx.taskBudgetCapUsd + 1e-9) {
    errors.push(`total budget $${total.toFixed(2)} exceeds the task cap $${ctx.taskBudgetCapUsd.toFixed(2)}`);
  }
  return errors;
}

/** Returns one cycle as a list of keys (first key repeated at the end), or null. */
export function findDependencyCycle(workers: ReadonlyArray<Pick<PlanWorker, 'key' | 'depends_on'>>): string[] | null {
  const deps = new Map(workers.map((w) => [w.key, w.depends_on.filter((d) => d !== w.key)]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const visit = (key: string): string[] | null => {
    const s = state.get(key);
    if (s === 'done') return null;
    if (s === 'visiting') return [...stack.slice(stack.indexOf(key)), key];
    state.set(key, 'visiting');
    stack.push(key);
    for (const dep of deps.get(key) ?? []) {
      if (!deps.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    state.set(key, 'done');
    return null;
  };

  for (const key of deps.keys()) {
    const found = visit(key);
    if (found) return found;
  }
  return null;
}

/** Report that a worker sends with submit_report. */
export const Report = z.strictObject({
  status: z.enum(['done', 'partial', 'blocked']),
  summary: z.string(),
  artifacts: z.array(z.string()),
  open_issues: z.array(z.string()),
});
export type Report = z.infer<typeof Report>;

export const REPORT_SUMMARY_MAX_WORDS = 300;

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/u).length;
}
