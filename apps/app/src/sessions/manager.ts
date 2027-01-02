import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import {
  ACTIVE_STATUSES,
  HARNESS_EVENT,
  HarnessMessageEvent,
  HarnessModelEvent,
  HarnessNotRunEvent,
  PLAN_TITLE_MAX,
  RESUMABLE_STATUSES,
  RPC_ERROR,
  RpcError,
  SessionError,
  SessionLimit,
  canWrite,
  clipText,
  harnessToolId,
  limitStops,
  titleFromRequest,
  providerOf,
} from '@harness/shared';
import type {
  AgentDefinition,
  ApprovalDecision,
  AuthMode,
  CreateTaskRequest,
  CreateTaskResponse,
  Effort,
  HarnessAutoAcceptEvent,
  HarnessCallParams,
  HarnessCallResult,
  HarnessSnapshotFailedEvent,
  PermissionCancelledParams,
  PermissionRequestParams,
  PermissionResult,
  Plan,
  PlanWorker,
  RunnerHello,
  RunnerTurnsParams,
  SessionAuth,
  SessionConfig,
  SessionConfigSnapshot,
  SessionEndedParams,
  SessionErrorCode,
  SessionEventsResponse,
  SessionNode,
  SessionRole,
  SessionStatus,
  TaskLine,
  TaskStatus,
  ToolResultFile,
} from '@harness/shared';
import type { HarnessMessageEvent as HarnessMessage } from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db/client.ts';
import { plans, sessions, tasks, workspaces } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import { newId, sha256Hex } from '../ids.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import { BUDGET_RAISED_MESSAGE, requireAddable } from '../services/budget.ts';
import type { BudgetService } from '../services/budget.ts';
import { requireNoCommand } from '../services/commands.ts';
import type { EventsHub } from '../services/events-hub.ts';
import type { HealthService } from '../services/health.ts';
import type { MailboxService, MailRow } from '../services/mailbox.ts';
import type { McpService } from '../services/mcp.ts';
import { modelHold, modelRefusal } from '../services/fable.ts';
import type { ModelCatalog } from '../services/model-catalog.ts';
import { mustStop } from '../services/plan-limits.ts';
import type { PermissionRulesService } from '../services/permission-rules.ts';
import type { PlanLimitsService } from '../services/plan-limits.ts';
import { noticeText, withNotice } from '../services/restores.ts';
import type { RestoresService } from '../services/restores.ts';
import type { RunnerHub, SessionTraffic } from '../services/runner-hub.ts';
import type { SessionEventsService, StoredEvent } from '../services/session-events.ts';
import type { SessionStatusService } from '../services/session-status.ts';
import type { SettingsService } from '../services/settings.ts';
import type { UsageService } from '../services/usage.ts';
import type { WorkspacesService } from '../services/workspaces.ts';
import type { Calls } from './calls.ts';
import { buildSessionConfig, buildSnapshot, sessionAuth, sessionMode, unexpectedTools } from './config-builder.ts';
import { SessionLines } from './lines.ts';
import { asSdkMessage, isRecord, storedMessage, turnOutcome } from './messages.ts';
import type { SdkMessage } from './messages.ts';
import { Orchestrator } from './orchestrator.ts';
import type { NewWorker } from './orchestrator.ts';
import { mainProtocol, workerProtocol } from './protocol.ts';
import type { Hold } from './queue.ts';
import { Rounds } from './rounds.ts';
import { Turns } from './turns.ts';
import { UsageTracker } from './usage-tracker.ts';

type Row = typeof sessions.$inferSelect;
/** A session that is open in the runner. */
type Live = {
  auth: SessionAuth;
  /** The model that its process runs on. Null when nobody knows: Claude Code was changing it when the answer got lost. */
  model: string | null;
  authFailed: boolean;
  tracker: UsageTracker;
  /** The plan limit it has hit. Claude Code reports a limit only when it changes, so this is kept. */
  limit: SessionLimit | null;
  /** App has interrupted this turn because of a cap or a limit. */
  halted: boolean;
  /** Tools it should not have, as last logged. */
  unexpectedTools: string;
  /** The permission mode it last reported. Null before its first turn. */
  mode: string | null;
};
const newLive = (auth: SessionAuth, model: string | null, limit: SessionLimit | null = null): Live => ({ auth, model, authFailed: false, tracker: new UsageTracker(), limit, halted: false, unexpectedTools: '', mode: null });
type Prepared = { config: SessionConfig; snapshot: SessionConfigSnapshot; tokenHash: string | null };

/** What a session starts with, whatever its role. */
type NewSession = {
  taskId: string;
  role: SessionRole;
  /** `main`, or the worker's key in the plan. */
  key: string;
  parentId: string | null;
  /** The workspace's name. */
  workspace: string;
  agent: AgentDefinition;
  /** The model and effort of this session, from the plan, New task or a card. AGENT.md has the agent's own. No effort: none is sent. */
  overrides: { model: string; effort: Effort | null };
  budgetUsd: number;
  /** The toggle of its row in the Plan card. Ignored on Ollama. */
  autoAccept: boolean;
  /** The block of its role (sessions/protocol.ts). */
  protocol: string;
  /** The first message, also what Resume sends again when the start fails. None for a worker, whose brief is in its mailbox. */
  message: HarnessMessage | null;
  /** In the transaction that stores the session: what it needs to be there first, and what goes with it. */
  before?: () => void;
  after?: (session: Row) => void;
  /** At the end of it: why the session has to wait, or null. */
  begins?: (session: Row, hold: Hold | null) => void;
};

/** A message to send. `synthetic`: a worker wrote it. `taken` runs once the runner has it. `again`: it had it before. */
type Outgoing = { event: StoredEvent; synthetic: boolean; taken: (again: boolean) => void };
/** One `session.send`. `ids` tell the runner what is in it, and `sent` is for when the runner has taken it. */
type Part = { text: string; ids: string[]; synthetic?: true; sent: (again: boolean) => void };
/** The connection was lost before the runner answered, so it may have the message. */
class Unanswered extends Error {}
/** How a turn begins: the snapshot it can go back to, or why there is none. A session that cannot write has neither. */
type Point = { snapshot: string | null; missing: HarnessSnapshotFailedEvent | null };
const NO_POINT: Point = { snapshot: null, missing: null };

/** Statuses in which a session may be open in the runner after a reconnect. */
const EXPECTED: readonly SessionStatus[] = ['queued', 'running', 'waiting', 'idle', 'limited'];
/** Statuses in which a session may still ask for something. */
const WORKING: readonly SessionStatus[] = ['running', 'waiting', 'idle'];
/** Statuses in which no new turn may start by itself. */
const STOPPED: readonly SessionStatus[] = ['interrupted', 'done', 'limited'];

const SPAWN_WORKER = harnessToolId('spawn_worker');

export const RESUME_MESSAGE = 'The session was interrupted. Continue where you left off.';
export const LIMIT_RESET_MESSAGE = 'The plan usage limit has reset. Continue where you left off.';
const LIMIT_RESUME_DELAY_MS = 30_000;
/** The longest setTimeout can wait. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type SessionManagerDeps = {
  config: Pick<AppConfig, 'anthropicApiKey' | 'gatewayUrl'>;
  db: Db;
  log: Logger;
  settings: Pick<SettingsService, 'get'>;
  models: Pick<ModelCatalog, 'autoMode' | 'effort' | 'forStart' | 'isOff' | 'label' | 'problem' | 'requirePick'>;
  mcp: Pick<McpService, 'pick'>;
  agents: Pick<AgentsService, 'forSession' | 'ready'>;
  workspaces: Pick<WorkspacesService, 'scan'>;
  runner: Pick<RunnerHub, 'request' | 'hello' | 'onChange'>;
  hub: Pick<EventsHub, 'broadcast'>;
  events: SessionEventsService;
  status: SessionStatusService;
  approvals: ApprovalsService;
  calls: Calls;
  rules: Pick<PermissionRulesService, 'forAgent'>;
  budget: Pick<BudgetService, 'decide' | 'check' | 'raiseCard'>;
  health: Pick<HealthService, 'checkOllama' | 'reportSession' | 'reportTools'>;
  usage: Pick<UsageService, 'record' | 'taskTotal'>;
  planLimits: Pick<PlanLimitsService, 'fableUsedUpUntil' | 'holdNewWorkers' | 'record' | 'resetsAt'>;
  restores: Pick<RestoresService, 'since'>;
  mailbox: MailboxService;
  /** How long after a limit's reset a session continues by itself. */
  limitResumeDelayMs?: number;
  /** How often the queue looks again while something waits. */
  queueCheckMs?: number;
};

/**
 * The life of every session (DESIGN.md "Session lifecycle"): what the user asks for goes to the
 * runner, and what the runner reports becomes events, cards and statuses.
 */
export class SessionManager implements SessionTraffic {
  readonly #deps: SessionManagerDeps;
  readonly #live = new Map<string, Live>();
  /** Written as running because the queue has let them begin, but not yet sent to the runner. */
  readonly #starting = new Set<string>();
  readonly #queues = new Map<string, Promise<unknown>>();
  /** Sessions whose mail waits for the end of their turn, because no new one could begin on their model. */
  readonly #heldBack = new Set<string>();
  /** Sessions that wait for a plan limit to reset. */
  readonly #resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #turns: Turns;
  readonly #orchestrator: Orchestrator;
  readonly #rounds: Rounds;
  readonly #lines: SessionLines;
  readonly #offRunner: () => void;

  constructor(deps: SessionManagerDeps) {
    this.#deps = deps;
    this.#orchestrator = new Orchestrator({
      ...deps,
      startWorker: (worker) => this.#startWorker(worker),
      cardsChanged: (taskId) => {
        deps.status.refreshTask(taskId);
        this.#rounds.check(taskId);
      },
      deliver: (id) => this.#deliverWaiting(id),
      holdOf: (id) => this.#turns.holdOf(id),
      inTurn: (id) => this.#turns.has(id),
      isUnclear: (row) => this.#isUnclear(row),
    });
    this.#turns = new Turns({
      ...deps,
      modelHold: (model) => modelHold(deps, model),
      ollamaAnswers: async () => (await deps.health.checkOllama()).state !== 'error',
      waitsFor: (worker) => this.#orchestrator.waitsFor(worker),
      waitsForReport: (id) => this.#orchestrator.tellIfHeld(id),
      begin: (id) => void this.#begin(id),
      checked: () => this.#lines.watch(),
      checkMs: deps.queueCheckMs,
    });
    this.#rounds = new Rounds({
      ...deps,
      ready: () => this.#turns.isReady,
      inTurn: (id) => this.#turns.has(id),
      waitsFor: (worker) => this.#orchestrator.waitsFor(worker),
      holdsMail: (row) => this.#orchestrator.holdsMail(row),
    });
    this.#lines = new SessionLines({
      ...deps,
      plannedWorkers: (taskId) => this.#orchestrator.plannedWorkers(taskId),
      missing: (worker) => this.#orchestrator.missingFor(worker),
      holds: () => this.#turns.holds(),
      writersIn: (workspaceId) => this.#turns.writersIn(workspaceId),
      atRest: (taskId, besides) => this.#rounds.atRest(taskId, besides),
    });
    // Without the runner every session in the queue waits for it: the browser hears it at once, not at the next look.
    this.#offRunner = deps.runner.onChange(() => this.#lines.watch());
  }

  close(): void {
    this.#offRunner();
    this.#lines.close();
    this.#turns.close();
    for (const timer of this.#resumeTimers.values()) clearTimeout(timer);
    this.#resumeTimers.clear();
  }

  // --- what the user does ---------------------------------------------------

  /** The skip-Planner path: an approved single-mode plan, and its main session started at once. */
  async createTask(request: CreateTaskRequest): Promise<CreateTaskResponse> {
    const { db, settings, agents, models } = this.#deps;
    // A task with the Planner is the PlannerService's.
    if (request.skipPlanner !== true || request.agent === undefined) throw new Error('createTask: only the skip-Planner path starts here');
    requireNoCommand(request.request);
    const workspace = db.select().from(workspaces).where(eq(workspaces.id, request.workspaceId)).get();
    if (!workspace) throw new HttpError(404, 'workspace_not_found', 'No such workspace.');
    const agent = agents.forSession(request.agent, 'main', { model: request.model });
    // Picked for this task alone: AGENT.md stays as it is. A plan always names an effort, also for a model without one.
    const picked = { model: request.model ?? agent.model, effort: request.effort ?? agent.effort ?? ('medium' as const) };
    models.requirePick(picked.model, { own: agent.model });

    const taskId = newId();
    const budgetCapUsd = request.budgetUsd ?? settings.get('budget.task_usd');
    const budgetUsd = Math.min(agent.budget_usd, budgetCapUsd);
    const title = titleFromRequest(request.request);
    const plan: Plan = {
      title: clipText(title, PLAN_TITLE_MAX),
      summary_th: '',
      mode: 'single',
      main: { agent: agent.name, ...picked, budget_usd: budgetUsd, prompt: request.request },
      workers: [],
      questions: [],
      assumptions: [],
    };
    const sessionId = await this.startMain({
      taskId,
      plan,
      workspace: workspace.name,
      agent,
      overrides: picked,
      budgetUsd,
      message: { text: request.request, origin: 'user' },
      write: () => {
        db.insert(tasks)
          .values({
            id: taskId,
            title,
            request: request.request,
            workspaceId: workspace.id,
            status: 'running',
            budgetCapUsd,
            plannerEffort: request.plannerEffort ?? settings.get('planner.effort'),
          })
          .run();
        db.insert(plans).values({ id: newId(), taskId, version: 1, json: plan, status: 'approved' }).run();
      },
    });
    return { taskId, sessionId };
  }

  /**
   * Starts the main session of an approved plan: Confirm (DESIGN.md "Planner") and the skip path.
   * Whatever can refuse is checked before anything is written. `write` stores what goes with the
   * session in the same transaction, and may still refuse (then nothing is written).
   */
  async startMain(start: {
    taskId: string;
    /** As approved: main reads its title and its workers. */
    plan: { title: string; workers: readonly PlanWorker[] };
    workspace: string;
    agent: AgentDefinition;
    overrides: { model: string; effort: Effort };
    budgetUsd: number;
    autoAccept?: boolean;
    /** Its first message, which begins the first round (DESIGN.md "ผลของงาน"). */
    message: Extract<HarnessMessage, { origin: 'user' | 'plan' }>;
    write: () => void;
  }): Promise<string> {
    const { plan, write, autoAccept = false, message, ...session } = start;
    const { id, begun } = await this.#create({
      ...session,
      message: { ...message, beginsRound: true },
      autoAccept,
      role: 'main',
      key: 'main',
      parentId: null,
      protocol: mainProtocol(plan),
      before: write,
    });
    await begun;
    return id;
  }

  /** Starts a worker for main. Main does not wait until it is open: what goes wrong then comes back as a report. */
  async #startWorker({ main, key, agent, overrides, budgetUsd, autoAccept, brief, before, after }: NewWorker): Promise<void> {
    const { db, mailbox } = this.#deps;
    const { taskId, id: parentId } = main;
    const task = db.select({ title: tasks.title, workspace: workspaces.name }).from(tasks).innerJoin(workspaces, eq(tasks.workspaceId, workspaces.id)).where(eq(tasks.id, taskId)).get();
    if (!task) throw new Error(`task ${taskId} has no workspace`);
    await this.#create({
      taskId,
      role: 'worker',
      key,
      parentId,
      workspace: task.workspace,
      agent,
      overrides,
      budgetUsd,
      autoAccept,
      protocol: workerProtocol({ key, title: task.title }),
      // It waits for the reports that go with it, also when the worker begins now.
      message: null,
      before,
      after: ({ id }) => mailbox.add({ taskId, from: parentId, to: id, type: 'brief', body: { text: brief } }),
      begins: after,
    });
  }

  /**
   * Stores a new session with what it begins with. It begins now, or it is `queued` until the write lock is
   * free. `begun` is for when it has been sent its first message, or could not be, and does not throw.
   */
  async #create(start: NewSession): Promise<{ id: string; begun: Promise<void> }> {
    const { db, settings, models, events, hub } = this.#deps;
    const { workspacesDir } = this.#requireRunner();
    const sessionId = newId();
    // From here on the full ID: a resume or a newer SDK does not change the model of a session.
    const model = await models.forStart(start.overrides.model);
    const provider = providerOf(model);
    const effort = start.overrides.effort && models.effort(model, start.overrides.effort);
    this.#requireAuth(provider);
    const { claudeMd } = await this.#deps.workspaces.scan(start.workspace);
    const snapshot = buildSnapshot({
      sessionId,
      agent: { ...start.agent, model, effort: effort ?? undefined },
      role: start.role,
      authMode: settings.get('claude.auth_mode'),
      cwd: `${workspacesDir.replace(/\/+$/, '')}/${start.workspace}`,
      claudeMd,
      protocol: start.protocol,
      idleTimeoutMs: settings.get('sessions.idle_close_minutes') * 60_000,
    });
    const wantsAuto = start.autoAccept && provider === 'anthropic';
    const autoAccept = wantsAuto && models.autoMode(model);
    const prepared = this.#prepare({ id: sessionId, agent: start.agent.name, provider, sdkSessionId: null, configJson: snapshot, autoAccept });

    const begins = db.transaction(() => {
      start.before?.();
      const session = db
        .insert(sessions)
        .values({
          id: sessionId,
          taskId: start.taskId,
          parentId: start.parentId,
          role: start.role,
          key: start.key,
          agent: start.agent.name,
          provider,
          model,
          effort,
          status: 'queued',
          autoAccept,
          budgetUsd: start.budgetUsd,
          configJson: prepared.snapshot,
        })
        .returning()
        .get();
      if (start.message) events.store(sessionId, HARNESS_EVENT.message, { ...start.message, unsent: true } satisfies HarnessMessage);
      if (wantsAuto) events.store(sessionId, HARNESS_EVENT.autoAccept, { enabled: autoAccept, refused: autoAccept ? null : noAutoMode(models.label(model)) } satisfies HarnessAutoAcceptEvent);
      start.after?.(session);
      const now = this.#turns.begin(sessionId);
      try {
        start.begins?.(session, now ? null : this.#turns.holdOf(sessionId));
      } catch (error) {
        if (now) this.#turns.giveBack(sessionId);
        throw error;
      }
      return now;
    });
    const begun = begins ? this.#begin(sessionId) : Promise.resolve();
    hub.broadcast({ type: 'task.updated', taskId: start.taskId });
    if (!begins) this.#turns.check();
    return { id: sessionId, begun };
  }

  /** The queue has given a `queued` session the lock and a slot. Nobody waits for this, so a failure shows on the session. */
  #begin(id: string): Promise<void> {
    this.#starting.add(id);
    this.#deps.status.set(id, 'running');
    return this.#inOrder(id, async () => {
      // Stopped meanwhile.
      if (this.#row(id).status !== 'running') return this.#turns.giveBack(id);
      await this.#deliver(id, null, { joins: false });
    })
      .catch((error: unknown) => {
        // It waits on, and begins when the runner is back.
        if (isOffline(error)) this.#deps.status.set(id, 'queued');
        else this.#notStarted(id, error);
      })
      .finally(() => this.#starting.delete(id));
  }

  /**
   * Answers once the session has the message, or once it waits in the queue with it. To main it begins a
   * round when the task is at rest, and else belongs to the round that runs (DESIGN.md "ผลของงาน").
   */
  async send(sessionId: string, text: string): Promise<void> {
    this.#row(sessionId);
    requireNoCommand(text);
    await this.#inOrder(sessionId, () => {
      const { role, taskId } = this.#row(sessionId);
      return this.#say(sessionId, role === 'main' ? { text, origin: 'user', beginsRound: this.#rounds.atRest(taskId) } : { text, origin: 'user' });
    });
  }

  history(sessionId: string, after: number): SessionEventsResponse {
    this.#row(sessionId);
    return this.#deps.events.list(sessionId, after);
  }

  /** A tool output that Claude Code saved to a file. Only the runner has the folder, and it decides which paths are the session's. */
  async toolResult(sessionId: string, path: string): Promise<ToolResultFile> {
    this.#row(sessionId);
    return this.#deps.runner.request('session.readToolResult', { id: sessionId, path }, { timeoutMs: 30_000 }).catch((error: unknown) => {
      if (isRpcError(error, RPC_ERROR.NOT_CONNECTED)) throw offline(503);
      if (isRpcError(error, RPC_ERROR.INVALID_PARAMS)) throw new HttpError(404, 'tool_result_not_found', messageOf(error));
      throw new HttpError(502, 'runner_failed', messageOf(error));
    });
  }

  async resume(sessionId: string): Promise<void> {
    this.#row(sessionId);
    await this.#inOrder(sessionId, async () => {
      const row = this.#row(sessionId);
      if (!RESUMABLE_STATUSES.includes(row.status) || this.#deps.calls.hasPending(sessionId)) {
        throw new HttpError(409, 'nothing_to_resume', `The session is ${row.status}, so there is nothing to resume.`);
      }
      // It has not read its first message yet: that goes out again.
      await this.#say(sessionId, row.sdkSessionId ? { text: this.#resumeText(sessionId), origin: 'harness' } : null);
    });
  }

  /** Stops what the session is doing. Works without a runner too: it is told on its next hello. */
  async interrupt(sessionId: string): Promise<void> {
    this.#row(sessionId);
    await this.#inOrder(sessionId, async () => {
      const row = this.#row(sessionId);
      const { status } = row;
      if (!ACTIVE_STATUSES.includes(status) && !this.#isUnclear(row)) throw new HttpError(409, 'session_not_running', `The session is ${status}, so there is nothing to stop.`);
      await this.#halt(sessionId);
    });
  }

  /**
   * Auto-accept (DESIGN.md "อนุมัติอัตโนมัติ"): an open session changes its mode at once, also in the
   * middle of a turn, and every later start uses what is stored. Only once Claude Code has taken the
   * mode is it stored, so what the UI shows is what runs. A card that waits still waits.
   */
  async setAutoAccept(sessionId: string, enabled: boolean): Promise<void> {
    this.#row(sessionId);
    await this.#inOrder(sessionId, async () => {
      const row = this.#row(sessionId);
      if (row.provider !== 'anthropic') throw new HttpError(409, 'auto_accept_unavailable', 'A session on Ollama always asks: only Claude models have the check that auto-accept needs.');
      if (row.autoAccept === enabled) return;
      if (enabled && !this.#deps.models.autoMode(row.model)) throw new HttpError(409, 'auto_accept_no_mode', noAutoMode(this.#deps.models.label(row.model)));
      try {
        await this.#applyMode(row, enabled);
      } catch (error) {
        if (isRpcError(error, RPC_ERROR.NOT_CONNECTED)) throw offline(409);
        if (isRpcError(error, RPC_ERROR.MODE_REFUSED)) throw new HttpError(409, 'auto_accept_refused', messageOf(error));
        // It may still take the mode later, with the switch showing off.
        if (enabled) this.#applyMode(row, false).catch(() => {});
        throw new HttpError(502, 'auto_accept_failed', messageOf(error));
      }
      this.#storeAutoAccept(row, { enabled, refused: null });
    });
  }

  /**
   * Another Claude model for a session (DESIGN.md "เลือก model ได้อิสระ", decisions 51 and 52). Only the user asks for it.
   * During a turn the pick waits for the next one, whoever begins that: the newest pick counts, and the model that
   * runs takes it back. Between turns it takes effect at once, so that a refusal of Claude Code is heard here.
   */
  async setModel(sessionId: string, picked: string): Promise<void> {
    const { models } = this.#deps;
    const { provider, model: own } = this.#row(sessionId);
    if (provider !== 'anthropic' || providerOf(picked) !== 'anthropic') {
      throw new HttpError(409, 'model_switch_unavailable', 'A session changes only from one Claude model to another. Start a new session for a model on Ollama.');
    }
    models.requirePick(picked, { own });
    const model = await models.forStart(picked);
    await this.#inOrder(sessionId, async () => {
      this.#requireRunner();
      const row = this.#row(sessionId);
      this.#requireClear(row);
      if (model === row.model) return this.#waitWith(row, null);
      this.#requireModel(model);
      // Until the runner has said who is in a turn, it may be in one.
      if (this.#turns.has(sessionId) || !this.#turns.isReady) return this.#waitWith(row, model);
      try {
        await this.#switchModel(row, model);
      } catch (error) {
        if (!isOffline(error)) throw toHttpError(error);
        // The pick is stored by now, and the next turn begins on it in a new process (`#mustReopen`).
        this.#deps.hub.broadcast({ type: 'session.updated', taskId: row.taskId, sessionId });
      }
    });
    // It may have been the old model that kept it in the queue.
    this.#turns.check();
  }

  async stopTask(taskId: string): Promise<void> {
    // First, so that no answer starts a worker while the others stop.
    this.#orchestrator.withdrawCards(taskId);
    await Promise.all(
      this.#sessionsOf(taskId).map(({ id }) =>
        this.#inOrder(id, async () => {
          const row = this.#row(id);
          if (ACTIVE_STATUSES.includes(row.status) || this.#isUnclear(row)) await this.#halt(id);
        }),
      ),
    );
  }

  /**
   * Closes the task. A later message opens it again. Not while planning: Cancel or Confirm ends that
   * (DESIGN.md "Planner"). Never a cancelled task, which would lose that it was cancelled.
   */
  finishTask(taskId: string): void {
    const rows = this.#sessionsOf(taskId);
    const task = this.#deps.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).get();
    if (task?.status === 'planning') throw new HttpError(409, 'task_planning', 'The task is being planned: cancel it or confirm its plan.');
    if (task?.status === 'cancelled') throw new HttpError(409, 'task_cancelled', 'A cancelled task stays cancelled.');
    if (rows.some((s) => ACTIVE_STATUSES.includes(s.status))) throw new HttpError(409, 'task_active', 'Stop the task before closing it.');
    // Else the card would keep the task waiting.
    this.#orchestrator.withdrawCards(taskId);
    this.#deps.status.setTask(taskId, 'done');
    for (const { id } of rows) {
      this.#deps.status.set(id, 'done');
      if (this.#live.has(id)) this.#closeUnless(id, ({ status }) => status !== 'done');
    }
  }

  /** The user's answer to a card. */
  async decide(approvalId: string, decision: ApprovalDecision): Promise<void> {
    const { approvals, budget, calls } = this.#deps;
    const card = approvals.requirePending(approvalId);
    if (card.kind !== decision.kind) {
      throw new HttpError(400, 'wrong_decision_kind', `This card is of kind "${card.kind}", not "${decision.kind}".`);
    }
    if (card.kind === 'budget' && decision.kind === 'budget') {
      if (decision.decision === 'add') requireAddable(card);
      await this.#inOrder(card.sessionId, async () => {
        // Another answer may have been first in line.
        const current = approvals.requirePending(approvalId);
        if (current.kind !== 'budget') return;
        if (decision.decision === 'stop') {
          budget.decide(current, decision);
          await this.#halt(card.sessionId);
          return;
        }
        if (!this.#deps.runner.hello) throw offline(409);
        await this.#say(card.sessionId, { text: BUDGET_RAISED_MESSAGE, origin: 'harness' }, () => budget.decide(current, decision));
        if (current.request.exceeded.some((cap) => cap.scope === 'task')) this.#taskBudgetRaised(current.taskId, card.sessionId);
      });
      return;
    }
    if (card.kind === 'plan_delta' && decision.kind === 'plan_delta') {
      // In main's line, so that two answers, or one from each tab, start one worker at most.
      await this.#inOrder(card.sessionId, async () => {
        const current = approvals.requirePending(approvalId);
        if (current.kind === 'plan_delta') await this.#orchestrator.decideCard(current, decision);
      });
      this.#turns.check();
      return;
    }
    if (card.kind === 'budget' || decision.kind === 'budget' || card.kind === 'plan_delta' || decision.kind === 'plan_delta') return;
    if (!this.#deps.runner.hello) throw offline(409);
    calls.answer(card, decision, this.#row(card.sessionId).agent);
    this.#afterCard(card.sessionId);
    // A card waits for the user, so the task was not at rest (P3 step 7: one that waits between turns).
    this.#rounds.check(card.taskId);
  }

  /**
   * The cap of a task can stop several sessions, each with its own card. Raising it on one of them
   * continues every session that it stopped (DESIGN.md "การ์ด budget"). One that has reached another cap
   * too, or that the raise was not enough for, keeps its card, with what still stops it.
   */
  #taskBudgetRaised(taskId: string, but: string): void {
    const { approvals, budget, log } = this.#deps;
    const stopped = approvals.pendingForTask(taskId).filter((c) => c.kind === 'budget' && c.sessionId !== but && c.request.exceeded.some((cap) => cap.scope === 'task'));
    for (const { id, sessionId } of stopped) {
      this.#inOrder(sessionId, async () => {
        // It may have been answered meanwhile.
        if (!approvals.pendingForSession(sessionId).some((c) => c.id === id)) return;
        const exceeded = budget.check(sessionId);
        if (exceeded.length > 0) budget.raiseCard(sessionId, exceeded);
        else await this.#say(sessionId, { text: BUDGET_RAISED_MESSAGE, origin: 'harness' });
      }).catch((error: unknown) => log.warn({ err: error, session: sessionId }, 'could not continue after the budget was raised'));
    }
  }

  /** Something that the queue goes by has changed outside of it, such as a setting. */
  checkQueue(): void {
    this.#turns.check();
  }

  /** The sessions that may be changing files in a workspace now, also those of other tasks. */
  writersIn(workspaceId: string): Row[] {
    return this.#turns.writersIn(workspaceId);
  }

  /** What each node of a task's session line says, for the browser (DESIGN.md "Session line"). */
  nodesOf(taskId: string): SessionNode[] {
    return this.#lines.served(taskId);
  }

  /** What the rail says about each of these tasks, for the browser (DESIGN.md "บรรทัดของ task ใน rail"). */
  linesOf(tasks: readonly { id: string; status: TaskStatus }[]): Map<string, TaskLine> {
    return this.#lines.listed(tasks);
  }

  /** Holds the write lock of a workspace for a restore. Null when a session has it, or when the runner has not said yet. */
  restore<T>(workspaceId: string, run: () => Promise<T>): Promise<T> | null {
    return this.#turns.restore(workspaceId, run);
  }

  // --- what the runner reports ----------------------------------------------

  hello(hello: RunnerHello): void {
    const { db, status, approvals, calls } = this.#deps;
    calls.connectionLost();
    this.#turns.connected();
    const before = new Map(this.#live);
    this.#live.clear();
    const listed = new Set(hello.liveSessionIds);

    for (const id of listed) {
      const row = db.select().from(sessions).where(eq(sessions.id, id)).get();
      if (row) {
        // App may have gone away while Claude Code was changing to the model that the user picked (`#switchModel`).
        const model = row.nextModel === null ? row.model : null;
        const live = before.get(id) ?? newLive(row.configJson?.auth ?? 'plan', model, row.status === 'limited' ? this.#lastLimit(id) : null);
        live.tracker.gap();
        // An interrupt may have been lost with the connection.
        live.halted = false;
        this.#live.set(id, live);
      }
      // Stopped while the runner was away, or of another database.
      if (!row || !this.#isExpected(row)) this.#closeUnless(id, (now) => this.#isExpected(now));
    }
    // Their processes are gone: nothing may use their gateway tokens any more.
    const gone = db
      .select({ id: sessions.id })
      .from(sessions)
      .where(isNotNull(sessions.tokenHash))
      .all()
      .filter(({ id }) => !listed.has(id) && !this.#starting.has(id));
    for (const { id } of gone) this.#clearToken(id);
    const open = db.select().from(sessions).where(inArray(sessions.status, ['running', 'waiting'])).all();
    for (const { id, status: was } of open) {
      if (listed.has(id) || this.#starting.has(id)) continue;
      const lostCalls = calls.expire(id);
      // A budget card needs no open session, so it outlives the runner.
      if (was === 'waiting' && lostCalls === 0 && approvals.pendingForSession(id).length > 0) continue;
      approvals.expirePending(id, ['budget']);
      status.set(id, 'interrupted');
    }
    // Its process was what the user had to stop.
    for (const row of db.select().from(sessions).where(eq(sessions.status, 'error')).all()) if (!listed.has(row.id) && this.#isUnclear(row)) status.set(row.id, 'interrupted');
    for (const { id } of db.select({ id: sessions.id }).from(sessions).where(eq(sessions.status, 'limited')).all()) this.#armResume(id);
  }

  /** After `hello` and what the runner had kept for app: which of its sessions are in a turn (DESIGN.md "หลัง restart หรือล่ม"). */
  turns({ inTurn, unclear }: RunnerTurnsParams): void {
    this.#turns.ready(inTurn);
    const open = this.#deps.db.select().from(sessions).where(inArray(sessions.status, ['queued', 'running', 'waiting', 'error'])).all();
    for (const row of open) {
      if (this.#turns.has(row.id)) this.#goesOn(row);
      // App missed the end of their turn.
      else if (this.#live.has(row.id)) this.#settle(row);
      // On its way when the connection was lost (`#deliver`).
      if (row.status !== 'error' && this.#deps.events.unsent(row.id).length > 0) this.#deliverWaiting(row.id);
    }
    for (const id of unclear) this.turnUnclear(id);
    this.#orchestrator.hello();
    this.#turns.check();
    // Only now does app know who is in a turn.
    this.#rounds.checkAll();
  }

  /** Claude Code is done with everything that the session was sent. */
  turnOver(id: string): void {
    if (this.#turns.over(id)) this.#afterTurn(id);
  }

  /**
   * Claude Code does not say how the turn ended (DESIGN.md "Write lock"). The lock stays where it is, and
   * the session shows an error, so that the user knows and can stop it: that closes the process.
   */
  turnUnclear(id: string): void {
    const row = this.#deps.db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row || !this.#turns.has(id) || this.#isUnclear(row)) return;
    this.#deps.calls.expire(id);
    this.#fail(id, 'turn_unclear', 'Claude Code has not said that its last turn is over. The session keeps the write lock of its workspace until it is stopped.');
  }

  event(id: string, raw: unknown): void {
    const live = this.#live.get(id);
    const message = asSdkMessage(raw);
    if (!live || !message) {
      this.#deps.log.warn({ session: id, type: message?.type }, 'ignored an event of a session that is not open');
      return;
    }
    if (message.type === 'stream_event') {
      this.#deps.hub.broadcast({ type: 'session.delta', sessionId: id, delta: message.event });
      if (live.auth === 'plan') this.#meter(id, live, message);
      return;
    }
    // Progress for a spinner, several a second while the model thinks: nothing reads it.
    if (message.type === 'system' && message.subtype === 'thinking_tokens') return;
    // Whether Claude Code is at work, also not for the transcript. The runner works out the end of the turn from it.
    if (message.type === 'system' && message.subtype === 'session_state_changed') return;
    this.#deps.events.add(id, message.type, storedMessage(message));
    if (message.type === 'system' && typeof message.permissionMode === 'string') this.#modeReported(id, live, message.permissionMode);
    if (message.type === 'system' && message.subtype === 'init') this.#turnStarted(id, live, message);
    else if (message.type === 'assistant' && message.error === 'authentication_failed') live.authFailed = true;
    else if (message.type === 'result') this.#turnEnded(id, live, message);
    // The gateway meters its own sessions and checks their caps.
    if (live.auth === 'plan') this.#meter(id, live, message);
  }

  ended({ id, reason, error }: SessionEndedParams): void {
    // Not open as far as app knows: a process app has already replaced, whose token is not this one's.
    if (this.#live.delete(id)) this.#processEnded(id, reason, error);
    // Nothing more comes from it.
    if (this.#turns.over(id)) {
      this.#orchestrator.turnOver(id);
      this.#turns.check();
    }
    this.#checkRest(id);
  }

  #processEnded(id: string, reason: SessionEndedParams['reason'], error: string | null): void {
    this.#clearToken(id);
    const { calls, status } = this.#deps;
    calls.expire(id);
    calls.forgetAnswers(id);
    const row = this.#row(id);
    // Nothing is lost: `#send` opens it again, because it has not sent anything yet.
    if (this.#starting.has(id)) return;
    if (this.#inTurn(row) || this.#isUnclear(row)) {
      if (reason === 'closed') status.set(id, 'interrupted');
      // The runner's timer only runs between turns, so the result was lost on the way.
      else if (reason === 'idle_timeout') status.set(id, 'idle');
      else this.#fail(id, 'session_crashed', error ?? 'Claude Code ended in the middle of a turn.');
    }
  }

  permissionRequest(params: PermissionRequestParams): Promise<PermissionResult> {
    const row = this.#deps.db.select().from(sessions).where(eq(sessions.id, params.id)).get();
    if (!row?.configJson || !WORKING.includes(row.status)) {
      return Promise.resolve({ behavior: 'deny', message: 'The session was stopped.', interrupt: true });
    }
    // In plan mode: one card, the Plan delta card, for a worker that only the user can start (DESIGN.md "Plan delta card", decision 5).
    const early = row.configJson.harness === 'main' && params.toolName === SPAWN_WORKER ? this.#orchestrator.beforeRun(row, params.toolUseId, params.input) : null;
    if (early) return Promise.resolve(early);
    const answer = this.#deps.calls.request(params, row.configJson.cwd, this.#requireRunner().sessionsDir);
    if (this.#deps.calls.hasPending(params.id)) this.#deps.status.set(params.id, 'waiting');
    return answer;
  }

  permissionCancelled({ id, toolUseId }: PermissionCancelledParams): void {
    if (this.#deps.calls.expire(id, toolUseId) > 0) this.#afterCard(id);
  }

  async harnessCall(params: HarnessCallParams): Promise<HarnessCallResult> {
    const answer = await this.#orchestrator.call(params);
    // A report may be what another worker waits for.
    this.#turns.check();
    return answer;
  }

  // --- turns ----------------------------------------------------------------

  /** Claude Code sends system/init at the start of every turn. */
  #turnStarted(id: string, live: Live, message: SdkMessage): void {
    this.#turns.began(id);
    live.authFailed = false;
    live.halted = false;
    const row = this.#row(id);
    if (message.session_id && message.session_id !== row.sdkSessionId) {
      this.#deps.db.update(sessions).set({ sdkSessionId: message.session_id }).where(eq(sessions.id, id)).run();
    }
    this.#checkTools(row, live, message);
    // A message that was queued at a stop still gets its turn. Stop means stop.
    if (STOPPED.includes(row.status)) this.#closeUnless(id, (now) => !STOPPED.includes(now.status));
    else if (row.status === 'queued') this.#goesOn(row);
    else if (row.status === 'idle' || row.status === 'error') this.#deps.status.set(id, 'running');
  }

  /**
   * It is in the queue because its last turn was not over, and that turn goes on with a message which was
   * in line already. So it is at work, and what it waits with joins the turn.
   */
  #goesOn({ id, status }: Row): void {
    if (status !== 'queued') return;
    this.#deps.status.set(id, 'running');
    this.#deliverWaiting(id);
  }

  /** The runner has said that the turn is over. */
  #afterTurn(id: string): void {
    const row = this.#deps.db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (row) this.#settle(row);
    // It was to join this turn when the connection was lost (`#deliver`), or when no new turn could begin on Fable.
    if (this.#deps.events.unsent(id).length > 0 || this.#heldBack.delete(id)) this.#deliverWaiting(id);
    this.#orchestrator.turnOver(id);
    this.#turns.check();
    // Last: the reminder, a report that app writes and the next worker from the queue come first.
    this.#checkRest(id);
  }

  /** Whether the task of a session has come to rest with a result. Only once app has finished reacting to what happened. */
  #checkRest(id: string): void {
    const row = this.#deps.db.select({ taskId: sessions.taskId }).from(sessions).where(eq(sessions.id, id)).get();
    if (row) this.#rounds.check(row.taskId);
  }

  /** A session that is not in a turn is not at work, also when the result was lost on the way. An end that comes late after all clears the error. */
  #settle(row: Row): void {
    if (!this.#inTurn(row) && !this.#isUnclear(row)) return;
    const { calls, status } = this.#deps;
    calls.expire(row.id);
    calls.forgetAnswers(row.id);
    status.set(row.id, 'idle');
  }

  /** Claude Code should offer only what app listed. If it ever offers more, the user has to know. */
  #checkTools({ id, agent, configJson }: Row, live: Live, { tools }: SdkMessage): void {
    if (!configJson || !Array.isArray(tools)) return;
    const unexpected = unexpectedTools(configJson, tools.filter((tool) => typeof tool === 'string'));
    this.#deps.health.reportTools(agent, unexpected);
    const names = unexpected.join(', ');
    if (names && names !== live.unexpectedTools) this.#deps.log.warn({ session: id, agent, tools: unexpected }, 'session has tools that are not on its list');
    live.unexpectedTools = names;
  }

  /**
   * Keeps the mode Claude Code reports (at the start of a turn and whenever it changes) in step with
   * the stored one. It starts in `default` without a word when the model has no `auto`, a change can be
   * lost with the connection, and one made during plan mode waits until the agent leaves it. When
   * Claude Code refuses `auto`, auto-accept is turned off, so the UI never claims it.
   */
  #modeReported(id: string, live: Live, mode: string): void {
    live.mode = mode;
    if (modeFits(this.#row(id).autoAccept, mode)) return;
    this.#inOrder(id, async () => {
      const row = this.#row(id);
      // It may be a change that was on its way, or the session has been opened again.
      const now = this.#live.get(id)?.mode ?? null;
      if (now === null || modeFits(row.autoAccept, now)) return;
      try {
        await this.#applyMode(row, row.autoAccept);
      } catch (error) {
        if (!row.autoAccept || !isRpcError(error, RPC_ERROR.MODE_REFUSED)) throw error;
        this.#deps.log.warn({ err: error, session: id, model: row.model }, 'Claude Code refused auto mode, so auto-accept is off');
        this.#storeAutoAccept(row, { enabled: false, refused: messageOf(error) });
        await this.#applyMode(row, false);
      }
    }).catch((error: unknown) => this.#deps.log.warn({ err: error, session: id }, 'could not set the permission mode'));
  }

  #turnEnded(id: string, live: Live, message: SdkMessage): void {
    const { approvals, calls, health, settings, status } = this.#deps;
    calls.expire(id);
    calls.forgetAnswers(id);
    const row = this.#row(id);
    const outcome = turnOutcome(message, live.authFailed);

    // The gateway refuses Claude sessions once the setting is subscription. The login itself is fine.
    const modeChanged =
      outcome.kind === 'error' && outcome.status === 403 && row.provider === 'anthropic' && live.auth === 'gateway' && settings.get('claude.auth_mode') === 'subscription';
    if (row.provider === 'anthropic' && !modeChanged) {
      const mode: AuthMode = live.auth === 'plan' ? 'subscription' : 'api_key';
      if (outcome.kind === 'success') health.reportSession(mode, null);
      else if (outcome.kind === 'error' && outcome.code === 'auth_failed') health.reportSession(mode, outcome.message);
    }

    const waitsForBudget = approvals.pendingForSession(id).some((c) => c.kind === 'budget');
    if (waitsForBudget || STOPPED.includes(row.status)) return;
    // Claude Code tells of a limit only when it changes, so this may be one that only the model before this one has.
    if (live.limit && limitStops(live.limit, row.model) && (outcome.kind === 'aborted' ? live.halted : outcome.kind === 'error' && outcome.status === 429)) {
      this.#limited(id, live.limit);
      return;
    }
    if (modeChanged) this.#fail(id, 'auth_mode_changed', 'Claude auth changed to subscription. Resume the session to continue on the plan.');
    else if (outcome.kind === 'error') this.#fail(id, outcome.code, outcome.message);
    else if (outcome.kind === 'success') status.set(id, 'idle');
    // Aborted or over budget while running: a newer message is already waiting for its turn.
    else if (row.status === 'waiting') status.set(id, 'interrupted');
  }

  // --- the plan: ledger, caps and limits ------------------------------------

  /** Reads usage and limits of a plan session, and interrupts the turn when one is used up. */
  #meter(id: string, live: Live, message: SdkMessage): void {
    if (message.type === 'rate_limit_event') {
      const limit = this.#deps.planLimits.record(message.rate_limit_info, this.#row(id).model);
      if (limit !== undefined) live.limit = limit;
    }
    const tracked = live.tracker.read(message);
    if (tracked) {
      const { taskId, provider, model } = this.#row(id);
      const { model: reportedModel, tokens } = tracked;
      tracked.rowId = this.#deps.usage.record({ taskId, sessionId: id, kind: 'session', source: 'sdk', provider, reportedModel, sessionModel: model, tokens }, tracked.rowId);
    }
    const isDelta = message.type === 'stream_event' && isRecord(message.event) && message.event.type === 'message_delta';
    if (isDelta || message.type === 'assistant' || message.type === 'rate_limit_event') this.#enforce(id, live);
  }

  #enforce(id: string, live: Live): void {
    const { budget, calls, log, runner } = this.#deps;
    if (live.halted || !WORKING.includes(this.#row(id).status)) return;
    // The daily cap is about money spent at the gateway.
    const exceeded = budget.check(id).filter((cap) => cap.scope !== 'day');
    if (exceeded.length > 0) budget.raiseCard(id, exceeded);
    // A refused call ends the turn by itself. With extra usage the session would go on, and cost money.
    // Once Fable's share is used up the next one could, too.
    else if (!mustStop(live.limit)) return;

    live.halted = true;
    // Not in line behind other operations: it must reach this turn, not one the user starts next.
    const interrupted = runner.request('session.interrupt', { id });
    calls.expire(id);
    interrupted.catch((error: unknown) => {
      // It is over already, or it is interrupted when the runner is back and reports more.
      if (isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE) || isRpcError(error, RPC_ERROR.NOT_CONNECTED)) return;
      log.warn({ err: error, session: id }, 'interrupt failed');
      live.halted = false;
    });
  }

  #limited(id: string, limit: SessionLimit): void {
    this.#deps.events.add(id, HARNESS_EVENT.limited, limit);
    this.#deps.status.set(id, 'limited');
    this.#armResume(id);
  }

  #lastLimit(id: string): SessionLimit | null {
    return SessionLimit.safeParse(this.#deps.events.last(id, HARNESS_EVENT.limited)?.payload).data ?? null;
  }

  /** Continues a limited session a moment after the reset. Also called for every hello, so a restart loses nothing. */
  #armResume(id: string): void {
    clearTimeout(this.#resumeTimers.get(id));
    this.#resumeTimers.delete(id);
    const resetsAt = this.#lastLimit(id)?.resetsAt ?? null;
    if (resetsAt === null) return;
    const delay = Math.max(resetsAt - Date.now(), 0) + (this.#deps.limitResumeDelayMs ?? LIMIT_RESUME_DELAY_MS);
    const timer = setTimeout(() => {
      this.#resumeTimers.delete(id);
      if (Date.now() < resetsAt) this.#armResume(id);
      else void this.#autoResume(id);
    }, Math.min(delay, MAX_TIMER_MS));
    timer.unref();
    this.#resumeTimers.set(id, timer);
  }

  #autoResume(id: string): Promise<void> {
    const { runner, settings } = this.#deps;
    return this.#inOrder(id, async () => {
      const row = this.#row(id);
      if (row.status !== 'limited' || !settings.get('limits.auto_resume') || !runner.hello) return;
      // Resuming it now would spend API credit, which is for the user to decide.
      if (sessionAuth(row.model, settings.get('claude.auth_mode')) !== 'plan') return;
      await this.#say(id, { text: LIMIT_RESET_MESSAGE, origin: 'harness' });
    }).catch((error: unknown) => {
      // Nobody is watching, so the session shows why it did not continue. Without a runner it tries again at the next hello.
      if (this.#deps.runner.hello) this.#notStarted(id, error);
    });
  }

  /** `error` because of `turnUnclear`: the turn may still run, and only the user ends it. */
  #isUnclear({ id, status }: Pick<Row, 'id' | 'status'>): boolean {
    return status === 'error' && SessionError.safeParse(this.#deps.events.last(id, HARNESS_EVENT.error)?.payload).data?.code === 'turn_unclear';
  }

  #isExpected(row: Row): boolean {
    return EXPECTED.includes(row.status) || this.#isUnclear(row);
  }

  /** By its status: working, or waiting for an answer inside a turn. A budget card waits between turns. Whether the turn is over is for `#turns`. */
  #inTurn({ id, status }: Pick<Row, 'id' | 'status'>): boolean {
    if (status === 'running') return true;
    return status === 'waiting' && !this.#deps.approvals.pendingForSession(id).some((c) => c.kind === 'budget');
  }

  /** A call was answered or cancelled, so the session may be working again. */
  #afterCard(id: string): void {
    if (this.#row(id).status === 'waiting' && this.#deps.approvals.pendingForSession(id).length === 0) this.#deps.status.set(id, 'running');
  }

  #fail(id: string, code: SessionErrorCode, message: string): void {
    this.#deps.log.warn({ session: id, code, error: message }, 'session failed');
    this.#deps.events.add(id, HARNESS_EVENT.error, { code, message });
    this.#deps.status.set(id, 'error');
  }

  /** Nobody waits for the start of this turn, so the session shows why there is none. */
  #notStarted(id: string, error: unknown): void {
    const code = error instanceof HttpError ? error.code : null;
    // Like a turn that ran into the limit: it goes on by itself after the reset.
    if (code === 'fable_used_up') this.#limited(id, { window: 'fable_share', resetsAt: this.#deps.planLimits.fableUsedUpUntil(), extraUsage: false });
    else this.#failedOutsideTurn(id, code === 'fable_off' || code === 'model_refused' ? code : 'start_failed', messageOf(error));
  }

  /** It did not get as far as a turn, so nothing from Claude Code will say that one is over. */
  #failedOutsideTurn(id: string, code: SessionErrorCode, message: string): void {
    this.#fail(id, code, message);
    this.#orchestrator.turnOver(id);
    // Another worker may wait for the report that this gives.
    this.#turns.check();
    this.#checkRest(id);
  }

  // --- the runner -----------------------------------------------------------

  /**
   * Gives a session a message, with whatever waits for it already; null when that is all. It joins a turn
   * that runs. Else it begins one when nothing is in the way, or stores the message and waits in the queue.
   * `beforeSend` runs once it is certain that the message goes out, and by default closes an old budget
   * card: the gateway checks again.
   */
  async #say(id: string, message: HarnessMessage | null, beforeSend: () => void = () => void this.#deps.approvals.expirePending(id, ['budget'])): Promise<void> {
    const { events, status } = this.#deps;
    this.#requireRunner();
    const row = this.#row(id);
    this.#requireClear(row);
    // Its turn has come: `#begin` is next in line and sends whatever waits by then.
    const starting = this.#starting.has(id);
    // Claude Code may still be ending a turn that was stopped. The next one has to wait for that, or it would have no snapshot.
    const joins = !starting && this.#turns.has(id) && this.#inTurn(row);
    // Also when it would join a turn: that one finishes, and nothing new begins. A new one begins on what the user has picked for it.
    this.#requireModel(joins ? row.model : (row.nextModel ?? row.model));
    if (joins || (!starting && row.status !== 'queued' && this.#turns.begin(id))) return this.#deliver(id, message, { joins, beforeSend });

    this.#requireAuth(row.provider);
    beforeSend();
    if (message) events.add(id, HARNESS_EVENT.message, { ...message, unsent: true } satisfies HarnessMessage);
    if (starting) return;
    status.set(id, 'queued');
    this.#turns.check();
  }

  /**
   * Sends everything that waits for a session, and opens it first when it is closed or was opened under
   * another auth mode. Until it is open nothing changes, so a failure leaves it as it was. A turn that
   * begins here has the lock already: then come the snapshot and the messages, in this order. When the
   * connection is lost before the runner has answered, what was on its way waits in the queue: it goes out
   * again as the same message, and the runner knows whether it has it.
   */
  async #deliver(id: string, message: HarnessMessage | null, { joins, beforeSend = () => {} }: { joins: boolean; beforeSend?: () => void }): Promise<void> {
    const sending = this.#turns.sending(id, joins);
    let lost = false;
    try {
      await this.#send(id, message, { joins, beforeSend, sent: sending.sent });
    } catch (error) {
      if (!(error instanceof Unanswered)) throw error;
      lost = true;
    } finally {
      if (sending.done()) this.#afterTurn(id);
    }
    // After `done`, which looks at the queue: it must not begin again before the runner is back.
    if (lost && !this.#turns.has(id)) this.#deps.status.set(id, 'queued');
  }

  async #send(id: string, message: HarnessMessage | null, { joins, beforeSend, sent: taken }: { joins: boolean; beforeSend: () => void; sent: (over: boolean) => void }): Promise<void> {
    const { approvals, calls, db, events, mailbox, status } = this.#deps;
    this.#requireRunner();
    await this.#takeNextModel(id, joins);
    const row = this.#row(id);
    const waited = events.unsent(id);
    const mail = this.#orchestrator.mailFor(id, message !== null || waited.length > 0);
    if (mail.length === 0 && message === null && waited.length === 0 && row.sdkSessionId !== null) {
      // What it waited for has gone out already.
      if (this.#inTurn(row) && !joins) status.set(id, 'idle');
      return;
    }
    /** Not in the transcript before, and not yet taken by the runner. With the mail that is in it. */
    const added = new Map<StoredEvent, readonly MailRow[]>();
    const add = (said: HarnessMessage, rows: readonly MailRow[] = []): StoredEvent =>
      db.transaction(() => {
        mailbox.delivered(rows);
        const event = events.store(id, HARNESS_EVENT.message, { ...said, unsent: true } satisfies HarnessMessage);
        added.set(event, rows);
        return event;
      });
    const out = [...waited, ...mail.map((one) => add(one.message, one.rows)), ...(message !== null ? [add(message)] : [])].map((event): Outgoing => {
      const { payload } = event;
      const taken = (again: boolean) => {
        // What it went out with the first time still holds.
        event.payload = sentOnce(again ? payload : event.payload);
        events.amend(id, event.seq, event.payload);
        // The browser sees a new one for the first time, and one that waited go out: its "รอส่ง" goes away.
        added.delete(event);
        events.announce(event);
      };
      return { event, synthetic: (payload as HarnessMessage).origin === 'worker', taken };
    });
    try {
      const wasOpen = this.#live.has(id);
      const opens = this.#needsProcess(row);
      if (opens) await this.#open(id);
      // Nothing of the conversation exists before the first init, so it starts from the beginning.
      const begun = row.sdkSessionId !== null || (wasOpen && joins);
      // A message during a turn joins it, and the snapshot from its start still holds.
      const turnBegins = !joins || opens;
      beforeSend();
      const before = this.#row(id).status;
      const working = () => status.set(id, calls.hasPending(id) ? 'waiting' : 'running');
      working();
      let sent = false;
      try {
        const { snapshot, missing } = turnBegins ? await this.#snapshot(id) : NO_POINT;
        for (const part of await this.#compose(id, out, begun, snapshot)) {
          const over = await this.#push(id, part).catch(async (error: unknown) => {
            if (!isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE)) throw error;
            // It closed a moment ago (idle timeout).
            this.#live.delete(id);
            await this.#open(id);
            working();
            return this.#push(id, part);
          });
          taken(over);
          sent = true;
        }
        if (missing) events.add(id, HARNESS_EVENT.snapshotFailed, missing);
      } catch (error) {
        // What has gone out already is at work.
        if (!sent) status.set(id, before === 'waiting' && approvals.pendingForSession(id).length === 0 ? 'interrupted' : before);
        throw error;
      }
    } catch (error) {
      for (const [event, rows] of added) {
        if (error instanceof Unanswered) events.announce(event);
        else
          db.transaction(() => {
            events.remove(event);
            mailbox.waitAgain(rows);
          });
      }
      throw toHttpError(error);
    }
  }

  /**
   * Messages as they go to the session, in order. Every message passes here right before it is sent,
   * whoever it is from, so this is also where the session learns what the user has restored since its
   * last one (DESIGN.md "แจ้ง session หลังย้อนไฟล์"). The notice stands in front of the first message. Only
   * when that is a worker's it goes out by itself: it tells of the user's choice, which must not stand
   * below "NOT USER INPUT". The event of the first message keeps the notice, and the one of the last
   * message the snapshot; without a message both go into the newest event, which is sent again.
   */
  async #compose(id: string, out: readonly Outgoing[], begun: boolean, snapshot: string | null): Promise<Part[]> {
    const { events, restores } = this.#deps;
    const { notice, told } = await restores.since(id, begun);
    const newest = out.length === 0 ? events.last(id, HARNESS_EVENT.message) : null;
    const texts = (newest ? [newest] : out.map(({ event }) => event)).map((event, i, all) => {
      const { restored: _restored, snapshot: _snapshot, ...message } = HarnessMessageEvent.parse(event.payload);
      event.payload = { ...message, ...(i === 0 && notice && { restored: notice }), ...(i === all.length - 1 && snapshot !== null && { snapshot }) };
      events.amend(id, event.seq, event.payload);
      return message.text;
    });
    // The browser has the newest message already. Those of `out` it hears of when they are taken.
    if (newest) events.announce({ ...newest, sessionId: id });
    // Not `seq`: the next message gets that of one that was taken back.
    const ids = out.map(({ event }) => String(event.id));
    if (!begun || out.length === 0) {
      const sent = (again: boolean) => {
        told();
        for (const { taken } of out) taken(again);
      };
      return [{ text: withNotice(this.#userMessages(id), notice), ids, sent }];
    }

    const apart = notice !== null && out[0]!.synthetic;
    const parts = out.map(
      ({ synthetic, taken }, i): Part => ({
        text: i === 0 && !apart ? withNotice(texts[0]!, notice) : texts[i]!,
        ids: [ids[i]!],
        ...(synthetic && { synthetic }),
        sent: (again) => {
          if (i === 0) told();
          taken(again);
        },
      }),
    );
    return apart ? [{ text: noticeText(notice), ids: [`notice-${ids[0]!}`], sent: told }, ...parts] : parts;
  }

  /** Answers whether the turn of the message is over, which is so only when the runner had it from before. */
  async #push(id: string, { text, ids, synthetic, sent }: Part): Promise<boolean> {
    const { again } = await this.#deps.runner.request('session.send', { id, message: text, ids, ...(synthetic && { synthetic }) }).catch((error: unknown) => {
      throw isRpcError(error, RPC_ERROR.NOT_CONNECTED) ? new Unanswered(messageOf(error)) : error;
    });
    sent(again !== undefined);
    return again?.inTurn === false;
  }

  /**
   * Sends what waits for a session, above all its mail, and wakes it for that. Nobody waits for this, so a
   * failure shows on the session. Without a runner it goes out at the next hello.
   */
  #deliverWaiting(id: string): void {
    this.#inOrder(id, async () => {
      const row = this.#row(id);
      // One in the queue gets it when it begins.
      if (!this.#deps.runner.hello || row.status === 'queued' || this.#orchestrator.holdsMail(row)) return;
      // The turn that runs finishes first. Then the session shows why the next one does not begin.
      if (this.#turns.has(id) && modelHold(this.#deps, row.model)) return void this.#heldBack.add(id);
      if (this.#orchestrator.mailFor(id).length === 0 && this.#deps.events.unsent(id).length === 0) return;
      await this.#say(id, null);
    }).catch((error: unknown) => {
      if (isOffline(error)) return;
      this.#notStarted(id, error);
    });
  }

  /**
   * Before a turn of a session that can write: the files of its workspace, to go back to (DESIGN.md
   * "ย้อนไฟล์ (undo)"). The turn goes on without one, and `missing` then goes into the transcript. It
   * waits for as long as the runner needs, which stops after 30 seconds: until it has answered it may
   * still be reading the files.
   */
  async #snapshot(id: string): Promise<Point> {
    const { configJson } = this.#row(id);
    if (!configJson || !canWrite(configJson.tools)) return NO_POINT;
    try {
      const { id: snapshot } = await this.#deps.runner.request('snapshot.take', { workspace: path.posix.basename(configJson.cwd), sessionId: id }, { timeoutMs: null });
      return { snapshot, missing: null };
    } catch (error) {
      // Then the message cannot be sent either.
      if (isRpcError(error, RPC_ERROR.NOT_CONNECTED)) throw error;
      this.#deps.log.warn({ err: error, session: id }, 'no snapshot before this turn');
      return { snapshot: null, missing: { reason: isRpcError(error, RPC_ERROR.TIMEOUT) ? 'timeout' : 'failed', message: messageOf(error) } };
    }
  }

  /** The next message goes to a new process: there is none, or it was opened under conditions that no longer hold. */
  #needsProcess(row: Row): boolean {
    const live = this.#live.get(row.id);
    return !live || this.#mustReopen(row, live);
  }

  /** A turn that runs on the plan may finish there; one on the gateway is refused from now on. */
  #mustReopen(row: Row, live: Live): boolean {
    const wanted = sessionAuth(row.model, this.#deps.settings.get('claude.auth_mode'));
    const inTurn = !this.#starting.has(row.id) && this.#inTurn(row);
    if (wanted !== live.auth) return !(live.auth === 'plan' && inTurn);
    // This process has reported the extra usage, or that Fable's share is used up, and would not do it again. Or
    // it may run on another model than the page says.
    return !inTurn && (mustStop(live.limit) || live.model !== row.model);
  }

  async #open(id: string): Promise<void> {
    const prepared = this.#prepare(this.#row(id));
    if (this.#live.has(id)) await this.#close(id);
    await this.#start(id, prepared);
  }

  /**
   * Everything session.start needs. The snapshot says what the session is; auth, env, token,
   * rules and MCP definitions are worked out from current values. Changes nothing.
   */
  #prepare(row: Pick<Row, 'id' | 'agent' | 'provider' | 'sdkSessionId' | 'configJson' | 'autoAccept'>): Prepared {
    const { config, settings, rules, mcp } = this.#deps;
    if (!row.configJson) throw new Error(`session ${row.id} has no config`);
    this.#requireModel(row.configJson.model);
    this.#requireAuth(row.provider);
    const authMode = settings.get('claude.auth_mode');
    const token = sessionAuth(row.configJson.model, authMode) === 'gateway' ? `hst_${randomBytes(32).toString('base64url')}` : null;
    const full = buildSessionConfig(row.configJson, {
      authMode,
      ...(token && { gateway: { url: config.gatewayUrl, token } }),
      rules: rules.forAgent(row.agent),
      mcpServers: mcp.pick(row.configJson.mcp),
      autoCompactWindow: settings.get('sessions.auto_compact_window'),
      autoAccept: row.autoAccept,
      ...(row.sdkSessionId && { resume: row.sdkSessionId }),
    });
    return { config: full, snapshot: { ...row.configJson, auth: full.auth }, tokenHash: token && sha256Hex(token) };
  }

  async #start(id: string, { config, snapshot, tokenHash }: Prepared): Promise<void> {
    const { db, runner } = this.#deps;
    // Before session.start: the process may call the gateway as soon as it is open.
    db.update(sessions).set({ configJson: snapshot, tokenHash }).where(eq(sessions.id, id)).run();
    try {
      await runner.request('session.start', { config });
    } catch (error) {
      this.#clearToken(id);
      // It may still open later, with nobody waiting for it.
      if (isRpcError(error, RPC_ERROR.TIMEOUT)) runner.request('session.close', { id }).catch(() => {});
      throw error;
    }
    this.#live.set(id, newLive(config.auth, config.model));
  }

  /**
   * Sets the mode of an open session. A closed one gets it from its next start, and one in plan mode
   * when it leaves that (`#modeReported`): a change would end plan mode without asking about the plan.
   */
  async #applyMode({ id, configJson }: Row, autoAccept: boolean): Promise<void> {
    const live = this.#live.get(id);
    if (!configJson || !live || live.mode === 'plan') return;
    const wanted = sessionMode(configJson, autoAccept);
    try {
      const { mode } = await this.#deps.runner.request('session.setPermissionMode', { id, mode: wanted });
      if (mode !== null && (mode === 'auto') !== (wanted === 'auto')) throw new RpcError(RPC_ERROR.MODE_REFUSED, `Claude Code runs in ${mode} mode instead of ${wanted}`);
      live.mode = mode ?? wanted;
    } catch (error) {
      // It closed a moment ago (idle timeout).
      if (!isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE)) throw error;
    }
  }

  /**
   * A turn begins on the model that the user has picked for it (decision 51). First of all, so that the transcript says so
   * above a new message, and so that nothing has gone out when Claude Code refuses the model. A message that joins a
   * turn stays on the model of that turn, unless its process has to be replaced.
   */
  async #takeNextModel(id: string, joins: boolean): Promise<void> {
    const row = this.#row(id);
    if (row.nextModel === null || (joins && !this.#needsProcess(row))) return;
    try {
      await this.#switchModel(row, row.nextModel);
    } catch (error) {
      throw toHttpError(error);
    }
  }

  /**
   * Another model, between two turns (DESIGN.md "เลือก model ได้อิสระ", decisions 52 to 57). An open process is asked, and
   * only once Claude Code has taken the model is it stored, so what the page shows is what runs. A process that
   * cannot change, or that did not answer, is closed: the next one starts on what is stored. Everything that
   * goes by the model changes together.
   */
  async #switchModel(row: Row, model: string): Promise<void> {
    const { db, events, hub, log, models, runner, status } = this.#deps;
    const { id, taskId } = row;
    const effort = this.#effortOn(row, model);
    const live = this.#live.get(id);
    if (live) {
      // Already now: should app go away before the answer, this says that the process may run on either (`hello`).
      this.#storeNext(id, model);
      if (!this.#canAsk(row, live, model, effort)) await this.#close(id);
      else {
        live.model = null;
        try {
          await runner.request('session.setModel', { id, model });
          live.model = model;
        } catch (error) {
          // No answer, or the process has just ended.
          if (!isRpcError(error, RPC_ERROR.MODEL_REFUSED)) await this.#close(id);
          else {
            live.model = row.model;
            this.#storeNext(id, row.nextModel);
            throw new HttpError(409, 'model_refused', `Claude Code did not take ${models.label(model)}: ${messageOf(error)}`);
          }
        }
      }
    }

    const autoAccept = row.autoAccept && models.autoMode(model);
    const change: HarnessModelEvent = { from: row.model, to: model, effort: { from: row.effort, to: effort }, autoAcceptOff: row.autoAccept && !autoAccept ? 'no_auto_mode' : null };
    const event = db.transaction(() => {
      const configJson = row.configJson && { ...row.configJson, model, effort: effort ?? undefined };
      db.update(sessions).set({ model, effort, nextModel: null, autoAccept, configJson }).where(eq(sessions.id, id)).run();
      return events.store(id, HARNESS_EVENT.model, change);
    });
    events.announce(event);
    // Claude Code has left `auto` by itself, but for `default`, not for the mode of the agent. The next process gets that one.
    if (change.autoAcceptOff) {
      await this.#applyMode(this.#row(id), false)
        .catch(() => this.#close(id))
        .catch((error: unknown) => log.warn({ err: error, session: id }, 'could not set the permission mode after a change of the model'));
    }
    // The new model does not wait for that reset, so the user can go on now. The timer finds the session no longer limited.
    const limit = row.status === 'limited' ? this.#lastLimit(id) : null;
    if (limit && !limitStops(limit, model)) status.set(id, 'interrupted');
    hub.broadcast({ type: 'session.updated', taskId, sessionId: id });
  }

  /**
   * Whether an open process can change its model. It keeps its effort, and Claude Code checks the model with a request
   * of one token: that one must not be refused for something else than the model.
   */
  #canAsk(row: Row, live: Live, model: string, effort: Effort | null): boolean {
    if (this.#mustReopen(row, live) || effort !== (row.configJson?.effort ?? null)) return false;
    if (live.limit && limitStops(live.limit, model)) return false;
    // The gateway serves no session that was stopped, and none that has used up its budget.
    return live.auth === 'plan' || (WORKING.includes(row.status) && this.#deps.budget.check(row.id).length === 0);
  }

  /** The effort that the session began with, as near as another model has it: so a model in between without that level takes nothing away. */
  #effortOn({ id, effort }: Row, model: string): Effort | null {
    const first = this.#deps.events.ofType(id, HARNESS_EVENT.model)[0];
    return this.#deps.models.effort(model, (first ? HarnessModelEvent.parse(first.payload).effort.from : effort) ?? 'medium');
  }

  #storeNext(id: string, nextModel: string | null): void {
    this.#deps.db.update(sessions).set({ nextModel }).where(eq(sessions.id, id)).run();
  }

  /** The pick of the user that the next turn begins on. None: the model that runs stays. */
  #waitWith({ id, taskId }: Row, nextModel: string | null): void {
    this.#storeNext(id, nextModel);
    this.#deps.hub.broadcast({ type: 'session.updated', taskId, sessionId: id });
  }

  #storeAutoAccept({ id, taskId }: Row, event: HarnessAutoAcceptEvent): void {
    this.#deps.db.update(sessions).set({ autoAccept: event.enabled }).where(eq(sessions.id, id)).run();
    this.#deps.events.add(id, HARNESS_EVENT.autoAccept, event);
    this.#deps.hub.broadcast({ type: 'session.updated', taskId, sessionId: id });
  }

  /** The lock and the slot are free once Claude Code has ended the turn, which the runner tells. */
  async #halt(id: string): Promise<void> {
    const { approvals, calls, runner, status } = this.#deps;
    // An interrupt is no use to a turn without an end. With the process the turn is gone.
    const unclear = this.#isUnclear(this.#row(id));
    // Sent before the waiting calls are answered, so that the agent does not act on those answers.
    const interrupted = !this.#live.has(id) ? Promise.resolve() : unclear ? this.#close(id) : runner.request('session.interrupt', { id });
    interrupted.catch(() => {});
    approvals.expirePending(id, ['budget']);
    status.set(id, 'interrupted');
    calls.expire(id);
    try {
      await interrupted;
    } catch (error) {
      if (isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE) || isRpcError(error, RPC_ERROR.NOT_CONNECTED)) return;
      this.#deps.log.warn({ err: error, session: id }, 'interrupt failed, closing the session');
      await this.#close(id);
    }
  }

  async #close(id: string): Promise<void> {
    try {
      await this.#deps.runner.request('session.close', { id });
    } catch (error) {
      if (!isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE)) throw error;
    }
    this.#live.delete(id);
  }

  /** The gateway token of a process that has ended (DESIGN.md "อายุของ token"). */
  #clearToken(id: string): void {
    this.#deps.db.update(sessions).set({ tokenHash: null }).where(and(eq(sessions.id, id), isNotNull(sessions.tokenHash))).run();
  }

  /** Closes a session in the background, unless its status has changed by the time it is its turn. */
  #closeUnless(id: string, keep: (row: Row) => boolean): void {
    this.#inOrder(id, async () => {
      const row = this.#deps.db.select().from(sessions).where(eq(sessions.id, id)).get();
      if (!row || !keep(row)) await this.#close(id);
    }).catch((error: unknown) => this.#deps.log.warn({ err: error, session: id }, 'could not close the session'));
  }

  // --- helpers --------------------------------------------------------------

  /** One operation at a time per session, in the order they were asked for. */
  #inOrder<T>(id: string, run: () => Promise<T>): Promise<T> {
    const result = (this.#queues.get(id) ?? Promise.resolve()).then(run);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.#queues.set(id, settled);
    void settled.then(() => {
      if (this.#queues.get(id) === settled) this.#queues.delete(id);
    });
    return result;
  }

  #row(id: string): Row {
    const row = this.#deps.db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row) throw new HttpError(404, 'session_not_found', 'No such session.');
    return row;
  }

  #sessionsOf(taskId: string): Row[] {
    const { db } = this.#deps;
    if (!db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get()) throw new HttpError(404, 'task_not_found', 'No such task.');
    return db.select().from(sessions).where(eq(sessions.taskId, taskId)).all();
  }

  #requireRunner(): RunnerHello {
    const { hello } = this.#deps.runner;
    if (!hello) throw offline(503);
    return hello;
  }

  /** Only the user ends a turn whose end Claude Code has not told. Until then the session takes nothing. */
  #requireClear(row: Row): void {
    if (this.#isUnclear(row)) throw new HttpError(409, 'turn_unclear', 'Claude Code has not said that the last turn is over. Stop the session first.');
  }

  /** No turn begins on Fable while its switch is off, or once its share of the plan is used up (DESIGN.md "เลือก model ได้อิสระ", decisions 13 and 25). */
  #requireModel(model: string): void {
    const problem = modelRefusal(this.#deps, model);
    if (problem) throw problem;
  }

  #requireAuth(provider: Row['provider']): void {
    if (provider !== 'anthropic' || this.#deps.settings.get('claude.auth_mode') !== 'api_key' || this.#deps.config.anthropicApiKey) return;
    throw new HttpError(400, 'api_key_missing', 'API key mode needs ANTHROPIC_API_KEY in .env.');
  }

  #resumeText(id: string): string {
    const { events } = this.#deps;
    if (this.#row(id).status === 'limited') {
      const resetsAt = this.#lastLimit(id)?.resetsAt ?? null;
      if (resetsAt !== null && resetsAt <= Date.now()) return LIMIT_RESET_MESSAGE;
    }
    const notRun = events.last(id, HARNESS_EVENT.notRun);
    // Only a call the session has not been told about yet.
    if (!notRun || notRun.seq < (events.last(id, HARNESS_EVENT.message)?.seq ?? 0)) return RESUME_MESSAGE;
    return `${RESUME_MESSAGE} Your last ${HarnessNotRunEvent.parse(notRun.payload).toolName} call was waiting for approval and did not run.`;
  }

  #userMessages(id: string): string {
    return this.#deps.events
      .ofType(id, HARNESS_EVENT.message)
      .map((e) => HarnessMessageEvent.parse(e.payload))
      .filter((m) => m.origin === 'user' || m.origin === 'plan' || m.origin === 'main')
      .map((m) => m.text)
      .join('\n\n');
  }
}

/** Only `auto` is the user's to give. The agent's own modes may change by themselves, and plan mode asks before it ends. */
const modeFits = (autoAccept: boolean, mode: string) => (autoAccept ? mode === 'auto' || mode === 'plan' : mode !== 'auto');
const isRpcError = (error: unknown, code: number) => error instanceof RpcError && error.code === code;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isOffline = (error: unknown) => isRpcError(error, RPC_ERROR.NOT_CONNECTED) || (error instanceof HttpError && error.code === 'runner_offline');
/** A message that waited, as it is stored once the session has it. */
const sentOnce = (payload: unknown) => {
  const { unsent: _unsent, ...message } = HarnessMessageEvent.parse(payload);
  return message;
};
const noAutoMode = (label: string) => `${label} has no auto mode, which auto-accept needs.`;
const offline = (status: 409 | 503) => new HttpError(status, 'runner_offline', 'The runner is not connected.');

function toHttpError(error: unknown): unknown {
  if (!(error instanceof RpcError)) return error;
  return error.code === RPC_ERROR.NOT_CONNECTED ? offline(503) : new HttpError(502, 'session_start_failed', error.message);
}
