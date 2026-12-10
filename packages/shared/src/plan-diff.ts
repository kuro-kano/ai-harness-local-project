import type { Plan, PlanWorker } from './plan.ts';

/**
 * One difference between two plans. `path` names the field the way revise messages and the plan
 * history show it: `title`, `main.model`, `workers.w1.brief`. A worker that only one plan has is
 * one change at `workers.<key>`, `added` or `removed`, with the whole worker as its value.
 * `questions` and `assumptions` are compared whole.
 */
export type PlanChange = { path: string; kind: 'changed' | 'added' | 'removed'; before: unknown; after: unknown };

const MAIN_FIELDS = ['agent', 'model', 'effort', 'budget_usd', 'prompt'] as const satisfies ReadonlyArray<keyof Plan['main']>;
const WORKER_FIELDS = ['agent', 'model', 'effort', 'budget_usd', 'brief', 'depends_on', 'run'] as const satisfies ReadonlyArray<
  Exclude<keyof PlanWorker, 'key'>
>;

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * What changed from `before` to `after`, in the order of the plan: title, summary_th, mode, main,
 * workers (in the order of `after`, then the removed ones), questions, assumptions. Workers are
 * matched by key, so a new order alone is no change.
 */
export function diffPlans(before: Plan, after: Plan): PlanChange[] {
  const changes: PlanChange[] = [];
  const field = (path: string, a: unknown, b: unknown) => {
    if (!same(a, b)) changes.push({ path, kind: 'changed', before: a, after: b });
  };

  field('title', before.title, after.title);
  field('summary_th', before.summary_th, after.summary_th);
  field('mode', before.mode, after.mode);
  for (const name of MAIN_FIELDS) field(`main.${name}`, before.main[name], after.main[name]);

  const old = new Map(before.workers.map((w) => [w.key, w]));
  const kept = new Set<string>();
  for (const worker of after.workers) {
    const previous = old.get(worker.key);
    if (!previous) {
      changes.push({ path: `workers.${worker.key}`, kind: 'added', before: null, after: worker });
      continue;
    }
    kept.add(worker.key);
    for (const name of WORKER_FIELDS) field(`workers.${worker.key}.${name}`, previous[name], worker[name]);
  }
  for (const worker of before.workers) {
    if (!kept.has(worker.key)) changes.push({ path: `workers.${worker.key}`, kind: 'removed', before: worker, after: null });
  }

  field('questions', before.questions, after.questions);
  field('assumptions', before.assumptions, after.assumptions);
  return changes;
}
