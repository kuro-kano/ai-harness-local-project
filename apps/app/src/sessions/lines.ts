import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { HARNESS_EVENT, PlanDeltaRequest, SessionLimit } from '@harness/shared';
import type { NodeCard, NodeState, PendingApproval, PlanWorker, SessionNode, TaskLine, TaskStatus } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { approvals, sessions, tasks } from '../db/schema.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import type { EventsHub } from '../services/events-hub.ts';
import type { MailboxService } from '../services/mailbox.ts';
import type { PlanLimitsService } from '../services/plan-limits.ts';
import type { SessionEventsService } from '../services/session-events.ts';
import type { Missing } from './protocol.ts';
import type { Hold } from './queue.ts';

type Row = typeof sessions.$inferSelect;
type DeltaCard = Extract<PendingApproval, { kind: 'plan_delta' }>;
type OwnCard = Exclude<PendingApproval, { kind: 'plan_delta' }>;

export type SessionLinesDeps = {
  db: Db;
  hub: Pick<EventsHub, 'broadcast'>;
  approvals: Pick<ApprovalsService, 'pendingForTask'>;
  mailbox: Pick<MailboxService, 'last'>;
  events: Pick<SessionEventsService, 'last'>;
  planLimits: Pick<PlanLimitsService, 'resetsAt'>;
  /** The workers of the plan that the user approved, as they edited it, in its order. */
  plannedWorkers: (taskId: string) => readonly PlanWorker[];
  /** The workers whose report a new worker still waits for, and why none that it can use has come. */
  missing: (worker: Row) => Missing[];
  /** Why each `queued` session waits, as the queue acts on it (`Turns.holds`). */
  holds: () => Map<string, Hold | null>;
  /** The sessions in a turn that may be changing files in a workspace, of every task. */
  writersIn: (workspaceId: string) => Row[];
  /** Nothing in the task goes on by itself, leaving out the sessions `besides` (`Rounds.atRest`). */
  atRest: (taskId: string, besides?: readonly string[]) => boolean;
};

/** What is the same for every node of a task. */
type Task = { id: string; workspaceId: string | null; holds: Map<string, Hold | null>; pending: PendingApproval[] };

const WORKING: NodeState = { kind: 'working' };
const STATUS: NodeState = { kind: 'status' };
/** The states of a worker that main will hear from by itself. */
const AT_WORK: readonly NodeState['kind'][] = ['working', 'approval', 'depends_on', 'limit', 'lock', 'queued'];

/** The tasks whose line in the rail can change without a change of a status. */
const OPEN: readonly TaskStatus[] = ['running', 'waiting'];

/**
 * What each node of a task's session line says (DESIGN.md "Session line"): what the session does, else why
 * it waits, the first of these that applies: its card waits for the user, the user refused it, it is held,
 * what holds it in the queue, main has not asked for it. Worked out from the database and from what the
 * queue knows, and never stored, so after a restart of app it comes out the same. The browser is told when
 * it changes, and only then, although the queue is looked at all the time. The task's line in the rail comes
 * from the same nodes, and is told in the same way.
 */
export class SessionLines {
  readonly #deps: SessionLinesDeps;
  /** What the browser was last given or told, by task, as JSON. */
  readonly #known = new Map<string, string>();
  /** The same for the task's line in the rail. */
  readonly #listed = new Map<string, string>();
  #soon: ReturnType<typeof setImmediate> | undefined;
  #closed = false;

  constructor(deps: SessionLinesDeps) {
    this.#deps = deps;
  }

  /** App shuts down: what still happens meanwhile is told to nobody. */
  close(): void {
    this.#closed = true;
    clearImmediate(this.#soon);
    this.#soon = undefined;
  }

  /** For the browser: a change is measured against what it is given now. */
  served(taskId: string): SessionNode[] {
    const nodes = this.of(taskId);
    this.#known.set(taskId, JSON.stringify(nodes));
    return nodes;
  }

  /** The same for the lines of the rail, by task. */
  listed(tasks: readonly { id: string; status: TaskStatus }[]): Map<string, TaskLine> {
    const queue = tasks.some((task) => OPEN.includes(task.status)) ? this.#deps.holds() : undefined;
    return new Map(
      tasks.map(({ id, status }) => {
        const line = this.line(id, status, queue);
        if (OPEN.includes(status)) this.#listed.set(id, JSON.stringify(line));
        else this.#listed.delete(id);
        return [id, line];
      }),
    );
  }

  /**
   * Something may have changed. Soon, once for all that happens until then, every task that the browser has
   * read whose line is not what it was given is announced, so that the browser reads it again.
   */
  watch(): void {
    if (this.#soon || this.#closed || this.#known.size + this.#listed.size === 0) return;
    this.#soon = setImmediate(() => {
      this.#soon = undefined;
      this.#announce();
    });
  }

  #announce(): void {
    const { db, holds, hub } = this.#deps;
    const ids = [...new Set([...this.#known.keys(), ...this.#listed.keys()])];
    const open = db.select({ id: tasks.id, status: tasks.status }).from(tasks).where(inArray(tasks.id, ids)).all();
    // Gone (8b deletes tasks).
    for (const id of ids) {
      if (open.some((task) => task.id === id)) continue;
      this.#known.delete(id);
      this.#listed.delete(id);
    }
    const queue = holds();
    for (const { id, status } of open) {
      // A closed task changes only by new work, which announces it.
      if (status === 'done' || status === 'cancelled') continue;
      const nodes = changed(this.#known, id, () => this.of(id, queue));
      const line = OPEN.includes(status) && changed(this.#listed, id, () => this.line(id, status, queue));
      if (nodes || line) hub.broadcast({ type: 'task.updated', taskId: id });
    }
  }

  /**
   * What the rail says about a task (DESIGN.md "บรรทัดของ task ใน rail"), the first that applies: what waits for
   * the user, main's error, a limit, who works, who was stopped, who has not started. A worker's error is not
   * among them: main got a report `blocked` about it.
   */
  line(taskId: string, status: TaskStatus, queue?: Map<string, Hold | null>): TaskLine {
    if (status === 'planning' || status === 'done' || status === 'cancelled') return { kind: 'status' };
    const rows = this.#deps.db.select().from(sessions).where(eq(sessions.taskId, taskId)).orderBy(asc(sessions.createdAt), asc(sessions.id)).all();
    const main = rows.find((row) => row.role === 'main');
    if (status === 'waiting') return this.#needs(taskId, rows);

    // An idle task has nobody at work and nobody in the queue.
    const nodes = status === 'running' ? this.of(taskId, queue) : [];
    const limited = nodes.flatMap(({ key, sessionId, state }) => (state.kind === 'limit' && sessionId !== null ? [{ key, sessionId, resetsAt: state.resetsAt }] : []));
    const goesOn = status === 'running' && !this.#deps.atRest(taskId, limited.map((one) => one.sessionId));
    if (main?.status === 'error') return { kind: 'error', goesOn };
    if (limited[0]) return { kind: 'limit', key: limited[0].key, resetsAt: limited[0].resetsAt, goesOn };
    if (goesOn) {
      const count = nodes.filter(({ state }) => state.kind === 'working').length;
      return count === 0 && nodes.some(({ state }) => state.kind === 'queued' || state.kind === 'lock') ? { kind: 'queued' } : { kind: 'working', count };
    }
    if (main?.status === 'interrupted') return { kind: 'interrupted', keys: ['main'] };
    const stopped = rows.filter((row) => row.status === 'interrupted').map((row) => row.key!);
    if (stopped.length > 0) return { kind: 'interrupted', keys: stopped };
    const held = nodes.filter(({ sessionId }) => rows.some((row) => row.id === sessionId && row.status === 'queued')).map((node) => node.key);
    return held.length > 0 ? { kind: 'held', keys: held } : { kind: 'idle' };
  }

  /** The oldest card, by the session that waits at it, or by the worker that it starts. */
  #needs(taskId: string, rows: readonly Row[]): TaskLine {
    const cards = this.#deps.approvals.pendingForTask(taskId);
    const card = cards[0];
    // Answered just now: the status follows at once.
    if (!card) return { kind: 'working', count: rows.filter((row) => row.status === 'running').length };
    const more = cards.length - 1;
    if (isDelta(card)) return { kind: 'needs', key: card.request.key, card: card.request.planned ? 'start' : 'approve', more };
    return { kind: 'needs', key: rows.find((row) => row.id === card.sessionId)?.key ?? 'main', card: card.kind, more };
  }

  /** Main, the workers of the approved plan in its order, then those outside it as they came. Empty before main exists. */
  of(taskId: string, queue = this.#deps.holds()): SessionNode[] {
    const { approvals: cards, db, plannedWorkers } = this.#deps;
    const rows = db.select().from(sessions).where(eq(sessions.taskId, taskId)).orderBy(asc(sessions.createdAt), asc(sessions.id)).all();
    const main = rows.find((row) => row.role === 'main');
    if (!main) return [];
    const task: Task = {
      id: taskId,
      workspaceId: db.select({ workspaceId: tasks.workspaceId }).from(tasks).where(eq(tasks.id, taskId)).get()?.workspaceId ?? null,
      holds: queue,
      pending: cards.pendingForTask(taskId),
    };
    const workers = rows.filter((row) => row.role === 'worker' && row.key !== null);
    const opened = this.#opened(taskId);
    const plan = plannedWorkers(taskId);
    const planned = plan.map((w) => w.key);
    // Outside the plan, by when each first came: its first card, or its session.
    const came = new Map<string, number>();
    for (const { key, at } of [...opened, ...workers.map((w) => ({ key: w.key!, at: w.createdAt }))]) {
      if (!planned.includes(key)) came.set(key, Math.min(at, came.get(key) ?? at));
    }
    const outside = [...came].sort(([a, at], [b, bt]) => at - bt || (a < b ? -1 : 1)).map(([key]) => key);

    const nodes = [...planned, ...outside].map((key): SessionNode => {
      const worker = workers.find((w) => w.key === key);
      if (worker) return { key, sessionId: worker.id, agent: worker.agent, state: this.#worker(worker, task) };
      const agent = plan.find((w) => w.key === key)?.agent ?? opened.filter((one) => one.key === key).at(-1)?.agent ?? '';
      return { key, sessionId: null, agent, state: this.#notStarted(key, task, opened) };
    });
    const busy = nodes.filter(({ sessionId, state }) => AT_WORK.includes(state.kind) || (state.kind === 'status' && workers.find((w) => w.id === sessionId)?.status === 'idle'));
    return [{ key: 'main', sessionId: main.id, agent: main.agent, state: this.#main(main, task, busy.map((node) => node.key)) }, ...nodes];
  }

  /**
   * Main is never held by a slot, nor by reports. While a Plan delta card waits, main is idle but the task waits
   * for the user (DESIGN.md "Plan delta card", decision 6), so its line names the cards.
   */
  #main(main: Row, task: Task, busy: string[]): NodeState {
    if (main.status === 'running') return WORKING;
    const own = this.#ownCard(main, task);
    if (own) return own;
    const cards = task.pending.filter(isDelta).map(({ request }): NodeCard => ({ key: request.key, planned: request.planned }));
    if (cards.length > 0) return { kind: 'cards', cards };
    if (main.status === 'queued') return this.#queued(main, task);
    if (main.status === 'limited') return this.#limited(main);
    // At rest nobody works for main, also when a worker waits for one that is held.
    if (main.status === 'idle' && busy.length > 0 && !this.#deps.atRest(task.id)) return { kind: 'waits_for', keys: busy };
    return STATUS;
  }

  #worker(worker: Row, task: Task): NodeState {
    switch (worker.status) {
      case 'running':
        return WORKING;
      case 'waiting':
        return this.#ownCard(worker, task) ?? STATUS;
      case 'queued': {
        // Only a new worker waits for reports, as in the queue.
        const missing = worker.sdkSessionId === null ? this.#deps.missing(worker) : [];
        const blocked = keysOf(missing, 'blocked');
        const refused = keysOf(missing, 'refused');
        if (blocked.length > 0 || refused.length > 0) return { kind: 'held', blocked, refused };
        return this.#queued(worker, task, missing);
      }
      case 'limited':
        return this.#limited(worker);
      case 'idle':
      case 'done': {
        const last = this.#deps.mailbox.last({ worker: worker.id, main: worker.parentId! });
        if (last?.type === 'question') return { kind: 'asked' };
        if (last?.type === 'report') return { kind: 'reported', status: last.body.status };
        return STATUS;
      }
      default:
        return STATUS;
    }
  }

  /**
   * A worker without a session: its card waits, the user refused it, or main has not asked for it. The newest
   * card counts: one that was withdrawn after a refusal leaves a worker that has not started.
   */
  #notStarted(key: string, task: Task, opened: Opened[]): NodeState {
    const card = task.pending.filter(isDelta).find(({ request }) => request.key === key);
    if (card) return { kind: 'card', planned: card.request.planned };
    const newest = opened.filter((one) => one.key === key).at(-1);
    return newest?.refused ? { kind: 'refused', planned: newest.planned } : { kind: 'not_started' };
  }

  /** What holds it in the queue, as the queue itself acts on it. */
  #queued(row: Row, task: Task, missing: readonly Missing[] = []): NodeState {
    const hold = task.holds.get(row.id) ?? null;
    switch (hold) {
      case null:
        // It begins now.
        return WORKING;
      case 'depends_on':
        return missing.length > 0 ? { kind: 'depends_on', keys: missing.map((on) => on.key) } : WORKING;
      case 'limit':
        return { kind: 'limit', resetsAt: this.#deps.planLimits.resetsAt('five_hour') };
      case 'fable_share':
        return { kind: 'limit', resetsAt: this.#deps.planLimits.resetsAt('fable_share') };
      case 'lock':
        return { kind: 'lock', key: this.#writer(row, task) };
      default:
        return { kind: 'queued', hold };
    }
  }

  /** The key of the session of this task that has the write lock. Null when another task has it, or a restore. */
  #writer(row: Row, task: Task): string | null {
    if (task.workspaceId === null) return null;
    const writer = this.#deps.writersIn(task.workspaceId).find((other) => other.id !== row.id && other.taskId === row.taskId);
    return writer?.key ?? null;
  }

  #limited(row: Row): NodeState {
    const limit = SessionLimit.safeParse(this.#deps.events.last(row.id, HARNESS_EVENT.limited)?.payload).data;
    return { kind: 'limit', resetsAt: limit?.resetsAt ?? null };
  }

  /** The card that the session waits at: about a tool, a question or its budget. */
  #ownCard(row: Row, task: Task): NodeState | null {
    if (row.status !== 'waiting') return null;
    const card = task.pending.find((one): one is OwnCard => one.sessionId === row.id && !isDelta(one));
    return card ? { kind: 'approval', card: card.kind } : null;
  }

  /** Every Plan delta card that was opened in the task, answered or not, oldest first. */
  #opened(taskId: string): Opened[] {
    const rows = this.#deps.db
      .select({ request: approvals.requestJson, decision: approvals.decisionJson, at: approvals.createdAt })
      .from(approvals)
      .innerJoin(sessions, eq(sessions.id, approvals.sessionId))
      .where(and(eq(sessions.taskId, taskId), eq(approvals.kind, 'plan_delta')))
      .orderBy(asc(approvals.createdAt), asc(approvals.id))
      .all();
    return rows.flatMap(({ request, decision, at }) => {
      const read = OPENED.safeParse(request);
      return read.success ? [{ ...read.data, refused: REFUSED.safeParse(decision).success, at }] : [];
    });
  }
}

const OPENED = PlanDeltaRequest.pick({ key: true, agent: true, planned: true });
/** The user's answer "ไม่อนุมัติ" or "ไม่เริ่ม" (`ApprovalDecision`). A card that was withdrawn is `expired`. */
const REFUSED = z.object({ kind: z.literal('plan_delta'), decision: z.literal('refuse') });
type Opened = { key: string; agent: string; planned: boolean; refused: boolean; at: number };

/** Whether what the browser was given is not so any more, and what is so now is noted. False when it was given nothing. */
function changed(given: Map<string, string>, id: string, now: () => unknown): boolean {
  const before = given.get(id);
  if (before === undefined) return false;
  const text = JSON.stringify(now());
  given.set(id, text);
  return text !== before;
}

const isDelta = (card: PendingApproval): card is DeltaCard => card.kind === 'plan_delta';
const keysOf = (missing: readonly Missing[], why: Missing['why']) => missing.flatMap((on) => (on.why === why ? [on.key] : []));
