import { and, asc, eq, gt, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { RESTORE_NOTICE_MAX_PATHS } from '@harness/shared';
import type { RestoreNotice, RestoreResult, WrittenFile } from '@harness/shared';
import { dataBlock, visible } from '../data-block.ts';
import type { Db } from '../db/client.ts';
import { events, restores, sessions, tasks } from '../db/schema.ts';

/** One restore as a session reads it. */
export type Restored = { /** "before turn 4" */ label: string; files: readonly WrittenFile[] };

/**
 * What the user has restored, and which session knows of it (DESIGN.md "แจ้ง session หลังย้อนไฟล์").
 * Every restore is a row, and `sessions.restores_seen` is the last one that a session was told of.
 */
export class RestoresService {
  readonly #db: Db;
  /** Restores that are being done, by workspace. */
  readonly #running = new Map<string, Promise<unknown>>();

  constructor(db: Db) {
    this.#db = db;
  }

  /** Does a restore, and stores what it wrote before anybody who waits for it goes on. */
  run(workspaceId: string, restore: () => Promise<RestoreResult>): Promise<RestoreResult> {
    const result = restore().then((done) => {
      if (done.written.length > 0) {
        const { sessionId, written: filesJson, savedAs, takenAt: restoredTo } = done;
        this.#db.insert(restores).values({ workspaceId, sessionId, turn: this.#turnAfter(done), filesJson, savedAs, restoredTo }).run();
      }
      return done;
    });
    const running = Promise.allSettled([this.#running.get(workspaceId), result]);
    this.#running.set(workspaceId, running);
    void running.then(() => {
      if (this.#running.get(workspaceId) === running) this.#running.delete(workspaceId);
    });
    return result;
  }

  /**
   * What a session has to be told with its next message, once no restore is under way any more. All
   * of it since the session began when it has not read a message yet (`begun`). `told` is for when the
   * message has been sent: until then the next one would carry the same again.
   */
  async since(sessionId: string, begun: boolean): Promise<{ notice: RestoreNotice | null; told: () => void }> {
    const session = this.#db
      .select({ id: sessions.id, taskId: sessions.taskId, seen: sessions.restoresSeen, createdAt: sessions.createdAt, workspaceId: tasks.workspaceId })
      .from(sessions)
      .innerJoin(tasks, eq(sessions.taskId, tasks.id))
      .where(eq(sessions.id, sessionId))
      .get();
    if (!session) throw new Error(`no session ${sessionId}`);
    await this.#running.get(session.workspaceId);
    const rows = this.#db
      .select({ id: restores.id, files: restores.filesJson, turn: restores.turn, sessionId: restores.sessionId, key: sessions.key, taskId: sessions.taskId })
      .from(restores)
      .leftJoin(sessions, eq(restores.sessionId, sessions.id))
      .where(and(eq(restores.workspaceId, session.workspaceId), gt(restores.id, begun ? session.seen : 0), gte(restores.createdAt, session.createdAt)))
      .orderBy(asc(restores.id))
      .all();
    const last = rows.at(-1)?.id;
    return {
      notice: restoreNotice(rows.map((row) => ({ label: labelFor(session, row), files: row.files }))),
      told: () => {
        if (last !== undefined) this.#db.update(sessions).set({ restoresSeen: last }).where(eq(sessions.id, sessionId)).run();
      },
    };
  }

  /**
   * For the undo screen: the snapshots that hold the files as they were before a restore, with when the
   * one was taken that it went to and how many files it changed. Of several restores, the last.
   */
  bySnapshot(workspaceId: string): Map<string, { to: number; files: number }> {
    const rows = this.#db
      .select({ id: restores.savedAs, to: restores.restoredTo, files: sql<number>`json_array_length(${restores.filesJson})` })
      .from(restores)
      .where(and(eq(restores.workspaceId, workspaceId), isNotNull(restores.savedAs)))
      .orderBy(asc(restores.id))
      .all();
    return new Map(rows.map(({ id, to, files }) => [id!, { to: to!, files }]));
  }

  /** The turn that a snapshot came before: Claude Code sends system/init at the start of every one. */
  #turnAfter({ sessionId, takenAt }: RestoreResult): number | null {
    if (sessionId === null || !this.#db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).get()) return null;
    const before = this.#db
      .select({ count: sql<number>`count(*)` })
      .from(events)
      .where(and(eq(events.sessionId, sessionId), eq(events.type, 'system'), sql`json_extract(${events.payloadJson}, '$.subtype') = 'init'`, lt(events.createdAt, takenAt)))
      .get();
    return (before?.count ?? 0) + 1;
  }
}

type Reader = { id: string; taskId: string };
type Source = { sessionId: string | null; turn: number | null; key: string | null; taskId: string | null };

/** Which turn it was, from where the reader stands. Another task's names are none of its business. */
function labelFor(reader: Reader, { sessionId, turn, key, taskId }: Source): string {
  if (sessionId === null) return 'before an earlier restore';
  if (turn === null) return 'before a turn of a session that is gone';
  if (sessionId === reader.id) return `before turn ${turn}`;
  return `before turn ${turn} of ${taskId === reader.taskId && key !== null && /^[\w-]+$/.test(key) ? key : 'a session of another task'}`;
}

const CHANGES = ['brought_back', 'changed_back', 'deleted'] as const;

/** The net result of restores, oldest first. Null when every file is as it was before the first of them. */
export function restoreNotice(restored: readonly Restored[]): RestoreNotice | null {
  const net = new Map<string, WrittenFile & { label: string }>();
  for (const { label, files } of restored) {
    for (const { path, before, after } of files) net.set(path, { path, before: net.has(path) ? net.get(path)!.before : before, after, label });
  }
  const left = [...net.values()].filter((file) => file.before !== file.after);
  if (left.length === 0) return null;
  const changeOf = ({ before, after }: WrittenFile) => (after === null ? 'deleted' : before === null ? 'brought_back' : 'changed_back');
  const files = left
    .map((file) => ({ path: file.path, change: changeOf(file) }) as const)
    .sort((a, b) => CHANGES.indexOf(a.change) - CHANGES.indexOf(b.change) || (a.path < b.path ? -1 : 1));
  const labels = new Set(left.map((file) => file.label));
  return {
    from: [...new Set(restored.map((r) => r.label))].filter((label) => labels.has(label)),
    files: files.slice(0, RESTORE_NOTICE_MAX_PATHS),
    total: files.length,
  };
}

/** The text of a message as the session gets it. */
export function withNotice(text: string, notice: RestoreNotice | null): string {
  if (!notice) return text;
  const lines = [
    `The user restored these files to how they were ${notice.from.length === 1 ? notice.from[0] : 'at several earlier points'}. ` +
      "This was the user's choice: treat the files as they are now, read them again before you rely on or edit them, and do not redo the undone changes unless the user asks.",
    // The files are named by whoever made them: one line each, whatever is in the name.
    ...notice.files.map(({ path, change }) => `- ${change.replace('_', ' ')}: ${visible(path)}`),
    ...(notice.total > notice.files.length ? [`- and ${notice.total - notice.files.length} more`] : []),
  ];
  return `${dataBlock('files_restored', lines.join('\n'), ` snapshot="${notice.from.join(', ')}"`)}\n\n${text}`;
}
