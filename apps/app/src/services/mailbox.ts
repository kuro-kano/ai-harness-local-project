import { and, asc, desc, eq, gt, inArray, isNull, isNotNull, or } from 'drizzle-orm';
import type { FromMain, PlanDeltaResult, Report } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { mailbox } from '../db/schema.ts';
import { newId } from '../ids.ts';

/** `by` the harness: the worker did not hand in one itself. */
export type WorkerReport = Report & { by: 'worker' | 'harness' };
/** `held` tells main that the worker with that key waits for one that reported blocked. Its text is made when it is sent. */
export type Mail =
  | { type: FromMain | 'question'; body: { text: string } }
  | { type: 'report'; body: WorkerReport }
  | { type: 'held'; body: { worker: string } }
  /** The user's answer to a Plan delta card: `text` for main, the rest for the line in its transcript. */
  | { type: 'approval_result'; body: PlanDeltaResult & { text: string } }
  /** A Plan delta card that Stop task or Done took back. Only ever goes along with another message (`ridesAlong`). */
  | { type: 'withdrawn'; body: PlanDeltaResult & { outcome: 'withdrawn'; text: string } };
/** `from` is null for what app says in its own voice: the reminder of a missing report, `held`, `approval_result` and `withdrawn`. */
export type MailRow = Mail & { id: string; from: string | null; to: string; createdAt: number };

/**
 * A line that goes to its receiver only with the next message that it gets for another reason: it never
 * wakes the receiver, and is not on its way to it (DESIGN.md "Plan delta card", decision 6).
 */
export const ridesAlong = (row: MailRow): row is Extract<MailRow, { type: 'withdrawn' }> => row.type === 'withdrawn';

type Between = { worker: string; main: string };

/**
 * What main and its workers say to each other (DESIGN.md `mailbox`). A row is delivered once it is in the
 * receiver's transcript, from where it is sent, so what waits outlives a restart. The ids grow with time.
 */
export class MailboxService {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** `delivered`: it is in the receiver's transcript already, and is sent from there. */
  add({ taskId, from, to, type, body }: Mail & { taskId: string; from: string | null; to: string }, delivered = false): void {
    const now = Date.now();
    this.#db
      .insert(mailbox)
      .values({ id: newId(), taskId, fromSession: from, toSession: to, type, bodyJson: body, createdAt: now, deliveredAt: delivered ? now : null })
      .run();
  }

  /** What a session has not been sent yet, oldest first. */
  waiting(to: string): MailRow[] {
    return this.#db.select().from(mailbox).where(and(eq(mailbox.toSession, to), isNull(mailbox.deliveredAt))).orderBy(asc(mailbox.id)).all().map(toMail);
  }

  /** The sessions that something waits for. */
  receivers(): string[] {
    return this.#db.selectDistinct({ id: mailbox.toSession }).from(mailbox).where(and(isNull(mailbox.deliveredAt), isNotNull(mailbox.toSession))).all().map((row) => row.id!);
  }

  delivered(rows: readonly MailRow[]): void {
    this.#db.update(mailbox).set({ deliveredAt: Date.now() }).where(inArray(mailbox.id, rows.map((row) => row.id))).run();
  }

  /** They were on their way, and the receiver does not have them. */
  waitAgain(rows: readonly MailRow[]): void {
    this.#db.update(mailbox).set({ deliveredAt: null }).where(inArray(mailbox.id, rows.map((row) => row.id))).run();
  }

  /** Takes back what has not been sent and is not true any more. */
  remove(rows: readonly MailRow[]): void {
    this.#db.delete(mailbox).where(inArray(mailbox.id, rows.map((row) => row.id))).run();
  }

  /** What main has been told about a held worker since that report, or will be. Its answers of spawn_worker count too. */
  heldSince(main: string, worker: string, report: MailRow): { told: boolean } | null {
    const rows = this.#db.select().from(mailbox).where(and(eq(mailbox.toSession, main), eq(mailbox.type, 'held'), gt(mailbox.id, report.id))).all();
    const about = rows.filter((row) => (row.bodyJson as { worker: string }).worker === worker);
    return about.length > 0 ? { told: about.some((row) => row.deliveredAt !== null) } : null;
  }

  /** The newest that went between a worker and main, either way. App's own words do not count. */
  last({ worker, main }: Between): MailRow | null {
    const row = this.#db
      .select()
      .from(mailbox)
      .where(or(and(eq(mailbox.fromSession, worker), eq(mailbox.toSession, main)), and(eq(mailbox.fromSession, main), eq(mailbox.toSession, worker))))
      .orderBy(desc(mailbox.id))
      .limit(1)
      .get();
    return row ? toMail(row) : null;
  }

  /** The last report of a worker, its own or the one that app wrote for it. */
  lastReport(worker: string): Extract<MailRow, { type: 'report' }> | null {
    const row = this.#db
      .select()
      .from(mailbox)
      .where(and(eq(mailbox.fromSession, worker), eq(mailbox.type, 'report')))
      .orderBy(desc(mailbox.id))
      .limit(1)
      .get();
    return row ? (toMail(row) as Extract<MailRow, { type: 'report' }>) : null;
  }

  /** The user's newest answer to a Plan delta card about this worker of the task. */
  lastDecision(taskId: string, key: string): Extract<MailRow, { type: 'approval_result' }> | null {
    const rows = this.#db.select().from(mailbox).where(and(eq(mailbox.taskId, taskId), eq(mailbox.type, 'approval_result'))).orderBy(desc(mailbox.id)).all();
    const row = rows.find((one) => (one.bodyJson as PlanDeltaResult).key === key);
    return row ? (toMail(row) as Extract<MailRow, { type: 'approval_result' }>) : null;
  }

  /** What main gave a worker to start with, oldest first. More than one: main has started it again. */
  briefs(worker: string): (MailRow & { body: { text: string } })[] {
    const rows = this.#db.select().from(mailbox).where(and(eq(mailbox.toSession, worker), eq(mailbox.type, 'brief'))).orderBy(asc(mailbox.id)).all();
    return rows.map((row) => toMail(row) as MailRow & { body: { text: string } });
  }

  /** Whether app has reminded a worker since that row. */
  reminded(worker: string, since: MailRow): boolean {
    const row = this.#db
      .select({ id: mailbox.id })
      .from(mailbox)
      .where(and(eq(mailbox.toSession, worker), isNull(mailbox.fromSession), gt(mailbox.id, since.id)))
      .limit(1)
      .get();
    return row !== undefined;
  }
}

/** Only this service writes the table, so the body is of the kind that `type` says. */
const toMail = ({ id, fromSession, toSession, type, bodyJson, createdAt }: typeof mailbox.$inferSelect) =>
  ({ id, from: fromSession, to: toSession, type, body: bodyJson, createdAt }) as MailRow;
