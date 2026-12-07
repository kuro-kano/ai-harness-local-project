import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PendingApproval } from '@harness/shared';
import type { ApprovalDecision } from '@harness/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.ts';
import { approvals, sessions } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import { newId } from '../ids.ts';
import type { EventsHub } from './events-hub.ts';

type CardKind = PendingApproval['kind'];
type CardOf<K extends CardKind> = Extract<PendingApproval, { kind: K }>;

/** Stored in decision_json when a card closed without an answer. */
export const EXPIRED = { kind: 'expired' } as const;
type StoredDecision = ApprovalDecision | typeof EXPIRED;

export type ApprovalsDeps = {
  db: Db;
  events: Pick<EventsHub, 'broadcast'>;
  log: Logger;
  now?: () => Date;
};

/**
 * Cards that wait for the user (DESIGN.md `approvals`). This service only stores them and
 * tells the browser; what an answer does belongs to the caller (budget, session core).
 */
export class ApprovalsService {
  readonly #deps: ApprovalsDeps;
  readonly #now: () => number;

  constructor(deps: ApprovalsDeps) {
    this.#deps = deps;
    this.#now = () => (deps.now?.() ?? new Date()).getTime();
  }

  create<K extends CardKind>(sessionId: string, kind: K, request: CardOf<K>['request']): string {
    const id = newId();
    this.#deps.db.insert(approvals).values({ id, sessionId, kind, requestJson: request, createdAt: this.#now() }).run();
    this.#announce(id, sessionId, kind);
    return id;
  }

  /** Replaces what a pending card shows, keeping its id and place. */
  updateRequest<K extends CardKind>(card: CardOf<K>, request: CardOf<K>['request']): void {
    const { changes } = this.#deps.db
      .update(approvals)
      .set({ requestJson: request })
      .where(and(eq(approvals.id, card.id), isNull(approvals.decidedAt)))
      .run();
    if (changes > 0) this.#announce(card.id, card.sessionId, card.kind);
  }

  /** Oldest first. */
  pendingForTask(taskId: string): PendingApproval[] {
    return this.#pending(eq(sessions.taskId, taskId));
  }

  /** Oldest first. */
  pendingForSession(sessionId: string): PendingApproval[] {
    return this.#pending(eq(approvals.sessionId, sessionId));
  }

  /** The card, or an HttpError that says why it cannot be answered any more. */
  requirePending(id: string): PendingApproval {
    const card = this.#pending(eq(approvals.id, id))[0];
    if (card) return card;
    const row = this.#deps.db.select().from(approvals).where(eq(approvals.id, id)).get();
    if (!row || row.decidedAt === null) throw new HttpError(404, 'approval_not_found', 'No such card.');
    if ((row.decisionJson as StoredDecision | null)?.kind === 'expired') {
      throw new HttpError(409, 'approval_expired', 'This card has expired.');
    }
    throw new HttpError(409, 'approval_already_decided', 'This card was already answered.');
  }

  /** Stores the answer. Throws when the card is gone, or is of another kind than the answer. */
  resolve(id: string, decision: ApprovalDecision): PendingApproval {
    const card = this.requirePending(id);
    if (card.kind !== decision.kind) {
      throw new HttpError(400, 'wrong_decision_kind', `This card is of kind "${card.kind}", not "${decision.kind}".`);
    }
    this.#close([id], decision);
    return card;
  }

  /** Closes a session's pending cards of these kinds without an answer; returns the closed ones. */
  expirePending(sessionId: string, kinds: readonly CardKind[]): PendingApproval[] {
    const cards = this.pendingForSession(sessionId).filter((c) => kinds.includes(c.kind));
    this.expire(cards);
    return cards;
  }

  expire(cards: readonly PendingApproval[]): void {
    this.#close(cards.map((c) => c.id), EXPIRED);
  }

  #close(ids: string[], decision: StoredDecision): void {
    if (ids.length === 0) return;
    this.#deps.db
      .update(approvals)
      .set({ decisionJson: decision, decidedAt: this.#now() })
      .where(and(inArray(approvals.id, ids), isNull(approvals.decidedAt)))
      .run();
    for (const approvalId of ids) this.#deps.events.broadcast({ type: 'approval.resolved', approvalId });
  }

  #pending(where: SQL): PendingApproval[] {
    const rows = this.#deps.db
      .select({ card: approvals, taskId: sessions.taskId })
      .from(approvals)
      .innerJoin(sessions, eq(sessions.id, approvals.sessionId))
      .where(and(isNull(approvals.decidedAt), where))
      .orderBy(asc(approvals.createdAt), asc(approvals.id))
      .all();
    return rows.flatMap(({ card, taskId }) => {
      const parsed = PendingApproval.safeParse({
        id: card.id,
        taskId,
        sessionId: card.sessionId,
        createdAt: card.createdAt,
        kind: card.kind,
        request: card.requestJson,
      });
      if (parsed.success) return [parsed.data];
      this.#deps.log.error({ approvalId: card.id, kind: card.kind }, 'stored card cannot be read, skipping it');
      return [];
    });
  }

  #announce(approvalId: string, sessionId: string, kind: CardKind): void {
    const row = this.#deps.db.select({ taskId: sessions.taskId }).from(sessions).where(eq(sessions.id, sessionId)).get();
    this.#deps.events.broadcast({ type: 'approval.created', approvalId, taskId: row?.taskId ?? null, sessionId, kind });
  }
}
