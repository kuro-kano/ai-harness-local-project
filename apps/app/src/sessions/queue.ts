import type { SessionRole } from '@harness/shared';

/** Why a session waits for its turn. `runner`: it is away, or has not said yet who is in a turn. */
export type Hold = 'runner' | 'own_turn' | 'fable_off' | 'fable_share' | 'depends_on' | 'ollama' | 'limit' | 'slot' | 'lock';

export type ModelHold = Extract<Hold, 'fable_off' | 'fable_share'>;

/** A session that wants to begin a turn. */
export type Waiting = {
  id: string;
  role: SessionRole;
  workspaceId: string;
  /** It can change files, so its turn needs the write lock of the workspace. */
  writes: boolean;
  /** Its model may not run now: Fable, whose switch is off or whose share of the plan is used up. */
  model: ModelHold | null;
  /** Its model runs on Ollama. */
  local: boolean;
  /** A worker that has not been sent its brief. */
  isNew: boolean;
  /** Keys of the workers whose report it still waits for. Only a new worker has any. */
  waitsFor: readonly string[];
  /** When the oldest thing that it has not been sent came. */
  since: number;
};

export type QueueState = {
  ready: boolean;
  /** Sessions in a turn, of every task. They have the slots. */
  inTurn: ReadonlySet<string>;
  slots: number;
  /** Workspaces whose write lock is taken: by a turn that can write, or by a restore. */
  locked: ReadonlySet<string>;
  /** The plan's 5-hour window is too full for another worker. One on Ollama does not use it. */
  holdNewWorkers: boolean;
  ollamaAnswers: boolean;
};

/**
 * Who may begin a turn now (DESIGN.md "Worker, คิว และ write lock"): null, or why not. Only workers wait
 * for a slot. Main goes first, because the user and the reports of the workers wait for it; then whoever
 * has waited longest. One that cannot begin does not keep those behind it from it.
 */
export function nextTurns(waiting: readonly Waiting[], state: QueueState): Map<string, Hold | null> {
  const inTurn = new Set(state.inTurn);
  const locked = new Set(state.locked);
  const holdOf = (s: Waiting): Hold | null => {
    if (!state.ready) return 'runner';
    if (inTurn.has(s.id)) return 'own_turn';
    if (s.model !== null) return s.model;
    if (s.role === 'worker') {
      if (s.waitsFor.length > 0) return 'depends_on';
      if (s.local && !state.ollamaAnswers) return 'ollama';
      if (s.isNew && !s.local && state.holdNewWorkers) return 'limit';
      if (inTurn.size >= state.slots) return 'slot';
    }
    return s.writes && locked.has(s.workspaceId) ? 'lock' : null;
  };
  const order = [...waiting].sort((a, b) => Number(a.role === 'worker') - Number(b.role === 'worker') || a.since - b.since || (a.id < b.id ? -1 : 1));
  return new Map(
    order.map((s) => {
      const hold = holdOf(s);
      if (hold === null) {
        inTurn.add(s.id);
        if (s.writes) locked.add(s.workspaceId);
      }
      return [s.id, hold];
    }),
  );
}
