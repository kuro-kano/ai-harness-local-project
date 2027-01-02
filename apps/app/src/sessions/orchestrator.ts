import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { HARNESS_EVENT, HARNESS_TOOLS, REPORT_SUMMARY_MAX_WORDS, SessionError, canRunAs, commandRefusal, countWords, refusedCommand } from '@harness/shared';
import type {
  AgentDefinition,
  ApprovalDecision,
  Effort,
  HarnessCallParams,
  HarnessCallResult,
  HarnessMessageEvent,
  HarnessProgressEvent,
  PendingApproval,
  PermissionResult,
  Plan,
  PlanDeltaRequest,
  PlanDeltaWarning,
  PlanWorker,
  Report,
  SessionStatus,
} from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { Db } from '../db/client.ts';
import { harnessCalls, plans, sessions, tasks } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import { ridesAlong } from '../services/mailbox.ts';
import type { MailboxService, MailRow, WorkerReport } from '../services/mailbox.ts';
import type { ModelCatalog } from '../services/model-catalog.ts';
import type { SessionEventsService, StoredEvent } from '../services/session-events.ts';
import type { SessionStatusService } from '../services/session-status.ts';
import type { SettingsService } from '../services/settings.ts';
import type { UsageService } from '../services/usage.ts';
import { REPORT_REMINDER, blockedReport, deltaResultText, heldNotice, mailMessage, missingText, partialReport, withdrawnText } from './protocol.ts';
import type { Missing } from './protocol.ts';
import type { Hold } from './queue.ts';

type Row = typeof sessions.$inferSelect;
export type DeltaCard = Extract<PendingApproval, { kind: 'plan_delta' }>;
export type DeltaDecision = Extract<ApprovalDecision, { kind: 'plan_delta' }>;
type Tool = keyof typeof HARNESS_TOOLS.main | keyof typeof HARNESS_TOOLS.worker;
type MainArgs<T extends keyof typeof HARNESS_TOOLS.main> = (typeof HARNESS_TOOLS.main)[T]['input']['_output'];

export type NewWorker = {
  main: Row;
  key: string;
  agent: AgentDefinition;
  overrides: { model: string; effort: Effort | null };
  budgetUsd: number;
  autoAccept: boolean;
  brief: string;
  /** In the transaction that stores the session. May still refuse: then nothing is stored. */
  before: () => void;
  /** At the end of it, with why the worker has to wait, if it does. */
  after: (worker: Row, hold: Hold | null) => void;
};

export type OrchestratorDeps = {
  db: Db;
  agents: Pick<AgentsService, 'forSession' | 'ready'>;
  approvals: Pick<ApprovalsService, 'create' | 'expire' | 'pendingForSession' | 'pendingForTask' | 'resolve' | 'updateRequest'>;
  events: Pick<SessionEventsService, 'announce' | 'last' | 'lastText' | 'store' | 'unsent'>;
  mailbox: MailboxService;
  models: Pick<ModelCatalog, 'effort' | 'problem' | 'requirePick'>;
  settings: Pick<SettingsService, 'get'>;
  status: Pick<SessionStatusService, 'set' | 'refreshTask'>;
  usage: Pick<UsageService, 'taskTotal'>;
  /** A Plan delta card has opened or closed: the task waits for the user, or may be at rest now. */
  cardsChanged(taskId: string): void;
  /** Returns once the session is stored. It begins to work in the background, now or when it is its turn. */
  startWorker(worker: NewWorker): Promise<void>;
  /** Why a `queued` session waits. Null when it begins now. */
  holdOf(sessionId: string): Hold | null;
  /** Whether its last turn is still running, or may be. */
  inTurn(sessionId: string): boolean;
  /** Claude Code has not said how its last turn ended, so the user has to stop it first. */
  isUnclear(session: Row): boolean;
  /** Sends what waits in the mailbox of a session, in the background, unless `holdsMail` says that it waits. */
  deliver(sessionId: string): void;
};

/** Statuses in which a session may call its tools: it is in a turn, as far as app knows. */
const CALLING: readonly SessionStatus[] = ['running', 'waiting', 'idle'];

/** Stores an answer with what the call does. The answer may depend on that. */
type Act = (answer: HarnessCallResult | (() => HarnessCallResult), effect?: () => void) => HarnessCallResult;
/** Stores an answer, inside a transaction of the caller's. */
type Store = (answer: HarnessCallResult) => void;

/** What a call of spawn_worker comes to (`#decide`). */
type Decision =
  /** Main is told something, and nothing starts: a refusal. `effect` goes with the answer. */
  | { kind: 'answer'; answer: HarnessCallResult; effect?: () => void }
  /** Only the user can start it: the card to open, or null when one waits already. */
  | { kind: 'card'; request: Omit<PlanDeltaRequest, 'toolUseId'> | null }
  /** A worker that a report `blocked` holds, started anyway. */
  | { kind: 'restart'; worker: Row }
  /** A worker of the plan that starts by itself. */
  | { kind: 'start'; planned: PlanWorker; approved: { autoAccept: readonly string[]; budgetCapUsd: number } };

const ok = (content: string): HarnessCallResult => ({ content });
const refused = (content: string): HarnessCallResult => ({ content, isError: true });

/**
 * Main and its workers (DESIGN.md "Worker, คิว และ write lock"): what the harness tools do, and what
 * happens when a worker ends without a report. The SessionManager runs the sessions; what waits for one
 * is in the mailbox.
 */
export class Orchestrator {
  readonly #deps: OrchestratorDeps;
  /** Calls that have no answer yet. */
  readonly #running = new Map<string, Promise<HarnessCallResult>>();

  constructor(deps: OrchestratorDeps) {
    this.#deps = deps;
  }

  // --- the tools --------------------------------------------------------------

  /** Answers a call, and the same answer again when the runner sends the call again after a reconnect. */
  call(params: HarnessCallParams): Promise<HarnessCallResult> {
    const key = `${params.id}\n${params.toolUseId}`;
    const running = this.#running.get(key);
    if (running) return running;
    const answer = this.#answer(params).finally(() => this.#running.delete(key));
    this.#running.set(key, answer);
    return answer;
  }

  async #answer(params: HarnessCallParams): Promise<HarnessCallResult> {
    const { db, mailbox } = this.#deps;
    const { id: sessionId, toolUseId, tool } = params;
    const earlier = db.select().from(harnessCalls).where(and(eq(harnessCalls.sessionId, sessionId), eq(harnessCalls.toolUseId, toolUseId))).get();
    if (earlier) return earlier.answerJson;

    const session = this.#row(sessionId);
    const role = session?.configJson?.harness;
    if (!session || !role || !CALLING.includes(session.status)) return refused('The session was stopped.');
    const definition = (HARNESS_TOOLS[role] as Partial<Record<Tool, { input: (typeof HARNESS_TOOLS.main)['list_workers']['input'] }>>)[tool];
    if (!definition) return refused(`A ${role} session has no tool ${tool}.`);
    // The runner has checked it too, so this only fails when the two are not of the same version.
    const parsed = definition.input.safeParse(params.args);
    if (!parsed.success) return refused(`The input of ${tool} is not valid: ${parsed.error.issues[0]?.message ?? ''}`);
    const args: unknown = parsed.data;

    const store: Store = (answer) => void db.insert(harnessCalls).values({ sessionId, toolUseId, answerJson: answer }).run();
    /** Stores what the call does together with its answer, so that it never happens twice. */
    const act: Act = (answer, effect = () => {}) =>
      db.transaction(() => {
        effect();
        const given = typeof answer === 'function' ? answer() : answer;
        store(given);
        return given;
      });

    switch (tool) {
      case 'spawn_worker':
        return this.#spawn(session, args as MainArgs<'spawn_worker'>, { act, store, toolUseId });
      case 'list_workers':
        return ok(this.#list(session));
      case 'message_worker': {
        const { key, text } = args as MainArgs<'message_worker'>;
        // It stands first in what the worker gets, so Claude Code would run it there.
        const command = refusedCommand(text);
        if (command) return refused(commandRefusal('The message', command));
        const worker = this.#worker(session.taskId, key);
        if (!worker) {
          const planned = this.#plan(session.taskId)?.plan.workers.some((w) => w.key === key);
          if (this.cardFor(session.taskId, key)) return act(refused(`${key} has not started: it waits for the user's approval.`));
          return act(refused(planned ? `${key} has not started yet: call spawn_worker.` : `There is no worker ${key}.\n${this.#list(session)}`));
        }
        const type = mailbox.last({ worker: worker.id, main: sessionId })?.type === 'question' ? 'answer' : 'instruction';
        const held = this.holdsMail(worker);
        const waits = worker.status === 'queued' ? `${key} is in the queue. It gets your message when it starts.` : 'delivered';
        const answer = act(ok(held ? `${key} ${HELD[held]} It gets your message when it goes on.` : waits), () =>
          mailbox.add({ taskId: session.taskId, from: sessionId, to: worker.id, type, body: { text } }),
        );
        this.#deps.deliver(worker.id);
        return answer;
      }
      case 'report_progress': {
        // A line in main's transcript, once, also when the call comes again. It never goes to main: it wakes
        // nobody, begins no round and takes no result back (DESIGN.md "Report และคำถามของ worker").
        const { text } = args as { text: string };
        const lines: StoredEvent[] = [];
        const answer = act(ok('ok'), () => {
          if (session.parentId && session.key) lines.push(this.#deps.events.store(session.parentId, HARNESS_EVENT.progress, { key: session.key, text } satisfies HarnessProgressEvent));
        });
        for (const line of lines) this.#deps.events.announce(line);
        return answer;
      }
      case 'ask_parent': {
        const { question } = args as { question: string };
        return this.#toMain(session, { type: 'question', body: { text: question } }, (effect) => act(ok('sent, end your turn'), effect));
      }
      case 'submit_report': {
        const report = args as Report;
        const words = countWords(report.summary);
        if (words > REPORT_SUMMARY_MAX_WORDS) return refused(`The summary has ${words} words. Call submit_report again with at most ${REPORT_SUMMARY_MAX_WORDS}.`);
        // The same once more would only cost main a turn. Another one may answer what main said meanwhile.
        const last = session.parentId ? mailbox.last({ worker: sessionId, main: session.parentId }) : null;
        if (last?.type === 'report' && isDeepStrictEqual(last.body, { ...report, by: 'worker' })) return act(ok('You have handed in this report already. Stop now.'));
        return this.#toMain(session, { type: 'report', body: { ...report, by: 'worker' } }, (effect) => act(ok('delivered, stop now'), effect));
      }
    }
  }

  #toMain(worker: Row, mail: { type: 'question'; body: { text: string } } | { type: 'report'; body: WorkerReport }, store: (effect: () => void) => HarnessCallResult): HarnessCallResult {
    const main = worker.parentId;
    if (!main) throw new Error(`worker ${worker.id} has no main session`);
    const answer = store(() => this.#deps.mailbox.add({ taskId: worker.taskId, from: worker.id, to: main, ...mail }));
    if (mail.type === 'report') this.#refreshCards(worker.taskId);
    this.#deps.deliver(main);
    return answer;
  }

  /**
   * Starts a worker of the approved plan, or puts it in the queue. Once more for one that a report
   * `blocked` holds starts it without that report, but only when main has been told that it is held:
   * a call that crosses with the report gets the explanation instead. A worker outside the plan gets a
   * Plan delta card, and the call answers pending_approval at once (DESIGN.md "Plan delta card").
   */
  async #spawn(main: Row, args: MainArgs<'spawn_worker'>, { act, store, toolUseId }: { act: Act; store: Store; toolUseId: string }): Promise<HarnessCallResult> {
    const { mailbox } = this.#deps;
    const { key, brief } = args;
    const decision = this.#decide(main, args);
    switch (decision.kind) {
      case 'answer':
        return act(decision.answer, decision.effect);
      case 'card':
        return this.#pending(main, key, decision.request, toolUseId, store);
      case 'restart': {
        const { worker } = decision;
        const briefs = mailbox.briefs(worker.id);
        const text = brief ?? briefs.at(-1)!.body.text;
        // The newer brief stands for main's word that the report is not needed (`#missing`), and takes the place of the older one.
        return act(() => this.#startAnswer(worker, this.#deps.holdOf(worker.id)), () => {
          mailbox.delivered(briefs);
          mailbox.add({ taskId: main.taskId, from: main.id, to: worker.id, type: 'brief', body: { text } });
        });
      }
      case 'start':
        break;
    }

    const { planned, approved } = decision;
    let answer: HarnessCallResult | undefined;
    try {
      await this.#deps.startWorker({
        main,
        key,
        agent: this.#deps.agents.forSession(planned.agent, 'worker', { model: planned.model }),
        overrides: { model: planned.model, effort: planned.effort },
        budgetUsd: Math.min(planned.budget_usd, approved.budgetCapUsd),
        autoAccept: approved.autoAccept.includes(key),
        brief: brief ?? planned.brief,
        before: () => {
          // Main may call its tools at the same time, and the check above was some time ago.
          const worker = this.#worker(main.taskId, key);
          if (worker) throw new HttpError(409, 'worker_started', this.#startedText(worker));
        },
        after: (worker, hold) => store((answer = this.#startAnswer(worker, hold))),
      });
    } catch (error) {
      // Nothing was stored: the agent is gone, the runner is away and the like.
      if (error instanceof HttpError) return act(refused(error.code === 'worker_started' ? error.message : `${key} cannot start. ${error.message}`));
      throw error;
    }
    return answer!;
  }

  /**
   * What a call of spawn_worker comes to, worked out before anything is written, so that plan mode can
   * answer Claude Code's question about the call with it (`beforeRun`). What can never start, even if the
   * user approved it, is refused with the reason and no card (decision 1).
   */
  #decide(main: Row, { key, brief, agent }: MainArgs<'spawn_worker'>): Decision {
    const { mailbox } = this.#deps;
    const refuse = (content: string): Decision => ({ kind: 'answer', answer: refused(content) });
    if (key === 'main') return refuse('main is you. Choose another key.');
    const command = brief !== undefined && refusedCommand(brief);
    if (command) return refuse(commandRefusal('The brief', command));
    const approved = this.#plan(main.taskId);
    const planned = approved?.plan.workers.find((w) => w.key === key);
    // Else main could put another agent behind the auto-accept that the user gave to this one.
    if (planned && agent !== undefined) return refuse(`${key} is in the approved plan, where its agent is ${planned.agent}. Call spawn_worker without agent.`);
    const worker = this.#worker(main.taskId, key);
    const blocked = worker && this.#heldBy(worker);
    // Not while a message that may say so is still on its way.
    if (blocked && mailbox.heldSince(main.id, key, blocked)?.told && this.#deps.events.unsent(main.id).length === 0) return { kind: 'restart', worker };
    // So no card ever opens for a key that has a worker.
    if (worker) return { kind: 'answer', answer: refused(this.#startedText(worker)), effect: () => this.#toldHeld(worker) };
    // A second call changes nothing (decision 2).
    if (this.cardFor(main.taskId, key)) return { kind: 'card', request: null };
    if (!approved || !planned) return this.#outside(main, { key, brief, agent });
    if (planned.run === 'manual') return this.#manual(main, planned, approved, brief);
    return { kind: 'start', planned, approved };
  }

  /**
   * A worker that the plan marks "รอฉันกด" (decision 4): the same card as a start button, with the brief that
   * main may have refined, the switch as the user set it on the Plan card, and the workers that it still
   * waits for. What can never start is refused at once, as for a worker outside the plan.
   */
  #manual(main: Row, planned: PlanWorker, approved: { autoAccept: readonly string[]; budgetCapUsd: number }, brief: string | undefined): Decision {
    const { key, agent, model } = planned;
    try {
      this.#deps.agents.forSession(agent, 'worker', { model });
      const problem = this.#deps.models.problem(model, { unlisted: true });
      if (problem) throw new HttpError(400, 'model_unavailable', problem);
    } catch (error) {
      if (error instanceof HttpError) return { kind: 'answer', answer: refused(`${key} cannot start. ${error.message}`) };
      throw error;
    }
    const budgetUsd = Math.min(planned.budget_usd, approved.budgetCapUsd);
    return {
      kind: 'card',
      request: {
        key,
        agent,
        model,
        effort: planned.effort,
        budgetUsd,
        brief: brief ?? planned.brief,
        planned: true,
        autoAccept: approved.autoAccept.includes(key),
        waitsFor: this.#missingOf(main.taskId, key, []).map((on) => on.key),
        warnings: this.#warnings(main.taskId, { key, budgetUsd, planned: true }),
      },
    };
  }

  /** A worker outside the plan: what it would start, for the card, or why it cannot start at all. */
  #outside(main: Row, { key, brief, agent }: MainArgs<'spawn_worker'>): Decision {
    const refuse = (content: string): Decision => ({ kind: 'answer', answer: refused(content) });
    const agents = () => this.#workerAgents().map((a) => `- ${a.name}: ${a.description}`).join('\n') || '(none)';
    if (agent === undefined) return refuse(`${key} is not in the approved plan. Call spawn_worker again with a brief and one of these agents:\n${agents()}`);
    let definition: AgentDefinition;
    try {
      definition = this.#deps.agents.forSession(agent, 'worker');
    } catch (error) {
      // No such agent, one that cannot be a worker, or one with errors in its AGENT.md.
      if (error instanceof HttpError) return refuse(`${error.message} Call spawn_worker again with one of these agents:\n${agents()}`);
      throw error;
    }
    if (brief === undefined) return refuse(`${key} is not in the approved plan, so it needs a brief: a worker starts with an empty context. Call spawn_worker again with key, brief and agent.`);
    const { model } = definition;
    const budgetUsd = definition.budget_usd;
    return {
      kind: 'card',
      request: {
        key,
        agent,
        model,
        effort: definition.effort ?? null,
        budgetUsd,
        brief,
        planned: false,
        // Only the user turns it on, on the card (decision 3).
        autoAccept: false,
        waitsFor: [],
        warnings: this.#warnings(main.taskId, { key, budgetUsd, planned: false }),
      },
    };
  }

  /**
   * What the user is asked to decide anyway (decision 1). The cards that still wait count too, so that the
   * second of two cards warns when both together go over. Starting a planned worker adds none to the plan.
   */
  #warnings(taskId: string, { key, budgetUsd, planned }: { key: string; budgetUsd: number; planned: boolean }): PlanDeltaWarning[] {
    const { db, settings, usage } = this.#deps;
    const others = this.#cards(taskId).filter((card) => card.request.key !== key);
    const warnings: PlanDeltaWarning[] = [];
    if (!planned) {
      const known = new Set([...(this.#plan(taskId)?.plan.workers.map((w) => w.key) ?? []), ...this.#workers(taskId).map((w) => w.key!)]);
      const waiting = new Set(others.map((card) => card.request.key).filter((other) => !known.has(other)));
      const count = new Set([...known, ...waiting, key]).size;
      const max = settings.get('workers.max_per_plan');
      if (count > max) warnings.push({ kind: 'max_workers', max, count, waiting: waiting.size });
    }
    const capUsd = db.select({ cap: tasks.budgetCapUsd }).from(tasks).where(eq(tasks.id, taskId)).get()?.cap ?? 0;
    const usedUsd = usage.taskTotal(taskId);
    const waitingUsd = others.reduce((sum, card) => sum + card.request.budgetUsd, 0);
    // In millionths of a dollar, so that 0.1 + 0.2 is not more than 0.3.
    const micro = (usd: number) => Math.round(usd * 1e6);
    if (micro(usedUsd) + micro(waitingUsd) + micro(budgetUsd) > micro(capUsd)) warnings.push({ kind: 'task_budget', capUsd, usedUsd, waitingUsd, budgetUsd });
    return warnings;
  }

  /**
   * The answer of a call that ends at a card: the one it opens, or the one that waits already. It is stored
   * with the card, so that the same call never opens a second one.
   */
  #pending(main: Row, key: string, request: Omit<PlanDeltaRequest, 'toolUseId'> | null, toolUseId: string, store: Store): HarnessCallResult {
    const answer = ok(`pending_approval: ${key} starts only if the user approves it. The decision arrives later as a message.`);
    if (request) this.openCard(main, { ...request, toolUseId }, () => store(answer));
    else store(answer);
    return answer;
  }

  /**
   * Plan mode (decision 5): Claude Code asks about each call of spawn_worker before it runs. A call that
   * would open a card, or whose card waits already, is allowed here, and its answer pending_approval is
   * stored now with the card: the call then ends at the card whatever comes in between, a change of the
   * plan, the user's answer, a restart of app. A call that is refused anyway is denied with the reason,
   * which main reads as it would the answer. Null: it would start a worker, and the user is asked as for
   * any call.
   */
  beforeRun(main: Row, toolUseId: string, input: unknown): PermissionResult | null {
    const { db } = this.#deps;
    const verdict = ({ content, isError }: HarnessCallResult): PermissionResult => (isError ? { behavior: 'deny', message: content } : { behavior: 'allow' });
    // Asked again after a reconnect.
    const earlier = db.select().from(harnessCalls).where(and(eq(harnessCalls.sessionId, main.id), eq(harnessCalls.toolUseId, toolUseId))).get();
    if (earlier) return verdict(earlier.answerJson);
    const parsed = HARNESS_TOOLS.main.spawn_worker.input.safeParse(input);
    if (!parsed.success) return { behavior: 'deny', message: `The input of spawn_worker is not valid: ${parsed.error.issues[0]?.message ?? ''}` };
    const store: Store = (answer) => void db.insert(harnessCalls).values({ sessionId: main.id, toolUseId, answerJson: answer }).run();
    const decision = this.#decide(main, parsed.data);
    if (decision.kind === 'card') return verdict(this.#pending(main, parsed.data.key, decision.request, toolUseId, store));
    if (decision.kind !== 'answer') return null;
    db.transaction(() => {
      decision.effect?.();
      store(decision.answer);
    });
    return verdict(decision.answer);
  }

  #startedText(worker: Row): string {
    return `${worker.key} ${worker.status === 'queued' ? 'is in the queue' : 'has started'} already. ${this.#describe(worker)} Use message_worker to give it more work.`;
  }

  /** Inside the transaction that stores it. */
  #startAnswer(worker: Row, hold: Hold | null): HarnessCallResult {
    if (hold === 'depends_on') this.#toldHeld(worker);
    return ok(hold === null ? 'started' : `queued: ${this.#whyQueued(worker, hold)}`);
  }

  // --- the Plan delta card --------------------------------------------------------

  /** The card that waits for the user about this worker, if there is one. */
  cardFor(taskId: string, key: string): DeltaCard | undefined {
    return this.#cards(taskId).find((card) => card.request.key === key);
  }

  #cards(taskId: string): DeltaCard[] {
    return this.#deps.approvals.pendingForTask(taskId).filter((card): card is DeltaCard => card.kind === 'plan_delta');
  }

  /**
   * A worker that only the user can start (DESIGN.md "Plan delta card"). It belongs to main, and no turn
   * waits behind it. `inside` runs in the same transaction: the answer of the call that asked.
   */
  openCard(main: Row, request: PlanDeltaRequest, inside: () => void = () => {}): void {
    this.#deps.db.transaction(() => {
      this.#deps.approvals.create(main.id, 'plan_delta', request);
      inside();
    });
    this.#deps.cardsChanged(main.taskId);
  }

  /**
   * The user's answer. An approval starts what the card showed, with the model, the effort and the switch as
   * the user left them, and only the first answer counts: the card is closed in the transaction that stores the
   * worker, so a worker that waits in the queue keeps the pick over a restart. Main hears of it in app's own
   * voice (decision 8), which also wakes a main that was closed for being idle.
   */
  async decideCard(card: DeltaCard, decision: DeltaDecision): Promise<void> {
    const { approvals, db, mailbox } = this.#deps;
    const main = this.#row(card.sessionId);
    if (!main) throw new HttpError(404, 'approval_not_found', 'No such card.');
    const { key, agent, planned } = card.request;
    const tell = (body: Extract<MailRow, { type: 'approval_result' }>['body']) => mailbox.add({ taskId: main.taskId, from: null, to: main.id, type: 'approval_result', body });
    if (decision.decision === 'refuse') {
      const reason = decision.message ?? null;
      db.transaction(() => {
        approvals.resolve(card.id, decision);
        // Like a report `blocked`, it holds the workers that wait for it (`#missingOf`): the queue tells main, and
        // `mailFor` puts that into the message of the refusal.
        tell({ key, agent, planned, outcome: 'refused', ...(reason !== null && { reason }), text: deltaResultText(card.request, { approved: false, reason }) });
      });
    } else {
      const { request } = card;
      const { model, effort } = decision;
      const definition = this.#deps.agents.forSession(agent, 'worker', { model });
      this.#deps.models.requirePick(model, { own: definition.model });
      // The list may have changed since the card showed it, and then another effort than that would start.
      if (this.#deps.models.effort(model, effort ?? 'medium') !== effort) throw new HttpError(409, 'model_changed', 'The list of models has changed. Look at the model and the effort on the card again.');
      await this.#deps.startWorker({
        main,
        key,
        agent: definition,
        overrides: { model, effort },
        budgetUsd: request.budgetUsd,
        autoAccept: decision.autoAccept,
        brief: request.brief,
        before: () => {
          // Throws when another answer was first: then nothing is stored.
          approvals.resolve(card.id, decision);
          if (this.#worker(main.taskId, key)) throw new HttpError(409, 'worker_started', `${key} has started already.`);
        },
        after: (worker, hold) => tell({ key, agent, planned, outcome: 'approved', text: deltaResultText(request, { approved: true, started: this.#startAnswer(worker, hold).content }) }),
      });
    }
    this.#deps.deliver(main.id);
    this.#deps.cardsChanged(main.taskId);
  }

  /**
   * Stop task and Done take the cards back (decision 6). Stop means stop, so main is not woken to hear it:
   * it hears with the next message that it gets anyway, and until then its round has no result, since
   * main's last word is most likely that it waits for the card.
   */
  withdrawCards(taskId: string): void {
    const { approvals, db, mailbox } = this.#deps;
    const cards = this.#cards(taskId);
    if (cards.length === 0) return;
    db.transaction(() => {
      approvals.expire(cards);
      for (const { sessionId, request } of cards) {
        const { key, agent, planned } = request;
        mailbox.add({ taskId, from: null, to: sessionId, type: 'withdrawn', body: { key, agent, planned, outcome: 'withdrawn', text: withdrawnText(request) } });
      }
    });
    this.#deps.cardsChanged(taskId);
  }

  // --- the queue ----------------------------------------------------------------

  /** Keys of the workers whose report a new worker still waits for. */
  waitsFor(worker: Row): string[] {
    return this.#missing(worker).map((on) => on.key);
  }

  /** The same, with why each has no report that the worker can use. For its line in the session line. */
  missingFor(worker: Row): Missing[] {
    return this.#missing(worker);
  }

  /** The workers of the plan that the user approved, as they edited it, in its order. */
  plannedWorkers(taskId: string): readonly PlanWorker[] {
    return this.#plan(taskId)?.plan.workers ?? [];
  }

  /**
   * Looked at whenever the queue is: a worker that a report `blocked` holds is told to main in app's own
   * voice, once for each such report (DESIGN.md "Worker, คิว และ write lock").
   */
  tellIfHeld(sessionId: string): void {
    const { deliver, mailbox } = this.#deps;
    const worker = this.#row(sessionId);
    const report = worker && this.#heldBy(worker);
    if (!report || mailbox.heldSince(worker.parentId!, worker.key!, report)) return;
    this.#addHeld(worker, false);
    deliver(worker.parentId!);
  }

  /** The answer of a tool tells main, so no message needs to. */
  #toldHeld(worker: Row): void {
    if (this.#heldBy(worker)) this.#addHeld(worker, true);
  }

  /** In place of one about an earlier report that has not gone out yet. */
  #addHeld({ taskId, parentId, key }: Row, told: boolean): void {
    const { mailbox } = this.#deps;
    mailbox.remove(mailbox.waiting(parentId!).filter((row) => row.type === 'held' && row.body.worker === key));
    mailbox.add({ taskId, from: null, to: parentId!, type: 'held', body: { worker: key! } }, told);
  }

  /** The newest report `blocked`, or refusal of the user to start a worker, that keeps a worker in the queue. */
  #heldBy(worker: Row): MailRow | null {
    if (worker.status !== 'queued' || !worker.parentId) return null;
    const holds = this.#missing(worker).flatMap(({ key, why }): MailRow[] => {
      if (why === 'blocked') return [this.#deps.mailbox.lastReport(this.#worker(worker.taskId, key)!.id)!];
      return why === 'refused' ? [this.#deps.mailbox.lastDecision(worker.taskId, key)!] : [];
    });
    return holds.sort((a, b) => (a.id < b.id ? 1 : -1))[0] ?? null;
  }

  #missing(worker: Row): Missing[] {
    const [, ...again] = this.#deps.mailbox.briefs(worker.id);
    return this.#missingOf(worker.taskId, worker.key!, again);
  }

  /**
   * A report `done` or `partial` is what a dependent worker waits for, and one that is `blocked` only when
   * main has called spawn_worker again after it (`again`: the briefs after the first). The last report
   * counts. The user's refusal to start a worker is taken like a report `blocked` of it (decision 4), until
   * the user starts it after all.
   */
  #missingOf(taskId: string, key: string, again: readonly MailRow[]): Missing[] {
    const { mailbox } = this.#deps;
    const skipped = (hold: MailRow) => again.some((brief) => brief.id > hold.id);
    return this.#dependsOn(taskId, key).flatMap((on): Missing[] => {
      const worker = this.#worker(taskId, on);
      if (!worker) {
        if (this.cardFor(taskId, on)) return [{ key: on, why: 'approval' }];
        const decision = mailbox.lastDecision(taskId, on);
        if (decision?.body.outcome !== 'refused') return [{ key: on, why: 'not_started' }];
        return skipped(decision) ? [] : [{ key: on, why: 'refused' }];
      }
      const report = mailbox.lastReport(worker.id);
      if (!report) return [{ key: on, why: 'at_work' }];
      return report.body.status !== 'blocked' || skipped(report) ? [] : [{ key: on, why: 'blocked' }];
    });
  }

  #dependsOn(taskId: string, key: string | null): readonly string[] {
    return this.#plan(taskId)?.plan.workers.find((w) => w.key === key)?.depends_on ?? [];
  }

  /**
   * Keeps what the cards of "รอฉันกด" workers say they wait for in step with the reports (DESIGN.md "Plan
   * delta card", decision 4), so that what the user reads is what pressing the button does.
   */
  #refreshCards(taskId: string): void {
    for (const card of this.#cards(taskId)) {
      if (!card.request.planned) continue;
      const waitsFor = this.#missingOf(taskId, card.request.key, []).map((on) => on.key);
      if (!isDeepStrictEqual(waitsFor, card.request.waitsFor)) this.#deps.approvals.updateRequest(card, { ...card.request, waitsFor });
    }
  }

  /** For main, in a sentence. */
  #whyQueued(worker: Row, hold: Hold): string {
    return hold === 'depends_on' ? missingText(worker.key ?? 'it', this.#missing(worker)) : QUEUED[hold];
  }

  #list(main: Row): string {
    const started = this.#workers(main.taskId);
    const cards = this.#cards(main.taskId);
    const asked = (key: string) => cards.some((card) => card.request.key === key);
    const lines = started.map((worker) => `- ${worker.key}: ${this.#describe(worker)}`);
    const planned = this.#plan(main.taskId)?.plan.workers ?? [];
    for (const { key, agent, run } of planned) {
      if (started.some((worker) => worker.key === key)) continue;
      const refusedBy = run === 'manual' && this.#deps.mailbox.lastDecision(main.taskId, key)?.body.outcome === 'refused';
      lines.push(`- ${key}: ${agent}, ${asked(key) ? APPROVAL : refusedBy ? 'not started: the user did not start it.' : `not started${run === 'manual' ? ' (the user starts it from the card that spawn_worker opens)' : ''}.`}`);
    }
    for (const { request } of cards) if (!planned.some((w) => w.key === request.key)) lines.push(`- ${request.key}: ${request.agent}, ${APPROVAL}`);
    return lines.length > 0 ? `Workers of this task:\n${lines.join('\n')}` : 'This task has no workers.';
  }

  /** One worker in a sentence, as main needs to know it. */
  #describe(worker: Row): string {
    const held = this.holdsMail(worker);
    const last = worker.parentId ? this.#deps.mailbox.last({ worker: worker.id, main: worker.parentId }) : null;
    const said =
      last?.type === 'report' ? ` Its last report: ${last.body.status}.` : last?.type === 'question' ? ' It has asked you a question and waits for the answer.' : '';
    const hold = worker.status === 'queued' ? this.#deps.holdOf(worker.id) : null;
    return `${worker.agent}, ${held ? HELD[held] : hold ? `queued: ${this.#whyQueued(worker, hold)}` : `${worker.status}.`}${said}`;
  }

  // --- the mailbox ------------------------------------------------------------

  /**
   * What waits for a session: what others say to it as one message, then what app says about workers that
   * are held, which is not to be taken for words of a worker, then the answers to cards. `rows` are what is
   * in it. What only rides along (`ridesAlong`) comes last, and only when something else goes out: more
   * mail, or another message (`along`).
   */
  mailFor(sessionId: string, along = false): { message: HarnessMessageEvent; rows: MailRow[] }[] {
    const { mailbox } = this.#deps;
    const waiting = mailbox.waiting(sessionId);
    const rows = waiting.filter((row) => row.type !== 'held' && row.type !== 'approval_result' && !ridesAlong(row));
    const worker = rows.some((row) => row.type === 'brief') ? this.#row(sessionId) : undefined;
    const reports = (worker ? this.#dependsOn(worker.taskId, worker.key) : []).flatMap((key) => {
      const on = this.#worker(worker!.taskId, key);
      const report = on && mailbox.lastReport(on.id);
      return report ? [{ key, report: report.body }] : [];
    });
    const message = mailMessage(rows, (id) => this.#row(id)?.key ?? 'worker', reports);
    const results = waiting.flatMap((row) => (row.type === 'approval_result' ? [row] : []));
    // Workers that a refusal of the user holds are named in the message of that refusal.
    const [byRefusal, held] = partition(this.#heldMail(waiting), ({ hold }) => results.some((row) => row.id === hold.id));
    const mail = [
      ...(message ? [{ message, rows }] : []),
      ...(held.length > 0 ? [{ message: { origin: 'harness' as const, text: heldNotice(held) }, rows: held.map(({ row }) => row) }] : []),
      ...results.map((row) => approvalMail(row, byRefusal.filter(({ hold }) => hold.id === row.id))),
    ];
    return along || mail.length > 0 ? [...mail, ...waiting.filter(ridesAlong).map((row) => approvalMail(row))] : [];
  }

  /** The workers among what waits for main that are still held, and what holds each. The others have started, or were stopped, meanwhile. */
  #heldMail(waiting: readonly MailRow[]): Held[] {
    const held = waiting.flatMap((row): Held[] => {
      const worker = row.type === 'held' ? this.#workers(this.#row(row.to)!.taskId).find(({ key }) => key === row.body.worker) : undefined;
      const hold = worker && this.#heldBy(worker);
      return hold ? [{ row, key: worker.key!, missing: this.#missing(worker), hold }] : [];
    });
    this.#deps.mailbox.remove(waiting.filter((row) => row.type === 'held' && !held.some((one) => one.row === row)));
    return held;
  }

  /**
   * Why mail alone does not wake a session (DESIGN.md "main ที่ถูกหยุดหรือ error"): it then goes with the
   * next message or Resume. App never wakes what the user has stopped. A worker in `error` wakes,
   * because a message from main is how it tries again.
   */
  holdsMail(row: Row): keyof typeof HELD | null {
    const task = this.#deps.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, row.taskId)).get();
    if (task?.status === 'done' || row.status === 'interrupted') return 'stopped';
    if (this.#deps.isUnclear(row)) return 'unclear';
    if (row.status === 'limited') return 'limited';
    if (row.status === 'waiting' && this.#deps.approvals.pendingForSession(row.id).some((card) => card.kind === 'budget')) return 'budget';
    if (row.role === 'main' && (row.status === 'error' || row.status === 'done')) return 'stopped';
    return null;
  }

  /**
   * The runner is there (again), and has said who is in a turn: whoever still has something to say or to
   * hear. Not a worker in `error`, whose error main has been told.
   */
  hello(): void {
    const { db, inTurn, mailbox } = this.#deps;
    const ended = db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.role, 'worker'), inArray(sessions.status, ['idle', 'error']))).all();
    for (const { id } of ended) if (!inTurn(id)) this.turnOver(id);
    for (const id of mailbox.receivers()) if (this.#row(id)?.status !== 'error') this.#deps.deliver(id);
  }

  // --- the end of a worker's turn -----------------------------------------------

  /**
   * A session has no message left in line, or its process has ended. A worker that reported is `done`,
   * and one that asked waits for the answer. One that ended without a report is reminded once, then app
   * reports `partial` from its last message; after an error app reports `blocked`. Safe to call at any
   * time: what is in the mailbox says what is still to do.
   */
  turnOver(sessionId: string): void {
    const { deliver, events, mailbox, status } = this.#deps;
    const worker = this.#row(sessionId);
    if (worker?.role !== 'worker' || !worker.parentId || (worker.status !== 'idle' && worker.status !== 'error')) return;
    const last = mailbox.last({ worker: sessionId, main: worker.parentId });
    if (!last || last.type === 'question') return;
    if (last.type === 'report') {
      const spokenTo = this.#spokenTo(sessionId, last);
      // Somebody made it go on after an error, so main should hear how that went.
      const goesOn = last.body.by === 'harness' && last.body.status === 'blocked' && spokenTo;
      if (!goesOn) {
        // An error right after the worker's own report takes nothing away from it.
        if (worker.status === 'idle' || (last.body.by === 'worker' && !spokenTo)) status.set(sessionId, 'done');
        return;
      }
    }

    const report = (body: WorkerReport) => {
      mailbox.add({ taskId: worker.taskId, from: sessionId, to: worker.parentId!, type: 'report', body });
      this.#refreshCards(worker.taskId);
      deliver(worker.parentId!);
    };
    if (worker.status === 'error') return report(blockedReport(SessionError.safeParse(events.last(sessionId, HARNESS_EVENT.error)?.payload).data ?? null));
    if (mailbox.waiting(sessionId).length > 0 || events.unsent(sessionId).length > 0) return deliver(sessionId);
    if (!mailbox.reminded(sessionId, last)) {
      mailbox.add({ taskId: worker.taskId, from: null, to: sessionId, type: 'instruction', body: { text: REPORT_REMINDER } });
      return deliver(sessionId);
    }
    status.set(sessionId, 'done');
    report(partialReport(events.lastText(sessionId)));
  }

  /** Whether the worker was sent anything since, by whomever. */
  #spokenTo(sessionId: string, since: MailRow): boolean {
    return (this.#deps.events.last(sessionId, HARNESS_EVENT.message)?.createdAt ?? 0) > since.createdAt;
  }

  // --- helpers ------------------------------------------------------------------

  #row(id: string): Row | undefined {
    return this.#deps.db.select().from(sessions).where(eq(sessions.id, id)).get();
  }

  #workers(taskId: string): Row[] {
    return this.#deps.db.select().from(sessions).where(and(eq(sessions.taskId, taskId), eq(sessions.role, 'worker'))).orderBy(asc(sessions.id)).all();
  }

  #worker(taskId: string, key: string): Row | undefined {
    return this.#workers(taskId).find((worker) => worker.key === key);
  }

  /** The plan that the user approved, as they edited it. */
  #plan(taskId: string): { plan: Plan; autoAccept: readonly string[]; budgetCapUsd: number } | null {
    const row = this.#deps.db
      .select({ json: plans.json, edited: plans.editedJson, autoAccept: plans.autoAcceptJson, budgetCapUsd: tasks.budgetCapUsd })
      .from(plans)
      .innerJoin(tasks, eq(plans.taskId, tasks.id))
      .where(and(eq(plans.taskId, taskId), eq(plans.status, 'approved')))
      .orderBy(desc(plans.version))
      .get();
    return row ? { plan: row.edited ?? row.json, autoAccept: row.autoAccept ?? [], budgetCapUsd: row.budgetCapUsd } : null;
  }

  #workerAgents(): { name: string; description: string }[] {
    return this.#deps.agents.ready().flatMap(({ name, frontmatter }) => (canRunAs(frontmatter.role, 'worker') ? [{ name, description: frontmatter.description.trim().replace(/\s+/gu, ' ') }] : []));
  }
}

/** In list_workers: a worker whose card waits (decision 2). */
const APPROVAL = "waits for the user's approval.";

/** A worker that waits in the queue for a report that a report `blocked` or the user's refusal keeps away. */
type Held = { row: MailRow; key: string; missing: Missing[]; hold: MailRow };

/** App's words about a Plan delta card, with what main's transcript shows of them as one line, and the workers that a refusal holds. */
function approvalMail(row: Extract<MailRow, { type: 'approval_result' | 'withdrawn' }>, held: readonly Held[] = []): { message: HarnessMessageEvent; rows: MailRow[] } {
  const { text, ...approval } = row.body;
  if (held.length === 0) return { message: { origin: 'harness', text, approval }, rows: [row] };
  return { message: { origin: 'harness', text: `${text}\n${heldNotice(held)}`, approval: { ...approval, held: held.map(({ key }) => key) } }, rows: [row, ...held.map((one) => one.row)] };
}

function partition<T>(list: readonly T[], test: (item: T) => boolean): [T[], T[]] {
  return [list.filter(test), list.filter((item) => !test(item))];
}

const HELD = {
  stopped: 'was stopped by the user.',
  limited: 'waits for the usage limit of the plan to reset.',
  budget: 'is at its budget and waits for the user.',
  unclear: 'did not end its last turn, and the user has to stop it.',
} as const;

const QUEUED: Record<Exclude<Hold, 'depends_on'>, string> = {
  runner: 'the connection to the runner is down. It starts when that is back.',
  own_turn: 'its last turn is not over yet.',
  fable_off: 'the user has turned Fable off. It starts when the user turns it on again in Settings.',
  fable_share: "Fable's share of the plan is used up. It starts after the reset.",
  ollama: 'it starts as soon as Ollama answers.',
  limit: "the plan's 5-hour usage limit is nearly reached. It starts after the reset.",
  slot: 'as many sessions are at work as the settings allow. It starts when one of them ends its turn.',
  lock: 'only one session at a time may edit files in this workspace, you included. It starts when the others have ended their turns.',
};
