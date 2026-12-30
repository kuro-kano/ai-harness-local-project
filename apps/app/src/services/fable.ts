import { isFable, providerOf } from '@harness/shared';
import { HttpError } from '../http-error.ts';
import type { ModelHold } from '../sessions/queue.ts';
import type { ModelCatalog } from './model-catalog.ts';
import type { PlanLimitsService } from './plan-limits.ts';

/**
 * Fable is the one model that can cost money on a plan (DESIGN.md "เลือก model ได้อิสระ", decisions 7, 13 and 25).
 * Both rules, that its switch is on and that its share of the plan is not used up, are asked about here before
 * every turn of a session and every draft of the Planner.
 */
export type FableDeps = {
  models: Pick<ModelCatalog, 'isOff' | 'problem'>;
  planLimits: Pick<PlanLimitsService, 'fableUsedUpUntil'>;
};

/** Why no turn may begin on this model now, for the queue. Null: it may. */
export function modelHold({ models, planLimits }: FableDeps, model: string): ModelHold | null {
  if (providerOf(model) === 'ollama') return null;
  if (models.isOff(model)) return 'fable_off';
  return isFable(model) && planLimits.fableUsedUpUntil() !== null ? 'fable_share' : null;
}

/** The same as an error for whoever wanted the turn. */
export function modelRefusal(deps: FableDeps, model: string): HttpError | null {
  const hold = modelHold(deps, model);
  if (hold === null) return null;
  if (hold === 'fable_off') return new HttpError(409, 'fable_off', deps.models.problem(model, { unlisted: true }) ?? `${model} is off.`);
  return new HttpError(409, 'fable_used_up', "Fable's share of the plan is used up, so the next message could cost money. It goes on after the reset.");
}
