import { and, asc, desc, eq, gt, inArray, isNull, isNotNull, or } from 'drizzle-orm';
import type { FromMain, Report } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { mailbox } from '../db/schema.ts';
import { newId } from '../ids.ts';

/** `by` the harness: the worker did not hand in one itself. */
export type WorkerReport = Report & { by: 'worker' | 'harness' };
export type Mail = { type: FromMain | 'question'; body: { text: string } } | { type: 'report'; body: WorkerReport };
/** `from` is null for what app says in its own voice: the reminder of a missing report. */
export type MailRow = Mail & { id: string; from: string | null; to: string; createdAt: number };

type Between = { worker: string; main: string };

/**
 * What main and its workers say to each other (DESIGN.md `mailbox`). A row is delivered once the
 * receiver's Claude Code has taken it, so what waits outlives a restart. The ids grow with time.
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

  /** The newest that went between a worker and main, either way. App's own reminders do not count. */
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
