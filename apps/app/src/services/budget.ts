import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { canAddBudget } from '@harness/shared';
import type { ApprovalDecision, BudgetApprovalRequest, PendingApproval, SessionStatus } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { sessions, tasks } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { ApprovalsService } from './approvals.ts';
import type { EventsHub } from './events-hub.ts';
import type { SettingsService } from './settings.ts';
import type { UsageService } from './usage.ts';

export type ExceededCap = BudgetApprovalRequest['exceeded'][number];
type BudgetDecision = Extract<ApprovalDecision, { kind: 'budget' }>;

/** Sessions that may still be working. A request from any other one gets no card: the user already ended it. */
const OPEN: readonly SessionStatus[] = ['running', 'idle', 'waiting'];

const usd = (v: number) => `$${Number(v.toFixed(4))}`;

/** "session budget $1 reached ($1.02 used); day budget ..." */
export function describeExceeded(exceeded: readonly ExceededCap[]): string {
  return exceeded.map((e) => `${e.scope} budget ${usd(e.capUsd)} reached (${usd(e.usedUsd)} used)`).join('; ');
}

export type BudgetDeps = {
  db: Db;
  settings: Pick<SettingsService, 'get'>;
  usage: Pick<UsageService, 'sessionTotal' | 'taskTotal' | 'dayTotal'>;
  approvals: ApprovalsService;
  events: Pick<EventsHub, 'broadcast'>;
};

/** Caps per session, task and day, and the budget card (DESIGN.md "การ์ด budget"). */
export class BudgetService {
  readonly #deps: BudgetDeps;

  constructor(deps: BudgetDeps) {
    this.#deps = deps;
  }

  /** Every cap this session has reached, from current totals. Empty = it may go on. */
  check(sessionId: string): ExceededCap[] {
    const { db, settings, usage } = this.#deps;
    const row = db
      .select({
        taskId: sessions.taskId,
        provider: sessions.provider,
        sessionCap: sessions.budgetUsd,
        taskCap: tasks.budgetCapUsd,
      })
      .from(sessions)
      .innerJoin(tasks, eq(tasks.id, sessions.taskId))
      .where(eq(sessions.id, sessionId))
      .get();
    if (!row) throw new Error(`budget check: no session ${sessionId}`);

    const caps: ExceededCap[] = [
      { scope: 'session', capUsd: row.sessionCap, usedUsd: usage.sessionTotal(sessionId) },
      { scope: 'task', capUsd: row.taskCap, usedUsd: usage.taskTotal(row.taskId) },
    ];
    // Subscription sessions spend no money, and Ollama costs nothing in either mode.
    if (settings.get('claude.auth_mode') === 'api_key' && row.provider !== 'ollama') {
      caps.push({ scope: 'day', capUsd: settings.get('budget.daily_usd'), usedUsd: usage.dayTotal() });
    }
    return caps.filter((c) => c.usedUsd >= c.capUsd);
  }

  /**
   * Shows the budget card and makes the session wait. A session has at most one pending
   * budget card, so a second breach updates it.
   */
  raiseCard(sessionId: string, exceeded: ExceededCap[]): void {
    const { db, approvals } = this.#deps;
    db.transaction(() => {
      const session = db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!session || !OPEN.includes(session.status)) return;

      const request: BudgetApprovalRequest = { exceeded };
      const card = approvals.pendingForSession(sessionId).find((c) => c.kind === 'budget');
      if (!card) approvals.create(sessionId, 'budget', request);
      else if (JSON.stringify(card.request) !== JSON.stringify(request)) approvals.updateRequest<'budget'>(card, request);

      this.#setSessionStatus(sessionId, session.taskId, 'waiting');
      this.#setTaskStatus(session.taskId, 'waiting');
    });
  }

  /**
   * The user's answer. "add" raises every cap on the card by the amount; the caller then
   * sends BUDGET_RAISED_MESSAGE to the session. "stop" ends the wait.
   */
  decide(card: Extract<PendingApproval, { kind: 'budget' }>, decision: BudgetDecision): void {
    const { db, approvals } = this.#deps;
    if (decision.decision === 'add' && !canAddBudget(card.request)) {
      throw new HttpError(400, 'budget_add_not_allowed', 'The daily budget is raised in Settings, not on a card.');
    }
    db.transaction(() => {
      approvals.resolve(card.id, decision);
      if (decision.decision === 'stop') {
        this.#setSessionStatus(card.sessionId, card.taskId, 'interrupted');
        const others = db
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.taskId, card.taskId),
              ne(sessions.id, card.sessionId),
              inArray(sessions.status, ['queued', 'running', 'waiting', 'limited']),
            ),
          )
          .get();
        if (!others) this.#setTaskStatus(card.taskId, 'idle');
        return;
      }
      for (const { scope } of card.request.exceeded) {
        if (scope === 'session') {
          db.update(sessions)
            .set({ budgetUsd: sql`${sessions.budgetUsd} + ${decision.amountUsd}` })
            .where(eq(sessions.id, card.sessionId))
            .run();
        } else if (scope === 'task') {
          db.update(tasks)
            .set({ budgetCapUsd: sql`${tasks.budgetCapUsd} + ${decision.amountUsd}` })
            .where(eq(tasks.id, card.taskId))
            .run();
        }
      }
      this.#deps.events.broadcast({ type: 'session.updated', taskId: card.taskId, sessionId: card.sessionId });
      this.#deps.events.broadcast({ type: 'task.updated', taskId: card.taskId });
    });
  }

  #setSessionStatus(sessionId: string, taskId: string, status: 'waiting' | 'interrupted'): void {
    const { changes } = this.#deps.db
      .update(sessions)
      .set({ status })
      .where(and(eq(sessions.id, sessionId), ne(sessions.status, status)))
      .run();
    if (changes > 0) this.#deps.events.broadcast({ type: 'session.updated', taskId, sessionId });
  }

  #setTaskStatus(taskId: string, status: 'waiting' | 'idle'): void {
    const { changes } = this.#deps.db
      .update(tasks)
      .set({ status })
      .where(and(eq(tasks.id, taskId), ne(tasks.status, status)))
      .run();
    if (changes > 0) this.#deps.events.broadcast({ type: 'task.updated', taskId });
  }
}

/** Sent to the session after "add $X and continue". */
export const BUDGET_RAISED_MESSAGE = 'Budget raised. Continue where you left off.';
