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
]);
export type PlannerErrorCode = z.infer<typeof PlannerErrorCode>;

/** `tasks.planner_error_json`. `message` is the English detail; the UI writes its own Thai copy from `code`. */
export const PlannerError = z.object({
  code: PlannerErrorCode,
  message: z.string(),
  /** Milliseconds. Only with `limited`, and null there when the SDK gives no time. */
  resetsAt: z.number().nullable(),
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
