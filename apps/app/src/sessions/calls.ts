import { z } from 'zod';
import { HARNESS_EVENT, UserQuestion, parseRule } from '@harness/shared';
import type { ApprovalDecision, HarnessNotRunEvent, PendingApproval, PermissionRequestParams, PermissionResult } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { HttpError } from '../http-error.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import type { PermissionRulesService } from '../services/permission-rules.ts';
import type { SessionEventsService } from '../services/session-events.ts';
import { alwaysRules } from './always-rules.ts';
import { reachesOtherSessions } from './session-files.ts';

export const ASK_USER_QUESTION = 'AskUserQuestion';

type CallCard = Extract<PendingApproval, { kind: 'tool' | 'question' }>;
type CallDecision = Extract<ApprovalDecision, { kind: 'tool' | 'question' }>;
type Waiter = { input: Record<string, unknown>; answer: (result: PermissionResult) => void };

const isCall = (card: PendingApproval): card is CallCard => card.kind === 'tool' || card.kind === 'question';
const keyOf = (sessionId: string, toolUseId: string) => `${sessionId}\n${toolUseId}`;

export type CallsDeps = {
  db: Db;
  approvals: ApprovalsService;
  events: Pick<SessionEventsService, 'add'>;
  rules: Pick<PermissionRulesService, 'allow'>;
};

/** Tool calls that wait for the user: the runner's open permission.request next to its card. */
export class Calls {
  readonly #deps: CallsDeps;
  readonly #waiting = new Map<string, Waiter>();
  /** Given answers, until the turn ends: the runner asks again when one was lost with the connection. */
  readonly #answered = new Map<string, { sessionId: string; input: string; result: PermissionResult }>();

  constructor(deps: CallsDeps) {
    this.#deps = deps;
  }

  /**
   * Shows the card, or finds the one this call already has, and waits for its answer. A call that
   * reaches another session's files is refused without a card. `cwd` is the session's workspace.
   */
  request(params: PermissionRequestParams, cwd: string, sessionsDir: string): Promise<PermissionResult> {
    if (reachesOtherSessions(params, cwd, sessionsDir)) {
      return Promise.resolve({ behavior: 'deny', message: 'The files of other sessions are off limits. Use a path that does not include them.' });
    }
    const key = keyOf(params.id, params.toolUseId);
    const earlier = this.#answered.get(key);
    if (earlier && earlier.input === JSON.stringify(params.input)) return Promise.resolve(earlier.result);

    if (!this.#card(params.id, params.toolUseId) && !this.#createCard(params, cwd)) {
      return Promise.resolve({ behavior: 'deny', message: 'The questions could not be read.' });
    }
    return new Promise((answer) => this.#waiting.set(key, { input: params.input, answer }));
  }

  /** The user's answer. Throws before anything is stored when it cannot be given. */
  answer(card: CallCard, decision: CallDecision, agent: string): void {
    const { db, approvals, rules } = this.#deps;
    const key = keyOf(card.sessionId, card.request.toolUseId);
    const waiter = this.#waiting.get(key);
    if (!waiter) throw new HttpError(409, 'runner_offline', 'The runner is not waiting for this answer yet. Try again in a moment.');

    const always = card.kind === 'tool' && decision.kind === 'tool' && decision.decision === 'allow_always';
    const newRules = always ? card.request.alwaysRules : null;
    if (always && !newRules) throw new HttpError(400, 'always_not_allowed', 'This call can only be allowed once.');
    const result =
      decision.kind === 'question'
        ? questionResult(card as Extract<CallCard, { kind: 'question' }>, decision, waiter.input)
        : toolResult(decision, newRules);

    db.transaction(() => {
      approvals.resolve(card.id, decision);
      if (newRules) rules.allow(agent, newRules);
    });
    this.#answered.set(key, { sessionId: card.sessionId, input: JSON.stringify(waiter.input), result });
    this.#waiting.delete(key);
    waiter.answer(result);
  }

  hasPending(sessionId: string): boolean {
    return this.#deps.approvals.pendingForSession(sessionId).some(isCall);
  }

  /** Closes the cards of calls that will not run any more: one, or all of the session's. */
  expire(sessionId: string, toolUseId?: string): number {
    const cards = this.#deps.approvals
      .pendingForSession(sessionId)
      .filter(isCall)
      .filter((c) => toolUseId === undefined || c.request.toolUseId === toolUseId);
    this.#deps.approvals.expire(cards);
    for (const card of cards) {
      const event: HarnessNotRunEvent = {
        toolUseId: card.request.toolUseId,
        toolName: card.kind === 'tool' ? card.request.toolName : ASK_USER_QUESTION,
      };
      this.#deps.events.add(sessionId, HARNESS_EVENT.notRun, event);
    }
    // The runner ignores this answer, but the request stays in memory until it has one.
    for (const [key, waiter] of this.#waiting) {
      if (toolUseId === undefined ? !key.startsWith(`${sessionId}\n`) : key !== keyOf(sessionId, toolUseId)) continue;
      this.#waiting.delete(key);
      waiter.answer({ behavior: 'deny', message: 'The call was cancelled.' });
    }
    return cards.length;
  }

  /** The turn is over, so nothing asks about its calls again. */
  forgetAnswers(sessionId: string): void {
    for (const [key, answered] of this.#answered) if (answered.sessionId === sessionId) this.#answered.delete(key);
  }

  /** Requests of the old connection can no longer be answered; the runner sends them again. */
  connectionLost(): void {
    this.#waiting.clear();
  }

  #card(sessionId: string, toolUseId: string): CallCard | undefined {
    return this.#deps.approvals.pendingForSession(sessionId).filter(isCall).find((c) => c.request.toolUseId === toolUseId);
  }

  #createCard(params: PermissionRequestParams, cwd: string): boolean {
    const { approvals } = this.#deps;
    if (params.toolName === ASK_USER_QUESTION) {
      const questions = z.array(UserQuestion).min(1).safeParse(params.input.questions);
      if (!questions.success) return false;
      approvals.create(params.id, 'question', { toolUseId: params.toolUseId, questions: questions.data });
      return true;
    }
    approvals.create(params.id, 'tool', {
      toolUseId: params.toolUseId,
      toolName: params.toolName,
      input: params.input,
      title: params.title ?? null,
      description: params.description ?? null,
      decisionReason: params.decisionReason ?? null,
      blockedPath: params.blockedPath ?? null,
      alwaysRules: alwaysRules(params, cwd),
      defaultToNo: params.defaultToNo ?? false,
    });
    return true;
  }
}

function toolResult(decision: Extract<CallDecision, { kind: 'tool' }>, newRules: string[] | null): PermissionResult {
  if (decision.decision === 'deny') {
    return {
      behavior: 'deny',
      message: decision.message ? `The user denied this call and said: ${decision.message}` : 'The user denied this call.',
    };
  }
  if (!newRules) return { behavior: 'allow' };
  // For the session that is running now; later ones get the stored rules when they start.
  return {
    behavior: 'allow',
    updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: newRules.map(parseRule) }],
  };
}

/** AskUserQuestion takes one string per question; several choices are separated by commas. */
function questionResult(
  card: Extract<CallCard, { kind: 'question' }>,
  { answers }: Extract<CallDecision, { kind: 'question' }>,
  input: Record<string, unknown>,
): PermissionResult {
  const { questions } = card.request;
  const invalid = (message: string) => new HttpError(400, 'invalid_answers', message);
  const unknown = Object.keys(answers).find((text) => !questions.some((q) => q.question === text));
  if (unknown !== undefined) throw invalid(`There is no question "${unknown}".`);
  for (const q of questions) {
    const given = Object.hasOwn(answers, q.question) ? answers[q.question]! : [];
    if (given.length === 0) throw invalid(`"${q.question}" has no answer.`);
    if (given.length > 1 && !q.multiSelect) throw invalid(`"${q.question}" takes one answer.`);
  }
  return {
    behavior: 'allow',
    updatedInput: {
      questions: input.questions,
      answers: Object.fromEntries(Object.entries(answers).map(([question, given]) => [question, given.join(', ')])),
    },
  };
}
