import { eq, inArray } from 'drizzle-orm';
import { canWrite } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { sessions, tasks } from '../db/schema.ts';
import type { MailboxService } from '../services/mailbox.ts';
import type { PlanLimitsService } from '../services/plan-limits.ts';
import type { RunnerHub } from '../services/runner-hub.ts';
import type { SessionEventsService } from '../services/session-events.ts';
import type { SettingsService } from '../services/settings.ts';
import { nextTurns } from './queue.ts';
import type { Hold, ModelHold, Waiting } from './queue.ts';

type Row = typeof sessions.$inferSelect;

export type TurnsDeps = {
  db: Db;
  settings: Pick<SettingsService, 'get'>;
  runner: Pick<RunnerHub, 'hello'>;
  planLimits: Pick<PlanLimitsService, 'holdNewWorkers'>;
  events: Pick<SessionEventsService, 'unsent'>;
  mailbox: Pick<MailboxService, 'waiting'>;
  ollamaAnswers: () => Promise<boolean>;
  /** Why no turn may begin on this model now, or null. */
  modelHold: (model: string) => ModelHold | null;
  /** Keys of the workers whose report a new worker still waits for. */
  waitsFor: (worker: Row) => string[];
  /** It waits for such a report, now as before: main may have to know. */
  waitsForReport: (sessionId: string) => void;
  /** It is the turn of a session that waited: it has the lock and a slot from now on. */
  begin: (sessionId: string) => void;
  /** After every look at the queue, whether it let anybody in or not: why a session waits may have changed. */
  checked?: () => void;
  /** How often to look again while something waits. */
  checkMs?: number;
};

/** One message, or several, on their way to a session. */
export type Sending = {
  /** The runner has taken one, so a turn runs, whatever was said before. `over`: it had taken it earlier, and that turn is over. */
  sent: (over?: boolean) => void;
  /** Nothing more is on its way. True when the runner has said that the turn is over since. */
  done: () => boolean;
};

const CHECK_MS = 30_000;

/**
 * Who is in a turn, and who waits for one (DESIGN.md "Worker, คิว และ write lock"). A turn counts from
 * before its snapshot until the runner says that it is over. Nothing about it is stored: after a restart
 * the runner says who is in a turn, and the database who waits. The lock and the slots follow from that,
 * so neither can be held by something that is gone.
 */
export class Turns {
  readonly #deps: TurnsDeps;
  readonly #inTurn = new Set<string>();
  /** Those that app is sending something, from the moment they were let in. */
  readonly #sending = new Map<string, { over: boolean }>();
  /** How many restores are being done, by workspace. */
  readonly #restoring = new Map<string, number>();
  /** The runner has said who is in a turn. */
  #ready = false;
  #ollama: { answers: boolean; at: number } = { answers: false, at: 0 };
  #askingOllama = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: TurnsDeps) {
    this.#deps = deps;
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#ready = false;
  }

  has(sessionId: string): boolean {
    return this.#inTurn.has(sessionId);
  }

  /** The runner has said who is in a turn, since it last connected. */
  get isReady(): boolean {
    return this.#ready;
  }

  /** The runner has connected. Nothing begins until `ready`. */
  connected(): void {
    this.#ready = false;
  }

  /** The runner has said who is in a turn. What app is sending now came after that. */
  ready(inTurn: readonly string[]): void {
    for (const id of this.#inTurn) if (!this.#sending.has(id)) this.#inTurn.delete(id);
    for (const id of inTurn) this.#inTurn.add(id);
    this.#ready = true;
  }

  /** Gives a session the lock and a slot when it may begin now. Whoever may not has to wait as `queued`. */
  begin(sessionId: string): boolean {
    const row = this.#rows([sessionId])[0];
    if (!row || this.#next([row]).get(sessionId) !== null) return false;
    this.#letIn(sessionId);
    return true;
  }

  #letIn(sessionId: string): void {
    this.#inTurn.add(sessionId);
    this.#sending.set(sessionId, { over: false });
  }

  /** Claude Code has started one, whether app knew of it or not. */
  began(sessionId: string): void {
    this.#inTurn.add(sessionId);
  }

  /**
   * The runner says that the turn is over, or the process is gone. False while a message is on its way: it
   * was said about the turn before, because the runner answers a message as soon as it has it.
   */
  over(sessionId: string): boolean {
    const sending = this.#sending.get(sessionId);
    if (sending) sending.over = true;
    else this.#inTurn.delete(sessionId);
    return !sending;
  }

  /** Before the first message of a turn, or before one that joins a turn. A turn that got no message has not begun. */
  sending(sessionId: string, joins: boolean): Sending {
    const state = { over: false };
    let running = joins;
    this.#sending.set(sessionId, state);
    return {
      sent: (over = false) => {
        running = true;
        state.over = over;
      },
      done: () => {
        this.#sending.delete(sessionId);
        if (running && !state.over) return false;
        this.#inTurn.delete(sessionId);
        if (!running) this.check();
        return running;
      },
    };
  }

  /** A turn that was given to a session which does not want it any more. */
  giveBack(sessionId: string): void {
    this.#sending.delete(sessionId);
    this.#inTurn.delete(sessionId);
    this.check();
  }

  /** The sessions that may be changing files in a workspace now, also those of other tasks. */
  writersIn(workspaceId: string): Row[] {
    return this.#rows([...this.#inTurn]).flatMap((row) => (row.workspaceId === workspaceId && writes(row.session) ? [row.session] : []));
  }

  /** Does something to the files of a workspace that no turn may run beside. Null when one does, or when nobody knows. */
  restore<T>(workspaceId: string, run: () => Promise<T>): Promise<T> | null {
    if (!this.#ready || this.writersIn(workspaceId).length > 0) return null;
    const count = (by: number) => this.#restoring.set(workspaceId, (this.#restoring.get(workspaceId) ?? 0) + by);
    count(1);
    return run().finally(() => {
      count(-1);
      this.check();
    });
  }

  /** Why each session that is `queued` waits, as `check` acts on it. Null: it begins now. */
  holds(): Map<string, Hold | null> {
    return this.#next(this.#queued());
  }

  /** Why a session that is `queued` waits. Null when it begins now. */
  holdOf(sessionId: string): Hold | null {
    return this.holds().get(sessionId) ?? null;
  }

  /** Lets everybody begin who may. After every change, and every 30 seconds while somebody waits. */
  check(): void {
    this.#check();
    this.#deps.checked?.();
  }

  #check(): void {
    clearTimeout(this.#timer);
    if (!this.#ready) return;
    const queued = this.#queued();
    if (queued.length === 0) return;
    const next = this.#next(queued);
    for (const [id, hold] of next) {
      if (hold !== null) continue;
      this.#letIn(id);
      this.#deps.begin(id);
    }
    for (const [id, hold] of next) if (hold === 'depends_on') this.#deps.waitsForReport(id);
    const holds = [...next.values()];
    if (holds.includes('ollama')) this.#askOllama();
    if (holds.some((hold) => hold !== null)) {
      this.#timer = setTimeout(() => this.check(), this.#checkMs);
      this.#timer.unref();
    }
  }

  get #checkMs(): number {
    return this.#deps.checkMs ?? CHECK_MS;
  }

  #askOllama(): void {
    if (this.#askingOllama) return;
    this.#askingOllama = true;
    void this.#deps
      .ollamaAnswers()
      .catch(() => false)
      .then((answers) => {
        this.#askingOllama = false;
        this.#ollama = { answers, at: Date.now() };
        // When it does not answer, the next look is the timer's.
        if (answers) this.check();
      });
  }

  #next(rows: readonly Joined[]): Map<string, Hold | null> {
    const { planLimits, runner, settings } = this.#deps;
    const locked = [...this.#restoring].flatMap(([workspaceId, count]) => (count > 0 ? [workspaceId] : []));
    for (const row of this.#rows([...this.#inTurn])) if (row.workspaceId !== null && writes(row.session)) locked.push(row.workspaceId);
    return nextTurns(rows.map((row) => this.#waiting(row)), {
      ready: this.#ready && runner.hello !== null,
      inTurn: this.#inTurn,
      slots: settings.get('sessions.max_concurrent'),
      locked: new Set(locked),
      holdNewWorkers: planLimits.holdNewWorkers(),
      ollamaAnswers: this.#ollama.answers && Date.now() - this.#ollama.at < this.#checkMs,
    });
  }

  #waiting({ session, workspaceId }: Joined): Waiting {
    const { events, mailbox, modelHold, waitsFor } = this.#deps;
    const isNew = session.role === 'worker' && session.sdkSessionId === null;
    const came = [...events.unsent(session.id), ...mailbox.waiting(session.id)].map((m) => m.createdAt);
    return {
      id: session.id,
      role: session.role,
      workspaceId: workspaceId ?? '',
      writes: writes(session),
      // Its next turn begins on what the user has picked for it.
      model: modelHold(session.nextModel ?? session.model),
      local: session.provider === 'ollama',
      isNew,
      waitsFor: isNew ? waitsFor(session) : [],
      since: came.length > 0 ? Math.min(...came) : session.createdAt,
    };
  }

  #queued(): Joined[] {
    return this.#select().where(eq(sessions.status, 'queued')).all();
  }

  #rows(ids: string[]): Joined[] {
    return this.#select().where(inArray(sessions.id, ids)).all();
  }

  #select() {
    return this.#deps.db.select({ session: sessions, workspaceId: tasks.workspaceId }).from(sessions).innerJoin(tasks, eq(sessions.taskId, tasks.id));
  }
}

type Joined = { session: Row; workspaceId: string | null };
const writes = ({ configJson }: Row): boolean => configJson !== null && canWrite(configJson.tools);
