import { and, asc, eq, inArray } from 'drizzle-orm';
import { HARNESS_EVENT, HarnessMessageEvent, RPC_ERROR, RpcError } from '@harness/shared';
import type { RestoreResponse, SnapshotChangesResponse, SnapshotMessage, SnapshotSession, SnapshotsResponse } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { events, sessions, tasks, workspaces } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { SessionManager } from '../sessions/manager.ts';
import { lastTurnOf } from './restores.ts';
import type { RestoresService } from './restores.ts';
import type { RunnerHub } from './runner-hub.ts';
import { runnerError } from './workspaces.ts';

/** Longer than the runner lets a snapshot or a comparison take, also behind another one. */
const READ_TIMEOUT_MS = 120_000;
/** A restore looks at the files twice, and has 5 minutes to write them. */
const RESTORE_TIMEOUT_MS = 10 * 60_000;
/** Of a message on the list, which shows one line. */
const MESSAGE_MAX_CHARS = 200;

/**
 * The undo screen (DESIGN.md "ย้อนไฟล์ (undo)"). The runner has the snapshots; app knows whose turn
 * each one came before, and whether a session is writing in the workspace now. The snapshots
 * themselves are taken by the SessionManager, before a turn.
 */
export class UndoService {
  readonly #db: Db;
  readonly #runner: Pick<RunnerHub, 'request'>;
  readonly #sessions: Pick<SessionManager, 'writersIn' | 'restore'>;
  readonly #restores: Pick<RestoresService, 'run' | 'bySnapshot' | 'lastTurns'>;

  constructor(deps: { db: Db; runner: Pick<RunnerHub, 'request'>; sessions: Pick<SessionManager, 'writersIn' | 'restore'>; restores: Pick<RestoresService, 'run' | 'bySnapshot' | 'lastTurns'> }) {
    this.#db = deps.db;
    this.#runner = deps.runner;
    this.#sessions = deps.sessions;
    this.#restores = deps.restores;
  }

  async list(name: string): Promise<SnapshotsResponse> {
    const workspaceId = this.#workspaceId(name);
    const { snapshots } = await this.#runner.request('snapshot.list', { workspace: name }, { timeoutMs: READ_TIMEOUT_MS }).catch((error: unknown) => {
      throw toHttpError(error, 'workspace_folder_missing');
    });
    const turns = this.#restores.lastTurns(workspaceId);
    const points = snapshots.map((s) => ({ ...s, ...lastTurnOf(s, turns.get(s.id)) }));
    const known = this.#describe(points.flatMap((s) => s.sessionId ?? []));
    const busy = this.#describe(this.#sessions.writersIn(workspaceId).map((s) => s.id));
    const messages = this.#messages([...known.keys()]);
    const restored = this.#restores.bySnapshot(workspaceId);
    return {
      snapshots: points.map((s) => {
        const turn = turns.get(s.id);
        return {
          ...s,
          session: (s.sessionId !== null && known.get(s.sessionId)) || null,
          // Turns from before P3 step 4 did not store their snapshot: their message came right before it.
          message: turn ? shown(turn.payload) : (messages.findLast((m) => m.sessionId === s.sessionId && m.at <= s.takenAt)?.message ?? null),
          restore: restored.get(s.id) ?? null,
        };
      }),
      busy: [...busy.values()],
    };
  }

  async compare(name: string, id: string): Promise<SnapshotChangesResponse> {
    this.#workspaceId(name);
    return this.#runner.request('snapshot.compare', { workspace: name, id }, { timeoutMs: READ_TIMEOUT_MS }).catch((error: unknown) => {
      throw toHttpError(error, 'snapshot_not_found');
    });
  }

  /**
   * Not while a session is in a turn that can write: it would work on files that change under it. The
   * restore has the write lock of the workspace until it is stored, so such a turn waits for it in the
   * queue. The sessions of the workspace hear of it with their next message.
   */
  async restore(name: string, id: string, paths: string[]): Promise<RestoreResponse> {
    const workspaceId = this.#workspaceId(name);
    const restore = () => this.#runner.request('snapshot.restore', { workspace: name, id, paths }, { timeoutMs: RESTORE_TIMEOUT_MS });
    const done = this.#sessions.restore(workspaceId, () => this.#restores.run(workspaceId, id, restore));
    if (!done) {
      const [writer] = this.#sessions.writersIn(workspaceId);
      if (!writer) throw new HttpError(503, 'runner_offline', 'The runner is not connected.');
      throw new HttpError(409, 'workspace_busy', `The session ${writer.key ?? writer.id} is at work in workspaces/${name}. Stop it, or wait until it is done.`);
    }
    const { restored, failed, savedAs } = await done.catch((error: unknown) => {
      throw toHttpError(error, 'snapshot_not_found');
    });
    return { restored, failed, savedAs };
  }

  #workspaceId(name: string): string {
    const row = this.#db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.name, name)).get();
    if (!row) throw new HttpError(404, 'workspace_not_found', 'No such workspace.');
    return row.id;
  }

  /** Everything that was sent to these sessions, oldest first. */
  #messages(ids: readonly string[]): { sessionId: string; at: number; message: SnapshotMessage }[] {
    return this.#db
      .select({ sessionId: events.sessionId, at: events.createdAt, payload: events.payloadJson })
      .from(events)
      .where(and(inArray(events.sessionId, [...ids]), eq(events.type, HARNESS_EVENT.message)))
      .orderBy(asc(events.id))
      .all()
      .map(({ sessionId, at, payload }) => ({ sessionId, at, message: shown(payload) }));
  }

  #describe(ids: readonly string[]): Map<string, SnapshotSession> {
    const rows = this.#db
      .select({ id: sessions.id, role: sessions.role, key: sessions.key, taskId: tasks.id, taskTitle: tasks.title })
      .from(sessions)
      .innerJoin(tasks, eq(sessions.taskId, tasks.id))
      .where(inArray(sessions.id, [...new Set(ids)]))
      .all();
    return new Map(rows.map((row) => [row.id, row]));
  }
}

/** A message as the list shows it. */
function shown(payload: unknown): SnapshotMessage {
  const { restored: _restored, snapshot: _snapshot, text, ...message } = HarnessMessageEvent.parse(payload);
  return { ...message, text: firstLine(text) };
}

/** The start of a text, on one line. Not half of a character that takes two. */
const firstLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');

/** `missing`: what it means that the runner refuses the parameters. The names themselves are valid. */
function toHttpError(error: unknown, missing: 'workspace_folder_missing' | 'snapshot_not_found'): HttpError {
  if (error instanceof RpcError && error.code === RPC_ERROR.INVALID_PARAMS) return new HttpError(404, missing, error.message);
  if (error instanceof RpcError && error.code === RPC_ERROR.TIMEOUT) return new HttpError(504, 'snapshot_timeout', error.message);
  return runnerError(error);
}
