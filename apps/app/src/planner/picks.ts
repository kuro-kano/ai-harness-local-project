import type { Plan, PlanVersionDto } from '@harness/shared';

/** The models that the user picks on the Plan card, worked out from the stored versions (DESIGN.md "เลือก model ได้อิสระ", decisions 44 to 48). */

/** A version as it is stored: the Planner's plan, and the plan as the card showed it when that is another. */
export type StoredPlan = { json: Plan; editedJson: Plan | null };
/** `model` under the name that the plan has for it. */
export type ModelPick = { key: string; agent: string; model: string };
/** The full ID behind a name: the card stores that, and the Planner writes families. */
type VersionOf = (model: string) => string;

const rowsOf = (plan: Plan): ModelPick[] => [{ key: 'main', ...plan.main }, ...plan.workers].map(({ key, agent, model }) => ({ key, agent, model }));

/**
 * The picks that the last of these versions (oldest first) still has, in the order of its rows. A pick is a row of the
 * Planner's that got another model on the card. It lives while every later version shows that model there, with
 * the same agent: one that the user revised without is over, also when the model comes back.
 */
export function modelPicks(versions: readonly StoredPlan[], versionOf: VersionOf): ModelPick[] {
  let picks: ModelPick[] = [];
  for (const { json, editedJson } of versions) {
    const planned = rowsOf(json);
    const earlier = picks;
    picks = rowsOf(editedJson ?? json).filter((row) => {
      const same = (other: ModelPick) => other.key === row.key && versionOf(other.model) === versionOf(row.model);
      const pickedNow = planned.some(({ key }) => key === row.key) && !planned.some(same);
      return pickedNow || earlier.some((pick) => same(pick) && pick.agent === row.agent);
    });
  }
  return picks;
}

/** What a new plan made of the picks of the versions before it, for the rows that it still has. */
export function picksInPlan(before: readonly StoredPlan[], plan: Plan, versionOf: VersionOf): PlanVersionDto['picks'] {
  return modelPicks(before, versionOf).flatMap(({ key, agent, model }) => {
    const row = rowsOf(plan).find((r) => r.key === key);
    if (!row) return [];
    const kept = versionOf(row.model) === versionOf(model);
    // The same model for another agent is the Planner's own choice.
    return kept && row.agent !== agent ? [] : [{ key, model, kept }];
  });
}
