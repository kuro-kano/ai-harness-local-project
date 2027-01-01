import { describe, expect, it } from 'vitest';
import type { Plan, PlanWorker } from '@harness/shared';
import { modelPicks, picksInPlan } from '../src/planner/picks.ts';
import type { StoredPlan } from '../src/planner/picks.ts';

/** The models that the user picks on the Plan card, over the versions of a plan (DESIGN.md "เลือก model ได้อิสระ", decisions 44 to 48). */

const VERSIONS: Record<string, string> = { opus: 'opus-5', sonnet: 'sonnet-5', haiku: 'haiku-5' };
const versionOf = (model: string) => VERSIONS[model] ?? model;

/** `main` and the workers by key: a model, or a model and an agent. */
type Rows = Record<string, string | [model: string, agent: string]>;
const plan = ({ main = 'opus', ...workers }: Rows): Plan => {
  const row = (at: Rows[string]) => (typeof at === 'string' ? { model: at, agent: 'coder' } : { model: at[0], agent: at[1] });
  const common = { effort: 'high' as const, budget_usd: 1 };
  return {
    title: 't',
    summary_th: '',
    mode: 'orchestrated',
    main: { ...common, ...row(main), prompt: 'p' },
    workers: Object.entries(workers).map(([key, at]): PlanWorker => ({ ...common, ...row(at), key, brief: 'b', depends_on: [], run: 'auto' })),
    questions: [],
    assumptions: [],
  };
};
/** A version: the Planner's plan, and what the card showed when the user changed it. */
const v = (json: Rows, edited?: Rows): StoredPlan => ({ json: plan(json), editedJson: edited ? plan(edited) : null });
/** The picks as "row model". */
const picks = (...versions: StoredPlan[]) => modelPicks(versions, versionOf).map(({ key, model }) => `${key} ${model}`);

describe('the models that the user picked', () => {
  it('are the rows with another model than the Planner gave them, main first', () => {
    expect(picks(v({ w1: 'sonnet', w2: 'haiku' }))).toEqual([]);
    expect(picks(v({ w1: 'sonnet', w2: 'haiku' }, { main: 'sonnet-5', w1: 'sonnet', w2: 'opus-5' }))).toEqual(['main sonnet-5', 'w2 opus-5']);
    // Another edit, and the full ID of the version that the family stands for.
    const edited = plan({ w1: 'sonnet-5' });
    expect(modelPicks([{ json: plan({ w1: 'sonnet' }), editedJson: { ...edited, title: 'x', main: { ...edited.main, effort: 'low' } } }], versionOf)).toEqual([]);
  });

  it('live on in every version that still has them, whatever it calls them', () => {
    const first = v({ w1: 'sonnet' }, { w1: 'opus-5' });
    expect(picks(first, v({ w1: 'opus-5' }))).toEqual(['w1 opus-5']);
    expect(picks(first, v({ w1: 'opus' }), v({ w1: 'opus-5' }, { main: 'haiku-5', w1: 'opus-5' }))).toEqual(['main haiku-5', 'w1 opus-5']);
  });

  it('give way to a newer pick at the same row', () => {
    expect(picks(v({ w1: 'sonnet' }, { w1: 'opus-5' }), v({ w1: 'opus-5' }, { w1: 'haiku-5' }))).toEqual(['w1 haiku-5']);
  });

  it('end with the first version that the user revised without them, also when the model comes back', () => {
    const first = v({ w1: 'sonnet' }, { w1: 'opus-5' });
    expect(picks(first, v({ w1: 'haiku' }))).toEqual([]);
    expect(picks(first, v({ w1: 'haiku' }), v({ w1: 'opus-5' }))).toEqual([]);
    // Picked again in the version that had dropped it.
    expect(picks(first, v({ w1: 'haiku' }, { w1: 'opus-5' }), v({ w1: 'opus-5' }))).toEqual(['w1 opus-5']);
  });

  it('end with the agent or the worker that they were for', () => {
    const first = v({ w1: 'sonnet', w2: 'sonnet' }, { w1: 'opus-5', w2: 'opus-5' });
    expect(picks(first, v({ w1: ['opus-5', 'writer'], w2: 'opus-5' }))).toEqual(['w2 opus-5']);
    expect(picks(first, v({ w2: 'opus-5' }), v({ w1: 'opus-5', w2: 'opus-5' }))).toEqual(['w2 opus-5']);
  });
});

describe('what a new version made of them', () => {
  const before = [v({ w1: 'sonnet', w2: 'sonnet' }, { main: 'haiku-5', w1: 'opus-5', w2: 'opus-5' })];
  const made = (rows: Rows) => picksInPlan(before, plan(rows), versionOf);

  it('tells the kept ones from those with another model', () => {
    expect(made({ main: 'haiku', w1: 'sonnet', w2: 'opus-5' })).toEqual([
      { key: 'main', model: 'haiku-5', kept: true },
      { key: 'w1', model: 'opus-5', kept: false },
      { key: 'w2', model: 'opus-5', kept: true },
    ]);
  });

  it('has nothing for a worker that is gone, nor for the same model on another agent', () => {
    expect(made({ main: 'haiku-5', w1: ['opus-5', 'writer'] })).toEqual([{ key: 'main', model: 'haiku-5', kept: true }]);
    expect(made({ main: 'haiku-5', w1: ['sonnet', 'writer'] })).toEqual([
      { key: 'main', model: 'haiku-5', kept: true },
      { key: 'w1', model: 'opus-5', kept: false },
    ]);
  });
});
