import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { HARNESS_EVENT, HarnessResultEvent } from '@harness/shared';
import type { SessionStatus } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { events, sessions, tasks } from '../db/schema.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import { ridesAlong } from '../services/mailbox.ts';
import type { MailboxService } from '../services/mailbox.ts';
import type { SessionEventsService } from '../services/session-events.ts';

type Row = typeof sessions.$inferSelect;

export type RoundsDeps = {
  db: Db;
  events: Pick<SessionEventsService, 'add' | 'last' | 'unsent'>;
  mailbox: Pick<MailboxService, 'waiting' | 'lastReport'>;
  approvals: Pick<ApprovalsService, 'pendingForTask'>;
  /** The runner has said who is in a turn. Before that nobody knows whether the work goes on. */
  ready: () => boolean;
  /** Whether its last turn is still running, or may be, also after Stop. */
  inTurn: (sessionId: string) => boolean;
  /** Keys of the workers whose report a new worker still waits for. */
  waitsFor: (worker: Row) => string[];
  /** Why mail alone does not wake it, or null. */
  holdsMail: (session: Row) => string | null;
};

/** At work as far as the database says: in a turn, at a card, or waiting for the plan limit to reset. */
const AT_WORK: readonly SessionStatus[] = ['running', 'waiting', 'limited'];
/** Tasks whose main may still get a result: of the others, main is not `idle`. */
const OPEN = ['running', 'waiting', 'idle'] as const;

/**
 * The result of a round of main (DESIGN.md "ผลของงาน"). It follows from the state of the task, never from
 * the wording: once the task is at rest, main's last text of the round is its result, unless the round was
 * stopped, or main has said nothing since the last message it got. App records it as an event in main's
 * transcript, which the web reads, so a reload, a second tab and a restart of app all show the same. It
 * stays the result until another message reaches main in that round.
 */
export class Rounds {
  readonly #deps: RoundsDeps;

  constructor(deps: RoundsDeps) {
    this.#deps = deps;
  }

  /**
   * Nothing goes on by itself: no session of the task is in a turn or on its way to one, no mail is on its
   * way, no card waits for the user, and nobody waits for the plan limit. A new worker that waits for the
   * report of another one does not count: of one that reported blocked, or of one that main has not
   * started. Main has been told, and only main or the user can change that. `besides`: sessions to leave out,
   * for whether anything else goes on.
   */
  atRest(taskId: string, besides: readonly string[] = []): boolean {
    if (this.#deps.approvals.pendingForTask(taskId).length > 0) return false;
    return this.#sessions(taskId).every((session) => besides.includes(session.id) || this.#still(session));
  }

  /**
   * Looks whether the task has come to rest with a result, and records it. Only once app has finished
   * reacting to what happened, and once the runner has said who is in a turn: a result recorded too early
   * would fold the page and unfold it again.
   */
  check(taskId: string): void {
    if (!this.#deps.ready() || !this.atRest(taskId)) return;
    const main = this.#sessions(taskId).find((s) => s.role === 'main');
    const seq = main && this.#result(taskId, main);
    if (!main || !seq) return;
    const recorded = HarnessResultEvent.safeParse(this.#deps.events.last(main.id, HARNESS_EVENT.result)?.payload).data;
    if (recorded?.seq !== seq) this.#deps.events.add(main.id, HARNESS_EVENT.result, { seq } satisfies HarnessResultEvent);
  }

  /** After the runner has said who is in a turn: every task that may have come to rest meanwhile. */
  checkAll(): void {
    const open = this.#deps.db
      .selectDistinct({ id: tasks.id })
      .from(tasks)
      .innerJoin(sessions, and(eq(sessions.taskId, tasks.id), eq(sessions.role, 'main')))
      .where(inArray(tasks.status, [...OPEN]))
      .all();
    for (const { id } of open) this.check(id);
  }

  #still(session: Row): boolean {
    const { events, inTurn, holdsMail, mailbox } = this.#deps;
    if (session.status === 'queued') return this.#waitsForReport(session);
    if (AT_WORK.includes(session.status) || inTurn(session.id)) return false;
    // What waits for a session that the user stopped goes with the next message or Resume.
    if (holdsMail(session)) return true;
    return events.unsent(session.id).length === 0 && mailbox.waiting(session.id).every(ridesAlong);
  }

  /** It has not been sent its brief, and waits for reports that may never come (DESIGN.md "report `blocked` พัก worker ที่รอมันอยู่"). */
  #waitsForReport(session: Row): boolean {
    return session.role === 'worker' && session.sdkSessionId === null && this.#deps.waitsFor(session).length > 0;
  }

  /**
   * The seq of main's text that is the result, or null. None after a round that was stopped, interrupted or
   * ended in an error, also of a worker that has not reported since, and none while main has not heard that
   * a card of its round was withdrawn: then main's last word is most likely that it waits.
   */
  #result(taskId: string, main: Row): number | null {
    if (main.status !== 'idle' || this.#deps.mailbox.waiting(main.id).some(ridesAlong)) return null;
    const workers = this.#sessions(taskId).filter((s) => s.role === 'worker');
    if (workers.some((w) => w.status === 'interrupted' || (w.status === 'error' && !this.#reportedSince(w)))) return null;
    return this.#lastText(main.id, this.#deps.events.last(main.id, HARNESS_EVENT.message)?.seq ?? 0);
  }

  /** App writes a report `blocked` for a worker that failed: then main has heard of it. */
  #reportedSince(worker: Row): boolean {
    const error = this.#deps.events.last(worker.id, HARNESS_EVENT.error);
    const report = this.#deps.mailbox.lastReport(worker.id);
    return report !== null && (error === null || report.createdAt >= error.createdAt);
  }

  /** The newest event after `after` with a text of main's, as the web shows it: not a subagent's, and not one that Claude Code wrote for a failed call. */
  #lastText(sessionId: string, after: number): number | null {
    const payload = events.payloadJson;
    const row = this.#deps.db
      .select({ seq: events.seq })
      .from(events)
      .where(
        and(
          eq(events.sessionId, sessionId),
          eq(events.type, 'assistant'),
          gt(events.seq, after),
          sql`json_extract(${payload}, '$.parent_tool_use_id') IS NULL`,
          sql`NOT (json_extract(${payload}, '$.error') IS NOT NULL AND json_extract(${payload}, '$.message.model') = '<synthetic>')`,
          sql`json_type(${payload}, '$.message.content') = 'array'`,
          // Not only spaces: the web leaves out a text that is all white space.
          sql`EXISTS (SELECT 1 FROM json_each(${payload}, '$.message.content') WHERE json_extract(value, '$.type') = 'text' AND trim(json_extract(value, '$.text'), ' ' || char(9, 10, 13)) != '')`,
        ),
      )
      .orderBy(desc(events.seq))
      .limit(1)
      .get();
    return row?.seq ?? null;
  }

  #sessions(taskId: string): Row[] {
    return this.#deps.db.select().from(sessions).where(eq(sessions.taskId, taskId)).all();
  }
}
