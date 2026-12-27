import { and, eq, isNull, ne } from 'drizzle-orm';
import { ACTIVE_STATUSES } from '@harness/shared';
import type { SessionStatus, TaskStatus } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { approvals, sessions, tasks } from '../db/schema.ts';
import type { EventsHub } from './events-hub.ts';

/** Writes session statuses, keeps the task's status in step and tells the browser. */
export class SessionStatusService {
  readonly #db: Db;
  readonly #events: Pick<EventsHub, 'broadcast'>;

  constructor(db: Db, events: Pick<EventsHub, 'broadcast'>) {
    this.#db = db;
    this.#events = events;
  }

  set(sessionId: string, status: SessionStatus): void {
    const row = this.#db
      .update(sessions)
      .set({ status })
      .where(and(eq(sessions.id, sessionId), ne(sessions.status, status)))
      .returning({ taskId: sessions.taskId })
      .get();
    if (!row) return;
    this.#events.broadcast({ type: 'session.updated', taskId: row.taskId, sessionId });
    this.refreshTask(row.taskId);
  }

  setTask(taskId: string, status: TaskStatus): void {
    const { changes } = this.#db.update(tasks).set({ status }).where(and(eq(tasks.id, taskId), ne(tasks.status, status))).run();
    if (changes > 0) this.#events.broadcast({ type: 'task.updated', taskId });
  }

  /**
   * The task waits for the user while a session does, and while a Plan delta card does, which no turn waits
   * behind (DESIGN.md "Plan delta card", decision 6). Called again whenever such a card opens or closes.
   */
  refreshTask(taskId: string): void {
    const statuses = this.#db.select({ status: sessions.status }).from(sessions).where(eq(sessions.taskId, taskId)).all().map((s) => s.status);
    if (statuses.includes('waiting') || this.#hasDeltaCard(taskId)) return this.setTask(taskId, 'waiting');
    if (statuses.some((s) => ACTIVE_STATUSES.includes(s))) return this.setTask(taskId, 'running');
    const task = this.#db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).get();
    // Closed by the user; only new work opens it again.
    if (task && task.status !== 'done' && task.status !== 'cancelled') this.setTask(taskId, 'idle');
  }

  #hasDeltaCard(taskId: string): boolean {
    const card = this.#db
      .select({ id: approvals.id })
      .from(approvals)
      .innerJoin(sessions, eq(sessions.id, approvals.sessionId))
      .where(and(eq(sessions.taskId, taskId), eq(approvals.kind, 'plan_delta'), isNull(approvals.decidedAt)))
      .get();
    return card !== undefined;
  }
}
