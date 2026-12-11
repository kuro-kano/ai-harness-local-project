import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { SavePlanEditsResponse } from '@harness/shared';
import type { Plan, PlanAnswers, PlanVersionDto, TaskDetail } from '@harness/shared';
import { ApiRequestError, api } from './api.ts';
import { queryKeys } from './queries.ts';

/** How long the card waits after the last change before it saves (DESIGN.md "Plan card"). */
export const EDIT_SAVE_DELAY_MS = 600;

/** What is picked and typed for one of the plan's questions. */
export type AnswerDraft = { chosen: string[]; typed: string };

export type PlanEditsState = {
  /** The plan as the card shows it: the stored edits (or the Planner's plan), plus every change since. */
  draft: Plan;
  /** By question text. Not stored: they go with the next revise. */
  answers: Readonly<Record<string, AnswerDraft>>;
  /** Changes wait for the delay, or are on their way to app. */
  saving: boolean;
  /** Why the last save failed. The next change, or a flush, tries again. */
  error: unknown;
};

/** The answer of one question as revise takes it: the chosen labels, then the typed text. */
export const answerOf = ({ chosen, typed }: AnswerDraft): string[] => (typed.trim() ? [...chosen, typed.trim()] : chosen);

type Deps = {
  put: (edited: Plan) => Promise<SavePlanEditsResponse>;
  saved: (answer: SavePlanEditsResponse) => void;
  failed: (error: unknown) => void;
};

/**
 * The card's edits of one proposed plan (DESIGN.md "Plan card"). The draft is the card's own from
 * the moment it is made: what app answers never goes back into it, so a save or a refetch cannot
 * overwrite a field being typed in. Saves wait EDIT_SAVE_DELAY_MS after the last change and go one
 * at a time, each with the whole plan, so app stores them in the order they were made.
 */
export class PlanEdits {
  readonly planId: string;
  /** The Planner's plan, which "ใช้แผนของ Planner" goes back to. */
  readonly plan: Plan;
  #deps: Deps;
  #state: PlanEditsState;
  /** The draft app has. Unsaved changes are `draft !== saved`. */
  #saved: Plan;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlight: Promise<void> | null = null;
  #listeners = new Set<() => void>();

  constructor(version: Pick<PlanVersionDto, 'id' | 'plan' | 'edited'>, deps: Deps) {
    this.planId = version.id;
    this.plan = version.plan;
    this.#deps = deps;
    this.#saved = version.edited ?? version.plan;
    this.#state = { draft: this.#saved, answers: {}, saving: false, error: null };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): PlanEditsState => this.#state;

  /** One change to the draft, saved once the changes stop for EDIT_SAVE_DELAY_MS. */
  edit(change: (draft: Plan) => Plan): void {
    const draft = change(this.#state.draft);
    if (draft === this.#state.draft) return;
    this.#set({ draft, saving: true, error: null });
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#pump();
    }, EDIT_SAVE_DELAY_MS);
  }

  /** Back to the Planner's plan; app then stores no edits. */
  reset(): void {
    this.edit(() => this.plan);
  }

  setAnswer(question: string, answer: AnswerDraft): void {
    this.#set({ answers: { ...this.#state.answers, [question]: answer } });
  }

  /** The answers for revise, or undefined when nothing is picked or typed. */
  answersToSend(): PlanAnswers | undefined {
    const answers = Object.entries(this.#state.answers).flatMap(([question, draft]) => {
      const answer = answerOf(draft);
      return answer.length > 0 ? [[question, answer] as const] : [];
    });
    return answers.length > 0 ? Object.fromEntries(answers) : undefined;
  }

  clearAnswers(): void {
    this.#set({ answers: {} });
  }

  /**
   * Saves what waits, now, and resolves once app has the draft as it is; rejects with the error of
   * a save that fails. Confirm and revise read the stored edits, so both wait for this first.
   */
  flush = async (): Promise<void> => {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    while (this.#state.draft !== this.#saved) await this.#save();
  };

  /**
   * The card goes away: changes that still wait for their delay are sent now, without waiting for
   * the answer. A save that failed is not tried again here: the card said so while it was shown.
   */
  leave(): void {
    if (this.#timer === null) return;
    this.flush().catch(() => {});
  }

  /** Saves until the draft is stored, unless a newer change waits for its own delay or a save fails. */
  async #pump(): Promise<void> {
    while (this.#state.draft !== this.#saved && this.#timer === null) {
      try {
        await this.#save();
      } catch {
        return;
      }
    }
  }

  /** One save of the draft as it is now; a save already on its way is waited for instead. */
  #save(): Promise<void> {
    if (this.#inFlight) return this.#inFlight;
    const sending = this.#state.draft;
    this.#inFlight = this.#deps
      .put(sending)
      .then(
        (answer) => {
          this.#saved = sending;
          this.#deps.saved(answer);
          this.#set({ saving: this.#state.draft !== sending, error: null });
        },
        (error: unknown) => {
          this.#set({ saving: false, error });
          this.#deps.failed(error);
          throw error;
        },
      )
      .finally(() => {
        this.#inFlight = null;
      });
    return this.#inFlight;
  }

  #set(patch: Partial<PlanEditsState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

/**
 * The edits of the proposed plan, for the card and the composer, which both wait for them before
 * a revise. A new proposed plan gets new edits; the composer's text is not touched by that.
 */
export function usePlanEdits(taskId: string, version: PlanVersionDto | undefined): PlanEdits | null {
  const qc = useQueryClient();
  const make = () => (version ? new PlanEdits(version, editsDeps(qc, taskId, version.id)) : null);
  const [edits, setEdits] = useState(make);
  let current = edits;
  if ((edits?.planId ?? null) !== (version?.id ?? null)) {
    // Another plan waits now (React's "adjusting state while rendering").
    current = make();
    setEdits(current);
  }
  useEffect(() => () => current?.leave(), [current]);
  return current;
}

const noSubscription = () => () => {};
const noState = () => null;

export function usePlanEditsState(edits: PlanEdits): PlanEditsState;
export function usePlanEditsState(edits: PlanEdits | null): PlanEditsState | null;
export function usePlanEditsState(edits: PlanEdits | null): PlanEditsState | null {
  return useSyncExternalStore(edits?.subscribe ?? noSubscription, edits?.getSnapshot ?? noState);
}

function editsDeps(qc: QueryClient, taskId: string, planId: string): Deps {
  return {
    put: (edited) => api(`/plans/${encodeURIComponent(planId)}/edits`, { method: 'PUT', body: { edited }, schema: SavePlanEditsResponse }),
    // Kept in the cache, so the task read from it later (another task and back) has the edits.
    saved: ({ edited, warnings }) =>
      qc.setQueryData<TaskDetail>(queryKeys.task(taskId), (detail) =>
        detail ? { ...detail, plans: detail.plans.map((p) => (p.id === planId ? { ...p, edited, warnings } : p)) } : detail,
      ),
    // A newer version, a draft or the end of planning: read the task again to show it.
    failed: (error) => {
      if (error instanceof ApiRequestError && error.status === 409) void qc.invalidateQueries({ queryKey: queryKeys.task(taskId) });
    },
  };
}
