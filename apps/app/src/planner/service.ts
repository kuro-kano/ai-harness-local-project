import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, eq, inArray, isNotNull, max } from 'drizzle-orm';
import type { Logger } from 'pino';
import {
  ALWAYS_DENIED,
  Plan,
  RPC_ERROR,
  RpcError,
  assumedOption,
  canRunAs,
  clipPlanTitle,
  diffPlans,
  planJsonSchema,
  planModelProblem,
  titleFromRequest,
  validatePlan,
  providerOf,
} from '@harness/shared';
import type {
  ApprovePlanResponse,
  BudgetReason,
  CreateTaskRequest,
  CreateTaskResponse,
  PermissionResult,
  PlannerError,
  PlannerErrorCode,
  PlannerStatus,
  RevisePlanRequest,
  RevisePlannerRequest,
  RunnerHello,
  SavePlanEditsRequest,
  SavePlanEditsResponse,
  SessionAuth,
  SessionConfig,
  SessionConfigSnapshot,
  SessionEndedParams,
  SessionLimit,
} from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db/client.ts';
import { plannerTurns, plans, tasks, workspaces } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import { newId, sha256Hex } from '../ids.ts';
import { describeExceeded } from '../services/budget.ts';
import type { BudgetService, ExceededCap } from '../services/budget.ts';
import { requireNoCommand } from '../services/commands.ts';
import type { EventsHub } from '../services/events-hub.ts';
import type { HealthService } from '../services/health.ts';
import { modelRefusal } from '../services/fable.ts';
import type { ModelCatalog } from '../services/model-catalog.ts';
import { mustStop } from '../services/plan-limits.ts';
import type { PlanLimitsService } from '../services/plan-limits.ts';
import type { RunnerHub } from '../services/runner-hub.ts';
import type { SettingsService } from '../services/settings.ts';
import type { TasksService } from '../services/tasks.ts';
import type { UsageService } from '../services/usage.ts';
import type { WorkspacesService } from '../services/workspaces.ts';
import { buildSessionConfig, sessionAuth } from '../sessions/config-builder.ts';
import type { SessionManager } from '../sessions/manager.ts';
import { asSdkMessage, isRecord, turnOutcome } from '../sessions/messages.ts';
import type { SdkMessage } from '../sessions/messages.ts';
import { UsageTracker } from '../sessions/usage-tracker.ts';
import { buildPlannerInput, buildRedraftMessage, buildReplayMessage, buildRetryMessage, buildRevisionMessage, catalogText, hasCatalog, hasThisCatalog, isRetryMessage, withNewCatalog } from './input.ts';
import type { PickedModel, PlannerCatalog, PlannerTurn } from './input.ts';
import { modelPicks } from './picks.ts';
import type { PlannerTraffic } from './traffic.ts';

/** Runner session ids of Planners: `planner-<task id>` (DESIGN.md "Planner"). */
export const PLANNER_ID_PREFIX = 'planner-';
export const isPlannerId = (id: string) => id.startsWith(PLANNER_ID_PREFIX);
export const plannerId = (taskId: string) => `${PLANNER_ID_PREFIX}${taskId}`;
const taskIdOf = (id: string) => id.slice(PLANNER_ID_PREFIX.length);

/** The only tool a Planner has. Claude Code adds it for outputFormat. */
const STRUCTURED_OUTPUT = 'StructuredOutput';
/** How health and the log name the Planner among agents. */
const PLANNER_NAME = 'Planner';
/** Claude Code's answer to a resume whose transcript is gone (DESIGN.md "ความต่างของ SDK" row 22). */
const MISSING_CONVERSATION = 'No conversation found with session ID';

type TaskRow = typeof tasks.$inferSelect;
type TurnRow = typeof plannerTurns.$inferSelect;
type PlanRow = typeof plans.$inferSelect;

/** A Planner process that is open in the runner. */
type Live = {
  auth: SessionAuth;
  authFailed: boolean;
  tracker: UsageTracker;
  limit: SessionLimit | null;
  /** App interrupted the turn because the plan's extra usage would spend money. */
  halted: boolean;
  unexpectedTools: string;
  /** Messages sent whose result has not come yet. A result while a newer message waits is an old turn's. */
  awaiting: number;
  /** Opened with `resume` and no turn has started yet: a failed resume shows here. */
  resumed: boolean;
  /** Being replaced by a replay: its end is no failure. */
  replacing: boolean;
};
const newLive = (auth: SessionAuth, resumed: boolean): Live => ({
  auth,
  authFailed: false,
  tracker: new UsageTracker(),
  limit: null,
  halted: false,
  unexpectedTools: '',
  awaiting: 0,
  resumed,
  replacing: false,
});

export type PlannerServiceDeps = {
  config: Pick<AppConfig, 'anthropicApiKey' | 'gatewayUrl'>;
  db: Db;
  log: Logger;
  settings: Pick<SettingsService, 'get'>;
  models: Pick<ModelCatalog, 'cannotRun' | 'describe' | 'effort' | 'forStart' | 'forPlanner' | 'isOff' | 'problem' | 'requirePick' | 'resolve'>;
  agents: Pick<AgentsService, 'list' | 'ready' | 'forSession'>;
  workspaces: Pick<WorkspacesService, 'scan'>;
  runner: Pick<RunnerHub, 'request' | 'hello'>;
  hub: Pick<EventsHub, 'broadcast'>;
  tasks: Pick<TasksService, 'planValidation'>;
  budget: Pick<BudgetService, 'checkTask'>;
  health: Pick<HealthService, 'reportSession' | 'reportTools'>;
  usage: Pick<UsageService, 'record'>;
  planLimits: Pick<PlanLimitsService, 'fableUsedUpUntil' | 'record'>;
  /** Confirm starts the main session there. */
  sessions: Pick<SessionManager, 'startMain'>;
  /** assets/prompts/planner.md */
  prompt: string;
};

/**
 * The Planner of every task (DESIGN.md "วางแผน" and "Planner"): a runner session with id
 * `planner-<task id>` and no row in `sessions`. It drafts plans, stores them as versions, sends a
 * plan that does not pass back once, and keeps its conversation in planner_turns so that it can be
 * replayed when the SDK session cannot be resumed.
 */
export class PlannerService implements PlannerTraffic {
  readonly #deps: PlannerServiceDeps;
  readonly #live = new Map<string, Live>();
  /** Drafts written as `drafting` whose message is not with the runner yet. */
  readonly #starting = new Set<string>();
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(deps: PlannerServiceDeps) {
    this.#deps = deps;
  }

  // --- what the user does ---------------------------------------------------

  /** New task with the Planner: the task in `planning`, its first message stored, then the first draft. */
  async createTask(request: CreateTaskRequest): Promise<CreateTaskResponse> {
    const { db, settings, hub } = this.#deps;
    // None of the user's texts reaches Claude Code as a command here, because something always stands in front of
    // it. But whoever typed one wanted the command, and the draft would only cost.
    requireNoCommand(request.request);
    const workspace = db.select().from(workspaces).where(eq(workspaces.id, request.workspaceId)).get();
    if (!workspace) throw new HttpError(404, 'workspace_not_found', 'No such workspace.');
    this.#requireRunner();
    const own = settings.get('planner.model');
    const picked = request.plannerModel ?? own;
    this.#deps.models.requirePick(picked, { own, planner: true });
    // The full ID, so every revision runs on the same model.
    const model = await this.#deps.models.forStart(picked);
    this.#requireModel(model);
    const catalog = await this.#catalog();
    this.#requireMainAgent(catalog);
    const scan = await this.#deps.workspaces.scan(workspace.name);
    const budgetCapUsd = request.budgetUsd ?? settings.get('budget.task_usd');
    const first = buildPlannerInput({
      ...catalog,
      limits: { taskBudgetUsd: budgetCapUsd, maxConcurrentSessions: settings.get('sessions.max_concurrent'), maxWorkers: settings.get('workers.max_per_plan') },
      workspace: { files: scan.files, truncated: scan.truncated },
      request: request.request,
    });

    const taskId = newId();
    db.transaction(() => {
      db.insert(tasks)
        .values({
          id: taskId,
          // The first line until the first plan comes; then the plan's title (DESIGN.md "วางแผน" item 4).
          title: titleFromRequest(request.request),
          request: request.request,
          workspaceId: workspace.id,
          status: 'planning',
          budgetCapUsd,
          plannerEffort: request.plannerEffort ?? settings.get('planner.effort'),
          plannerModel: model,
          plannerStatus: 'drafting',
        })
        .run();
      this.#addTurn(taskId, 'user', first);
      this.#starting.add(taskId);
    });
    hub.broadcast({ type: 'task.updated', taskId });
    await this.#inOrder(taskId, () => this.#begin(taskId, first)).finally(() => this.#starting.delete(taskId));
    return { taskId, sessionId: null };
  }

  /** A new version from feedback, answers and the card's stored edits (DESIGN.md "วางแผน" item 6). */
  async revise(planId: string, request: RevisePlanRequest): Promise<void> {
    if (request.feedback !== undefined) requireNoCommand(request.feedback);
    // Before the checks: nothing may come between them and the draft, or two revises at once would both pass.
    const catalog = await this.#catalog();
    const plan = this.#plan(planId);
    const task = this.#requireCurrent(plan);
    this.#requireRunner();
    this.#requireModel(task.plannerModel);
    const revision = buildRevisionMessage({
      feedback: request.feedback,
      answers: request.answers,
      edits: plan.editedJson ? diffPlans(plan.json, plan.editedJson) : [],
      picks: this.#picks(task),
    });
    const text = this.#withCatalogIfNew(task, catalog, revision);
    this.#newDraft(task.id, () => this.#addTurn(task.id, 'user', text));
    await this.#inOrder(task.id, () => this.#begin(task.id, text)).finally(() => this.#starting.delete(task.id));
  }

  /**
   * After a stopped or failed draft: the message that has no answer goes again. When the last
   * message has an answer (two answers without a plan), the draft starts over with its first message.
   */
  async retry(taskId: string): Promise<void> {
    const task = this.#task(taskId);
    if (task.status !== 'planning') throw new HttpError(409, 'not_planning', 'The task is not being planned.');
    if (task.plannerStatus === 'drafting') throw new HttpError(409, 'planner_busy', 'The Planner is drafting.');
    if (task.plannerStatus !== 'stopped' && task.plannerStatus !== 'failed') throw new HttpError(409, 'nothing_to_retry', 'The last draft did not stop or fail.');
    this.#requireRunner();
    this.#requireModel(task.plannerModel);
    const turns = this.#turns(taskId);
    const last = turns.at(-1);
    const unanswered = last?.role === 'user' ? last : null;
    const text = unanswered?.content ?? turns.findLast((t) => t.role === 'user' && !isRetryMessage(t.content))?.content;
    if (text === undefined) throw new HttpError(409, 'nothing_to_retry', 'The Planner has no message to send again.');
    this.#newDraft(taskId, () => {
      // Sent again: the same row, with the time it was sent last.
      if (unanswered) this.#deps.db.update(plannerTurns).set({ createdAt: Date.now() }).where(eq(plannerTurns.id, unanswered.id)).run();
      else this.#addTurn(taskId, 'user', text);
    });
    await this.#inOrder(taskId, () => this.#begin(taskId, text)).finally(() => this.#starting.delete(taskId));
  }

  /**
   * Revise when no plan waits: the first draft stopped or failed, also out of turns without a plan.
   * With a plan, the plan's own revise carries the card's answers and edits.
   */
  async redraft(taskId: string, { feedback }: RevisePlannerRequest): Promise<void> {
    requireNoCommand(feedback);
    // Before the checks, as in revise().
    const catalog = await this.#catalog();
    const task = this.#task(taskId);
    if (task.status !== 'planning') throw new HttpError(409, 'not_planning', 'The task is not being planned.');
    if (task.plannerStatus === 'drafting') throw new HttpError(409, 'planner_busy', 'The Planner is drafting. Stop the draft first.');
    if (this.#proposed(taskId)) throw new HttpError(409, 'plan_proposed', 'A plan waits for you: revise that plan.');
    this.#requireRunner();
    this.#requireModel(task.plannerModel);
    const text = this.#withCatalogIfNew(task, catalog, buildRedraftMessage(feedback));
    this.#newDraft(taskId, () => this.#addTurn(taskId, 'user', text));
    await this.#inOrder(taskId, () => this.#begin(taskId, text)).finally(() => this.#starting.delete(taskId));
  }

  /**
   * The card's edits, saved as the user makes them (DESIGN.md "Plan card"): the whole plan as the
   * card shows it, null when it equals the Planner's. Only the plan that waits, never while drafting.
   * In line with Confirm, so edits that arrive after it find the plan approved. No broadcast: the
   * tab that edits has them, and a refetch on every save would fight the typing.
   * The auto-accept toggles come along but are no edit: the Planner never hears of them, and a new
   * version starts without any.
   */
  async saveEdits(planId: string, { edited, autoAccept }: SavePlanEditsRequest): Promise<SavePlanEditsResponse> {
    const { db } = this.#deps;
    const { taskId } = this.#plan(planId);
    return this.#inOrder(taskId, async () => {
      const plan = this.#plan(planId);
      const task = this.#requireCurrent(plan);
      const stored = edited && !isDeepStrictEqual(edited, plan.json) ? edited : null;
      const keys = autoAcceptKeys(stored ?? plan.json, autoAccept);
      db.update(plans).set({ editedJson: stored, autoAcceptJson: keys.length > 0 ? keys : null }).where(eq(plans.id, planId)).run();
      return { edited: stored, autoAccept: keys, warnings: validatePlan(stored ?? plan.json, this.#deps.tasks.planValidation(task.budgetCapUsd)) };
    });
  }

  /**
   * Confirm (DESIGN.md "Planner"): the plan as the card shows it (with its stored edits) becomes
   * `approved` and the task `running`, with the plan's title; the Planner is closed and its token
   * cleared; then main starts with the approved prompt. Only the plan that waits, never while
   * drafting, never with errors.
   */
  async approve(planId: string): Promise<ApprovePlanResponse> {
    const { db, hub } = this.#deps;
    const { taskId } = this.#plan(planId);
    return this.#inOrder(taskId, async () => {
      // Read in line: edits saved before Confirm are in it.
      const plan = this.#plan(planId);
      const task = this.#requireCurrent(plan);
      const approved = plan.editedJson ?? plan.json;
      const errors = validatePlan(approved, this.#deps.tasks.planValidation(task.budgetCapUsd));
      if (errors.length > 0) throw new HttpError(400, 'plan_invalid', 'The plan does not pass its checks.', errors);
      const workspace = db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, task.workspaceId)).get();
      if (!workspace) throw new Error(`task ${taskId} has no workspace`);
      const { main } = approved;
      const sessionId = await this.#deps.sessions.startMain({
        taskId,
        plan: approved,
        workspace: workspace.name,
        agent: this.#deps.agents.forSession(main.agent, 'main', { model: main.model }),
        overrides: { model: main.model, effort: main.effort },
        budgetUsd: Math.min(main.budget_usd, task.budgetCapUsd),
        autoAccept: plan.autoAcceptJson?.includes('main') ?? false,
        message: { origin: 'plan', text: main.prompt, planVersion: plan.version },
        write: () => {
          // Again inside the transaction: nothing may have changed while the workspace was scanned.
          this.#requireCurrent(plan);
          db.update(plans).set({ status: 'approved' }).where(eq(plans.id, planId)).run();
          db.update(tasks).set({ status: 'running', title: approved.title, plannerTokenHash: null }).where(eq(tasks.id, taskId)).run();
        },
      });
      hub.broadcast({ type: 'plan.updated', taskId, planId });
      this.#closeInBackground(taskId);
      return { sessionId };
    });
  }

  /**
   * Cancel while planning, also during a draft (DESIGN.md "Planner"): the Planner is closed and its
   * token cleared, the waiting plan and the task become `cancelled`. A late result is dropped; its
   * usage is still recorded.
   */
  async cancel(taskId: string): Promise<void> {
    const { db, hub } = this.#deps;
    const task = db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new HttpError(404, 'task_not_found', 'No such task.');
    if (task.status !== 'planning') throw new HttpError(409, 'not_planning', 'Only a task that is being planned can be cancelled.');
    await this.#inOrder(taskId, async () => {
      const proposed = this.#proposed(taskId);
      const { changes } = db.transaction(() => {
        db.update(plans)
          .set({ status: 'cancelled' })
          .where(and(eq(plans.taskId, taskId), eq(plans.status, 'proposed')))
          .run();
        // Nothing drafts any more.
        db.update(tasks)
          .set({ plannerStatus: 'stopped', plannerFinishedAt: Date.now() })
          .where(and(eq(tasks.id, taskId), eq(tasks.plannerStatus, 'drafting')))
          .run();
        return db
          .update(tasks)
          .set({ status: 'cancelled', plannerTokenHash: null })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, 'planning')))
          .run();
      });
      if (changes === 0) throw new HttpError(409, 'not_planning', 'Only a task that is being planned can be cancelled.');
      hub.broadcast({ type: 'task.updated', taskId });
      if (proposed) hub.broadcast({ type: 'plan.updated', taskId, planId: proposed.id });
      if (this.#live.has(taskId)) {
        await this.#close(taskId).catch((error: unknown) => this.#deps.log.warn({ err: error, taskId }, 'could not close the Planner'));
      }
    });
  }

  /** Stop task while drafting: the draft is interrupted and the Planner is `stopped`. Does nothing otherwise. */
  async stop(taskId: string): Promise<void> {
    const task = this.#deps.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (task?.status !== 'planning' || task.plannerStatus !== 'drafting') return;
    await this.#inOrder(taskId, async () => {
      if (this.#task(taskId).plannerStatus !== 'drafting') return;
      this.#setStatus(taskId, 'stopped');
      if (!this.#live.has(taskId)) return;
      try {
        await this.#deps.runner.request('session.interrupt', { id: plannerId(taskId) });
      } catch (error) {
        if (isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE) || isRpcError(error, RPC_ERROR.NOT_CONNECTED)) return;
        this.#deps.log.warn({ err: error, taskId }, 'Planner: interrupt failed, closing it');
        await this.#close(taskId);
      }
    });
  }

  // --- what the runner reports ----------------------------------------------

  hello(hello: RunnerHello): void {
    const { db } = this.#deps;
    const before = new Map(this.#live);
    this.#live.clear();
    const listed = new Set(hello.liveSessionIds.filter(isPlannerId).map(taskIdOf));
    for (const taskId of listed) {
      const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (task?.status !== 'planning') {
        // Confirmed, cancelled, or of another database: nobody waits for it.
        this.#closeInBackground(taskId);
        continue;
      }
      // A token is stored only for a process that went through the gateway.
      const live = before.get(taskId) ?? { ...newLive(task.plannerTokenHash ? 'gateway' : 'plan', false), awaiting: task.plannerStatus === 'drafting' ? 1 : 0 };
      live.tracker.gap();
      live.halted = false;
      this.#live.set(taskId, live);
    }
    const others = db
      .select({ id: tasks.id, status: tasks.status, plannerStatus: tasks.plannerStatus, tokenHash: tasks.plannerTokenHash })
      .from(tasks)
      .where(inArray(tasks.plannerStatus, ['drafting', 'ready', 'stopped', 'failed']))
      .all()
      .filter(({ id }) => !listed.has(id) && !this.#starting.has(id));
    for (const task of others) {
      // Its process is gone: nothing may use its token any more.
      if (task.tokenHash) this.#clearToken(task.id);
      // Its result is lost with it (DESIGN.md "Planner": restart while drafting).
      if (task.status === 'planning' && task.plannerStatus === 'drafting') this.#setStatus(task.id, 'stopped');
    }
  }

  event(id: string, raw: unknown): void {
    const taskId = taskIdOf(id);
    const live = this.#live.get(taskId);
    const message = asSdkMessage(raw);
    if (!live || !message) {
      this.#deps.log.warn({ taskId, type: message?.type }, 'Planner: ignored an event of a process that is not open');
      return;
    }
    if (message.type === 'system' && message.subtype === 'init') this.#turnStarted(taskId, live, message);
    else if (message.type === 'assistant' && message.error === 'authentication_failed') live.authFailed = true;
    // The gateway meters what goes through it.
    if (live.auth === 'plan') this.#meter(taskId, live, message);
    if (message.type === 'result') this.#turnEnded(taskId, live, message);
  }

  ended({ id, reason, error }: SessionEndedParams): void {
    const taskId = taskIdOf(id);
    const live = this.#live.get(taskId);
    // Not open as far as app knows: a process app has already replaced, whose token is not this one's.
    if (!live) return;
    this.#live.delete(taskId);
    this.#clearToken(taskId);
    if (live.replacing || live.awaiting === 0) return;
    // The runner's idle timer runs only between turns: it starts at session.start and at each
    // result, and every send stops it. So it never ends a draft. A message it raced is refused
    // (SESSION_NOT_LIVE), and #send opens the process again.
    if (reason === 'idle_timeout') return;
    const task = this.#deps.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (task?.status !== 'planning' || task.plannerStatus !== 'drafting') return;
    // Closed by app (or the runner shutting down): the result was lost.
    if (reason === 'closed') this.#setStatus(taskId, 'stopped');
    else this.#fail(taskId, 'session_crashed', error ?? 'Claude Code ended in the middle of a draft.');
  }

  /** The Planner has no tools; StructuredOutput never asks (DESIGN.md "ความต่างของ SDK" row 18). */
  permissionRequest(): Promise<PermissionResult> {
    return Promise.resolve({ behavior: 'deny', message: 'The Planner has no tools.', interrupt: false });
  }

  permissionCancelled(): void {}

  // --- turns ----------------------------------------------------------------

  #turnStarted(taskId: string, live: Live, message: SdkMessage): void {
    live.authFailed = false;
    live.resumed = false;
    const task = this.#task(taskId);
    if (message.session_id && message.session_id !== task.plannerSdkSessionId) {
      this.#deps.db.update(tasks).set({ plannerSdkSessionId: message.session_id }).where(eq(tasks.id, taskId)).run();
    }
    // Claude Code should offer only StructuredOutput. If it ever offers more, the user has to know.
    if (!Array.isArray(message.tools)) return;
    const unexpected = message.tools.filter((tool): tool is string => typeof tool === 'string' && tool !== STRUCTURED_OUTPUT);
    this.#deps.health.reportTools(PLANNER_NAME, unexpected);
    const names = unexpected.join(', ');
    if (names && names !== live.unexpectedTools) this.#deps.log.warn({ taskId, tools: unexpected }, 'Planner has tools other than StructuredOutput');
    live.unexpectedTools = names;
  }

  #turnEnded(taskId: string, live: Live, message: SdkMessage): void {
    const { health, settings } = this.#deps;
    live.awaiting = Math.max(0, live.awaiting - 1);
    const { halted, authFailed, resumed } = live;
    live.halted = false;
    live.resumed = false;
    const outcome = turnOutcome(message, authFailed);
    // The gateway refuses Claude once the setting is subscription. The login itself is fine.
    const modeChanged = outcome.kind === 'error' && outcome.status === 403 && live.auth === 'gateway' && settings.get('claude.auth_mode') === 'subscription';
    const task = this.#task(taskId);
    // Only while the task plans is the token one the gateway knows. After Confirm or Cancel it
    // answers 401 to the old token, which says nothing about the login (DESIGN.md "อายุของ token").
    if (!modeChanged && task.status === 'planning') {
      const mode = live.auth === 'plan' ? 'subscription' : 'api_key';
      if (outcome.kind === 'success') health.reportSession(mode, null);
      else if (outcome.kind === 'error' && outcome.code === 'auth_failed') health.reportSession(mode, outcome.message);
    }

    // A newer message waits for its own turn: this one was stopped.
    if (live.awaiting > 0) return;
    // Stopped, cancelled or confirmed meanwhile: the result is dropped, its usage is kept.
    if (task.status !== 'planning' || task.plannerStatus !== 'drafting') return;

    if (resumed && missingConversation(message)) {
      live.replacing = true;
      this.#later(taskId, () => this.#replay(taskId));
      return;
    }
    switch (outcome.kind) {
      case 'aborted':
        if (halted && live.limit) this.#limited(taskId, live.limit);
        // Interrupted by nobody here: it did not finish.
        else this.#setStatus(taskId, 'stopped');
        return;
      case 'budget': {
        const exceeded = this.#deps.budget.checkTask(taskId);
        this.#fail(taskId, 'budget', `The gateway refused the draft: ${describeExceeded(exceeded) || 'a budget was reached'}.`, { reason: budgetReason(exceeded) });
        return;
      }
      case 'error':
        if (modeChanged) this.#fail(taskId, 'auth_mode_changed', 'Claude auth changed to subscription. Retry to draft on the plan.');
        else if (outcome.status === 429 && live.limit) this.#limited(taskId, live.limit);
        // Out of turns without calling StructuredOutput: an answer without a plan.
        else if (outcome.code === 'max_turns') this.#later(taskId, () => this.#answered(taskId, undefined));
        else this.#fail(taskId, outcome.code, outcome.message);
        return;
      case 'success':
        this.#later(taskId, () => this.#answered(taskId, (message as { structured_output?: unknown }).structured_output));
    }
  }

  /**
   * An answer of the draft (DESIGN.md "Plan"): a plan that parses and passes is stored. The first
   * answer that does not parse or pass goes back once; after that a plan is stored with its
   * warnings, and an answer that does not parse ends the draft with `no_plan`.
   */
  async #answered(taskId: string, structured: unknown): Promise<void> {
    if (this.#task(taskId).plannerStatus !== 'drafting') return;
    const lastUser = this.#turns(taskId).findLast((t) => t.role === 'user');
    const retried = lastUser !== undefined && isRetryMessage(lastUser.content);
    const content = structured === undefined ? 'No plan: the answer did not call StructuredOutput.' : JSON.stringify(structured);
    const parsed = structured === undefined ? null : Plan.safeParse(structured);

    if (!parsed?.success) {
      this.#addTurn(taskId, 'assistant', content);
      if (retried) {
        // "Out of turns without a plan" when it never called StructuredOutput (DESIGN.md "Plan").
        const reason = structured === undefined ? 'max_turns' : 'invalid_twice';
        const why = reason === 'max_turns' ? 'ran out of turns without a plan' : 'answered with a plan that does not parse';
        return this.#fail(taskId, 'no_plan', `After the harness sent its answer back, the Planner again ${why}.`, { reason });
      }
      const errors = parsed ? parsed.error.issues.map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`) : ['Your answer has no plan. Answer by calling the StructuredOutput tool with the whole plan.'];
      return this.#sendBack(taskId, errors);
    }
    // A long title is cut, not an error.
    const plan = clipPlanTitle(parsed.data);
    const task = this.#task(taskId);
    const errors = validatePlan(plan, this.#deps.tasks.planValidation(task.budgetCapUsd));
    if (errors.length > 0 && !retried) {
      this.#addTurn(taskId, 'assistant', content);
      return this.#sendBack(taskId, errors);
    }
    for (const question of plan.questions) {
      if (!assumedOption(question)) this.#deps.log.warn({ taskId, question: question.question, assumed: question.assumed }, 'Planner: assumed is not one of the options');
    }
    this.#store(taskId, plan, content);
  }

  /** Version N+1 `proposed`, the one before `superseded`; the task takes the plan's title while planning. */
  #store(taskId: string, plan: Plan, content: string): void {
    const { db, hub } = this.#deps;
    const planId = newId();
    const at = Date.now();
    db.transaction(() => {
      const latest = db.select({ version: max(plans.version) }).from(plans).where(eq(plans.taskId, taskId)).get()?.version ?? 0;
      db.update(plans)
        .set({ status: 'superseded' })
        .where(and(eq(plans.taskId, taskId), eq(plans.status, 'proposed')))
        .run();
      db.insert(plans).values({ id: planId, taskId, version: latest + 1, json: plan, status: 'proposed' }).run();
      this.#addTurn(taskId, 'assistant', content, planId, at);
      // The draft ended when its plan was stored (migration 0004 fills old rows the same way).
      db.update(tasks).set({ title: plan.title, plannerStatus: 'ready', plannerErrorJson: null, plannerFinishedAt: at }).where(eq(tasks.id, taskId)).run();
    });
    hub.broadcast({ type: 'plan.updated', taskId, planId });
    hub.broadcast({ type: 'task.updated', taskId });
  }

  /** The harness's own message within the draft: what did not pass, once. */
  async #sendBack(taskId: string, errors: readonly string[]): Promise<void> {
    const text = buildRetryMessage(errors);
    this.#addTurn(taskId, 'user', text);
    await this.#begin(taskId, text);
  }

  /** The transcript is gone: the message goes again, to a new SDK session (`#send`). */
  async #replay(taskId: string): Promise<void> {
    this.#deps.log.warn({ taskId }, 'Planner: the conversation could not be resumed, replaying it from planner_turns');
    await this.#close(taskId);
    this.#deps.db.update(tasks).set({ plannerSdkSessionId: null }).where(eq(tasks.id, taskId)).run();
    if (this.#task(taskId).plannerStatus !== 'drafting') return;
    await this.#begin(taskId, this.#turns(taskId).findLast((t) => t.role === 'user')?.content ?? '');
  }

  #limited(taskId: string, limit: SessionLimit): void {
    this.#fail(taskId, 'limited', 'The plan usage limit was reached.', { resetsAt: limit.resetsAt });
  }

  // --- the plan: ledger and limits ------------------------------------------

  /** Usage and limits of a Planner on the plan: rows of the task without a session, `source` sdk. */
  #meter(taskId: string, live: Live, message: SdkMessage): void {
    if (message.type === 'rate_limit_event') {
      const limit = this.#deps.planLimits.record(message.rate_limit_info, this.#task(taskId).plannerModel ?? '');
      if (limit !== undefined) live.limit = limit;
      // Going on would spend money on extra usage, or could once Fable's share is used up: the draft stops and waits for the reset.
      if (mustStop(live.limit) && !live.halted && live.awaiting > 0) {
        live.halted = true;
        this.#deps.runner.request('session.interrupt', { id: plannerId(taskId) }).catch((error: unknown) => {
          if (!isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE) && !isRpcError(error, RPC_ERROR.NOT_CONNECTED)) this.#deps.log.warn({ err: error, taskId }, 'Planner: interrupt failed');
        });
      }
    }
    const tracked = live.tracker.read(message);
    if (!tracked) return;
    const model = this.#task(taskId).plannerModel ?? '';
    tracked.rowId = this.#deps.usage.record(
      { taskId, sessionId: null, kind: 'planner', source: 'sdk', provider: providerOf(model), reportedModel: tracked.model, sessionModel: model, tokens: tracked.tokens },
      tracked.rowId,
    );
  }

  // --- what the Planner chooses from ----------------------------------------

  /**
   * The agents that can start and the models whose switch is on, without what cannot run now: a model, and the
   * agents whose own it is (DESIGN.md "เลือก model ได้อิสระ", decisions 6, 19 and 29). They are left out of what the
   * Planner reads and of nothing else: a plan that waits stays as it is (decision 38).
   */
  async #catalog(): Promise<PlannerCatalog> {
    const { agents, models } = this.#deps;
    // First, because it asks Ollama, and the agents go by the same answer.
    const picks = await models.forPlanner();
    const ready = agents.ready().filter(({ frontmatter }) => models.cannotRun(frontmatter.model) === null);
    return { agents: ready.map((agent) => ({ ...agent, model: models.describe(agent.frontmatter.model) })), models: picks };
  }

  /** Without an agent for main there is no plan, and a draft would only cost money (decision 39). `details`: why, for each agent that could be one. */
  #requireMainAgent({ agents }: PlannerCatalog): void {
    if (agents.some(({ frontmatter }) => canRunAs(frontmatter.role, 'main'))) return;
    const reasons = this.#deps.agents.list().flatMap(({ name, frontmatter, issues }) => {
      if (frontmatter && !canRunAs(frontmatter.role, 'main')) return [];
      const why = issues.length > 0 ? issues.map((i) => i.message).join(' ') : frontmatter && this.#deps.models.cannotRun(frontmatter.model);
      return why ? [`${name}: ${why}`] : [];
    });
    throw new HttpError(409, 'no_main_agent', 'No agent can run as main now, so the Planner has nothing to make a plan with.', reasons);
  }

  /**
   * A message after the first carries the agents and models only when they are not the ones that this Planner has
   * (decision 40). Every turn goes again to a Planner without an SDK session, and an SDK session always began with
   * the first one. That a later message arrived shows only in its answer, so a list without one goes again.
   */
  #withCatalogIfNew(task: TaskRow, catalog: PlannerCatalog, message: string): string {
    const text = catalogText(catalog);
    const turns = this.#turns(task.id);
    for (const [i, turn] of [...turns.entries()].reverse()) {
      if (turn.role !== 'user' || !hasCatalog(turn.content)) continue;
      if (!hasThisCatalog(turn.content, text)) break;
      if (task.plannerSdkSessionId === null || i === 0 || turns[i + 1]?.role === 'assistant') return message;
    }
    return withNewCatalog(text, message);
  }

  /**
   * The models that the user picked in the card and that the plan that waits still has, each with why it does not pass
   * the check of a plan any more (decisions 44 to 46).
   */
  #picks(task: TaskRow): PickedModel[] {
    const { db, models, tasks: reader } = this.#deps;
    const versions = db.select({ json: plans.json, editedJson: plans.editedJson }).from(plans).where(eq(plans.taskId, task.id)).orderBy(asc(plans.version)).all();
    const check = reader.planValidation(task.budgetCapUsd);
    return modelPicks(versions, (model) => models.resolve(model)).map(({ key, model }) => ({
      path: key === 'main' ? 'main.model' : `workers.${key}.model`,
      model,
      problem: planModelProblem(model, check),
    }));
  }

  // --- the runner -----------------------------------------------------------

  /** Before each draft the task's caps (DESIGN.md "Planner": Cap); then the message goes. A failure ends the draft. */
  async #begin(taskId: string, text: string): Promise<void> {
    const exceeded = this.#deps.budget.checkTask(taskId);
    if (exceeded.length > 0) return this.#fail(taskId, 'budget', describeExceeded(exceeded), { reason: budgetReason(exceeded) });
    try {
      await this.#send(taskId, text);
    } catch (error) {
      const code = error instanceof HttpError ? error.code : null;
      if (code === 'fable_used_up') this.#limited(taskId, { window: 'fable_share', resetsAt: this.#deps.planLimits.fableUsedUpUntil(), extraUsage: false });
      else this.#fail(taskId, code === 'fable_off' ? 'fable_off' : 'start_failed', messageOf(error));
    }
  }

  /** Sends a message, opening the process first when it is closed or was opened under another auth mode. */
  async #send(taskId: string, text: string): Promise<void> {
    const { runner, settings } = this.#deps;
    const { plannerModel, plannerSdkSessionId } = this.#task(taskId);
    // Also for the message that sends a plan back: the switch may have been turned since the draft began.
    this.#requireModel(plannerModel);
    const message = plannerSdkSessionId === null ? this.#withConversation(taskId, text) : text;
    let live = this.#live.get(taskId);
    const wanted = sessionAuth(plannerModel ?? '', settings.get('claude.auth_mode'));
    // A draft is never running here, so a process of the other mode is replaced now; also one that reported extra usage or a used-up share.
    if (!live || live.auth !== wanted || mustStop(live.limit)) live = await this.#open(taskId);
    const sendTo = async (to: Live) => {
      to.awaiting++;
      try {
        await runner.request('session.send', { id: plannerId(taskId), message });
      } catch (error) {
        to.awaiting--;
        throw error;
      }
    };
    try {
      await sendTo(live);
    } catch (error) {
      if (!isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE)) throw error;
      // It closed a moment ago (idle timeout).
      this.#live.delete(taskId);
      await sendTo(await this.#open(taskId));
    }
  }

  /**
   * A message for a Planner without an SDK session, which knows nothing of what came before: the first draft
   * never started, or the transcript is gone. The whole conversation from planner_turns goes in front of it.
   */
  #withConversation(taskId: string, text: string): string {
    const turns = this.#turns(taskId);
    const pending = turns.findLastIndex((t) => t.role === 'user');
    return buildReplayMessage(turns.slice(0, Math.max(pending, 0)), text);
  }

  /** Opens the process with a fresh token, its hash stored before session.start (DESIGN.md "อายุของ token"). */
  async #open(taskId: string): Promise<Live> {
    const { db, runner } = this.#deps;
    const { config, tokenHash } = this.#prepare(this.#task(taskId));
    if (this.#live.has(taskId)) await this.#close(taskId);
    db.update(tasks).set({ plannerTokenHash: tokenHash }).where(eq(tasks.id, taskId)).run();
    try {
      await runner.request('session.start', { config });
    } catch (error) {
      this.#clearToken(taskId);
      // It may still open later, with nobody waiting for it.
      if (isRpcError(error, RPC_ERROR.TIMEOUT)) runner.request('session.close', { id: config.sessionId }).catch(() => {});
      throw error;
    }
    const live = newLive(config.auth, config.resume !== undefined);
    this.#live.set(taskId, live);
    return live;
  }

  /** The Planner's config (DESIGN.md "Planner": Config), with auth, env and token from current values. */
  #prepare(task: TaskRow): { config: SessionConfig; tokenHash: string | null } {
    const { config, db, settings, prompt } = this.#deps;
    const { workspacesDir } = this.#requireRunner();
    const model = task.plannerModel;
    if (!model) throw new Error(`task ${task.id} has no Planner model`);
    this.#requireAuth(model);
    const workspace = db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, task.workspaceId)).get();
    if (!workspace) throw new Error(`task ${task.id} has no workspace`);
    const authMode = settings.get('claude.auth_mode');
    const effort = this.#deps.models.effort(model, task.plannerEffort);
    const token = sessionAuth(model, authMode) === 'gateway' ? `hst_${randomBytes(32).toString('base64url')}` : null;
    const snapshot: SessionConfigSnapshot = {
      sessionId: plannerId(task.id),
      auth: sessionAuth(model, authMode),
      model,
      ...(effort && { effort }),
      tools: [],
      allowedTools: [],
      disallowedTools: [...ALWAYS_DENIED],
      permissionMode: 'dontAsk',
      maxTurns: 3,
      cwd: `${workspacesDir.replace(/\/+$/, '')}/${workspace.name}`,
      systemPrompt: prompt,
      mcp: [],
      idleTimeoutMs: settings.get('sessions.idle_close_minutes') * 60_000,
      outputFormat: { type: 'json_schema', schema: planJsonSchema(settings.get('workers.max_per_plan')) },
    };
    const built = buildSessionConfig(snapshot, {
      authMode,
      ...(token && { gateway: { url: config.gatewayUrl, token } }),
      rules: [],
      mcpServers: {},
      autoCompactWindow: settings.get('sessions.auto_compact_window'),
      ...(task.plannerSdkSessionId && { resume: task.plannerSdkSessionId }),
    });
    return { config: built, tokenHash: token && sha256Hex(token) };
  }

  async #close(taskId: string): Promise<void> {
    try {
      await this.#deps.runner.request('session.close', { id: plannerId(taskId) });
    } catch (error) {
      if (!isRpcError(error, RPC_ERROR.SESSION_NOT_LIVE)) throw error;
    }
    this.#live.delete(taskId);
  }

  #closeInBackground(taskId: string): void {
    this.#inOrder(taskId, () => this.#close(taskId)).catch((error: unknown) => this.#deps.log.warn({ err: error, taskId }, 'could not close the Planner'));
  }

  // --- state ----------------------------------------------------------------

  /** A draft begins: `drafting`, no error, and the browser is told. `write` stores its message. */
  #newDraft(taskId: string, write: () => void): void {
    const { db, hub } = this.#deps;
    db.transaction(() => {
      write();
      db.update(tasks).set({ plannerStatus: 'drafting', plannerErrorJson: null, plannerFinishedAt: null }).where(eq(tasks.id, taskId)).run();
      this.#starting.add(taskId);
    });
    hub.broadcast({ type: 'task.updated', taskId });
  }

  /** The draft ended without a plan or error. */
  #setStatus(taskId: string, status: Exclude<PlannerStatus, 'drafting'>): void {
    const { changes } = this.#deps.db.update(tasks).set({ plannerStatus: status, plannerFinishedAt: Date.now() }).where(eq(tasks.id, taskId)).run();
    if (changes > 0) this.#deps.hub.broadcast({ type: 'task.updated', taskId });
  }

  #fail(taskId: string, code: PlannerErrorCode, message: string, { resetsAt = null, reason = null }: Partial<Pick<PlannerError, 'resetsAt' | 'reason'>> = {}): void {
    this.#deps.log.warn({ taskId, code, reason, error: message }, 'Planner draft failed');
    this.#deps.db
      .update(tasks)
      .set({ plannerStatus: 'failed', plannerErrorJson: { code, message, resetsAt, reason }, plannerFinishedAt: Date.now() })
      .where(eq(tasks.id, taskId))
      .run();
    this.#deps.hub.broadcast({ type: 'task.updated', taskId });
  }

  #addTurn(taskId: string, role: PlannerTurn['role'], content: string, planId: string | null = null, createdAt = Date.now()): void {
    this.#deps.db.insert(plannerTurns).values({ id: newId(), taskId, role, content, planId, createdAt }).run();
  }

  /** In the order they were sent and received. */
  #turns(taskId: string): TurnRow[] {
    return this.#deps.db.select().from(plannerTurns).where(eq(plannerTurns.taskId, taskId)).orderBy(asc(plannerTurns.createdAt), asc(plannerTurns.id)).all();
  }

  #clearToken(taskId: string): void {
    this.#deps.db
      .update(tasks)
      .set({ plannerTokenHash: null })
      .where(and(eq(tasks.id, taskId), isNotNull(tasks.plannerTokenHash)))
      .run();
  }

  /** The plan that waits for the user, while the Planner is not drafting; for revise and Confirm. */
  #requireCurrent(plan: { id: string; taskId: string }): TaskRow {
    const task = this.#task(plan.taskId);
    const current = this.#deps.db.select({ status: plans.status }).from(plans).where(eq(plans.id, plan.id)).get();
    if (task.status !== 'planning' || current?.status !== 'proposed') throw new HttpError(409, 'plan_superseded', 'This is not the plan that waits for you.');
    if (task.plannerStatus === 'drafting') throw new HttpError(409, 'planner_busy', 'The Planner is drafting. Stop the draft first.');
    return task;
  }

  #plan(planId: string): PlanRow {
    const plan = this.#deps.db.select().from(plans).where(eq(plans.id, planId)).get();
    if (!plan) throw new HttpError(404, 'plan_not_found', 'No such plan.');
    return plan;
  }

  #proposed(taskId: string): { id: string } | undefined {
    return this.#deps.db
      .select({ id: plans.id })
      .from(plans)
      .where(and(eq(plans.taskId, taskId), eq(plans.status, 'proposed')))
      .get();
  }

  #task(taskId: string): TaskRow {
    const task = this.#deps.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new HttpError(404, 'task_not_found', 'No such task.');
    if (task.plannerStatus === null) throw new HttpError(409, 'planner_skipped', 'This task was started without the Planner.');
    return task;
  }

  // --- helpers --------------------------------------------------------------

  /** One operation at a time per task, in the order they were asked for. */
  #inOrder<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    const result = (this.#queues.get(taskId) ?? Promise.resolve()).then(run);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.#queues.set(taskId, settled);
    void settled.then(() => {
      if (this.#queues.get(taskId) === settled) this.#queues.delete(taskId);
    });
    return result;
  }

  /** Work that follows a result, in line with the task's other operations. */
  #later(taskId: string, run: () => Promise<void>): void {
    this.#inOrder(taskId, run).catch((error: unknown) => {
      this.#deps.log.error({ err: error, taskId }, 'Planner: handling a result failed');
      this.#fail(taskId, 'execution_error', messageOf(error));
    });
  }

  #requireRunner(): RunnerHello {
    const { hello } = this.#deps.runner;
    if (!hello) throw new HttpError(503, 'runner_offline', 'The runner is not connected.');
    return hello;
  }

  /** Whether a draft may start on the model: its login, and the two rules of Fable. */
  #requireModel(model: string | null): void {
    const problem = model === null ? null : modelRefusal(this.#deps, model);
    if (problem) throw problem;
    this.#requireAuth(model);
  }

  #requireAuth(model: string | null): void {
    if (!model || providerOf(model) !== 'anthropic') return;
    if (this.#deps.settings.get('claude.auth_mode') !== 'api_key' || this.#deps.config.anthropicApiKey) return;
    throw new HttpError(400, 'api_key_missing', 'API key mode needs ANTHROPIC_API_KEY in .env.');
  }
}


/** The plan's sessions with auto-accept on, in the plan's order. Refuses a session on Ollama and one the plan does not have. */
function autoAcceptKeys(plan: Plan, wanted: readonly string[]): string[] {
  const models = new Map([['main', plan.main.model], ...plan.workers.map((w) => [w.key, w.model] as const)]);
  for (const key of wanted) {
    const model = models.get(key);
    if (model === undefined) throw new HttpError(400, 'invalid_request', `The plan has no session "${key}".`);
    if (providerOf(model) === 'ollama') {
      throw new HttpError(409, 'auto_accept_unavailable', `${key} runs on Ollama, which always asks: only Claude models have the check that auto-accept needs.`);
    }
  }
  return [...models.keys()].filter((key) => wanted.includes(key));
}

/** The cap a draft stopped at; the task's when both are reached, since only a new task gets past it. */
function budgetReason(exceeded: readonly ExceededCap[]): BudgetReason | null {
  if (exceeded.some((e) => e.scope === 'task')) return 'task_cap';
  if (exceeded.some((e) => e.scope === 'day')) return 'daily_cap';
  return null;
}
const isRpcError = (error: unknown, code: number) => error instanceof RpcError && error.code === code;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A resume whose transcript is gone (DESIGN.md "ความต่างของ SDK" row 22). */
function missingConversation(result: SdkMessage): boolean {
  if (result.subtype !== 'error_during_execution') return false;
  const errors = Array.isArray(result.errors) ? result.errors : [];
  return errors.some((e) => typeof e === 'string' && e.includes(MISSING_CONVERSATION)) || (isRecord(result) && String(result.result ?? '').includes(MISSING_CONVERSATION));
}
