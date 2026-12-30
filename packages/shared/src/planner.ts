import { z } from 'zod';
import type { PlannerStatus, TaskStatus } from './enums.ts';

/**
 * What the UI shows for a task's Planner (DESIGN.md "Planner", the states table), worked out from
 * the task's status, `tasks.planner_status` and whether a plan is proposed.
 */
export const PlannerState = z.enum(['drafting', 'waiting', 'stopped', 'failed', 'approved', 'cancelled', 'skipped']);
export type PlannerState = z.infer<typeof PlannerState>;

/**
 * A draft that did not end with a plan. `no_plan`: no answer parsed twice in a row, or no
 * structured output. `budget`: the task cap (or in api_key mode the daily cap) was reached.
 * `limited`: the plan limit was hit; `resetsAt` says when it resets. The rest mean what they
 * mean for sessions.
 */
export const PlannerErrorCode = z.enum([
  'no_plan',
  'budget',
  'limited',
  'start_failed',
  'auth_failed',
  'auth_mode_changed',
  'api_error',
  'execution_error',
  'session_crashed',
  'fable_off',
]);
export type PlannerErrorCode = z.infer<typeof PlannerErrorCode>;

/**
 * Why a draft ended with `no_plan` (DESIGN.md "Plan"): `max_turns` when the Planner answered twice
 * without calling StructuredOutput (out of turns, or a plain text answer), `invalid_twice` when its
 * second answer did not parse either.
 */
export const NoPlanReason = z.enum(['max_turns', 'invalid_twice']);
export type NoPlanReason = z.infer<typeof NoPlanReason>;

/**
 * Which cap a draft with `budget` reached (DESIGN.md "Plan card"): the task's, or the daily one
 * (api_key mode). When both are reached it is `task_cap`: only a new task gets past that one.
 */
export const BudgetReason = z.enum(['task_cap', 'daily_cap']);
export type BudgetReason = z.infer<typeof BudgetReason>;

export const PlannerErrorReason = z.enum([...NoPlanReason.options, ...BudgetReason.options]);
export type PlannerErrorReason = z.infer<typeof PlannerErrorReason>;

/** `tasks.planner_error_json`. `message` is the English detail; the UI writes its own Thai copy from `code` and `reason`, never from `message`. */
export const PlannerError = z.object({
  code: PlannerErrorCode,
  message: z.string(),
  /** Milliseconds. Only with `limited`, and null there when the SDK gives no time. */
  resetsAt: z.number().nullable(),
  /** A NoPlanReason with `no_plan`, a BudgetReason with `budget`. Null otherwise, and in errors stored before it existed. */
  reason: PlannerErrorReason.nullable().default(null),
});
export type PlannerError = z.infer<typeof PlannerError>;

/**
 * A draft wins over a proposed plan: during a revision the earlier plan is still proposed, but the
 * Planner is at work. A proposed plan wins over a stopped or failed revision, which the card shows
 * as a note. `ready` without a proposed plan cannot happen while planning (a stored plan is
 * proposed until Confirm or Cancel moves the task on); it shows as `stopped`, so Retry and Cancel
 * are offered.
 */
export function plannerStateOf(taskStatus: TaskStatus, plannerStatus: PlannerStatus | null, hasProposedPlan: boolean): PlannerState {
  if (plannerStatus === null) return 'skipped';
  if (taskStatus === 'cancelled') return 'cancelled';
  if (taskStatus !== 'planning') return 'approved';
  if (plannerStatus === 'drafting') return 'drafting';
  if (hasProposedPlan) return 'waiting';
  return plannerStatus === 'failed' ? 'failed' : 'stopped';
}
