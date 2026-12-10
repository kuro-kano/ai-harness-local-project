import type { SessionStatus, TaskStatus } from './enums.ts';
import type { PlannerState } from './planner.ts';

/**
 * Status lamps (DESIGN.md "UI/UX design", IEC 60073 colours):
 * need = blue, slow blink (needs you) · run = green · hold = amber · err = red ·
 * queue = hollow ring (not started) · done = grey.
 */
export type Lamp = 'need' | 'run' | 'hold' | 'err' | 'queue' | 'done';

export const LAMPS: readonly Lamp[] = ['need', 'run', 'hold', 'err', 'queue', 'done'];

/** Sessions that work or wait, so their task is not idle and there is something to stop. */
export const ACTIVE_STATUSES: readonly SessionStatus[] = ['queued', 'running', 'waiting', 'limited'];
/** Sessions that Resume continues. `waiting` only when the card is about the budget. */
export const RESUMABLE_STATUSES: readonly SessionStatus[] = ['interrupted', 'error', 'limited', 'waiting'];

export function sessionLamp(status: SessionStatus): Lamp {
  switch (status) {
    case 'waiting':
      return 'need';
    case 'running':
    case 'idle':
      return 'run';
    case 'interrupted':
    case 'limited':
      return 'hold';
    case 'error':
      return 'err';
    case 'queued':
      return 'queue';
    case 'done':
      return 'done';
  }
}

/** The Planner's lamp (DESIGN.md "Planner", the states table), in the session line and for a planning task. */
export function plannerLamp(state: PlannerState): Lamp {
  switch (state) {
    case 'drafting':
      return 'run';
    case 'waiting':
      return 'need';
    case 'stopped':
      return 'hold';
    case 'failed':
      return 'err';
    case 'approved':
    case 'cancelled':
    case 'skipped':
      return 'done';
  }
}

/**
 * A planning task has its Planner's lamp. A task with nothing at work shows how its main session
 * ended. A `limited` main session keeps its task `running`, because it continues by itself, but
 * nothing works until the limit resets.
 */
export function taskLamp(status: TaskStatus, plannerState: PlannerState, mainStatus: SessionStatus | null): Lamp {
  switch (status) {
    case 'waiting':
      return 'need';
    case 'planning':
      return plannerLamp(plannerState);
    case 'running':
      return mainStatus === 'limited' ? 'hold' : 'run';
    case 'idle':
      if (mainStatus === 'error') return 'err';
      return mainStatus === 'interrupted' || mainStatus === 'limited' ? 'hold' : 'run';
    case 'done':
    case 'cancelled':
      return 'done';
  }
}
