import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { HARNESS_EVENT, HARNESS_TOOLS, REPORT_SUMMARY_MAX_WORDS, SessionError, canRunAs, countWords } from '@harness/shared';
import type { AgentDefinition, ApprovalDecision, Effort, HarnessCallParams, HarnessCallResult, HarnessMessageEvent, PendingApproval, Plan, PlanDeltaRequest, Report, SessionStatus } from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { Db } from '../db/client.ts';
import { harnessCalls, plans, sessions, tasks } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import { ridesAlong } from '../services/mailbox.ts';
import type { MailboxService, MailRow, WorkerReport } from '../services/mailbox.ts';
import type { SessionEventsService } from '../services/session-events.ts';
import type { SessionStatusService } from '../services/session-status.ts';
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
  overrides: { model: string; effort: Effort };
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
  approvals: Pick<ApprovalsService, 'create' | 'expire' | 'pendingForSession' | 'pendingForTask' | 'resolve'>;
  events: Pick<SessionEventsService, 'last' | 'lastText' | 'unsent'>;
  mailbox: MailboxService;
  status: Pick<SessionStatusService, 'set' | 'refreshTask'>;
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

    const store = (answer: HarnessCallResult) => void db.insert(harnessCalls).values({ sessionId, toolUseId, answerJson: answer }).run();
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
        return this.#spawn(session, args as MainArgs<'spawn_worker'>, { act, store });
      case 'list_workers':
        return ok(this.#list(session));
      case 'message_worker': {
        const { key, text } = args as MainArgs<'message_worker'>;
        const worker = this.#worker(session.taskId, key);
        if (!worker) {
          const planned = this.#plan(session.taskId)?.plan.workers.some((w) => w.key === key);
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
      case 'report_progress':
        // The call is in the worker's transcript, which is where the user sees it.
        return ok('ok');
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
    this.#deps.deliver(main);
    return answer;
  }

  /**
   * Starts a worker of the approved plan, or puts it in the queue. Once more for one that a report
   * `blocked` holds starts it without that report, but only when main has been told that it is held:
   * a call that crosses with the report gets the explanation instead. What needs the user's OK first is
   * refused until its card is there (P3 step 7).
   */
  async #spawn(main: Row, { key, brief, agent }: MainArgs<'spawn_worker'>, { act, store }: { act: Act; store: (answer: HarnessCallResult) => void }): Promise<HarnessCallResult> {
    const { mailbox } = this.#deps;
    if (key === 'main') return act(refused('main is you. Choose another key.'));
    const approved = this.#plan(main.taskId);
    const planned = approved?.plan.workers.find((w) => w.key === key);
    // Else main could put another agent behind the auto-accept that the user gave to this one.
    if (planned && agent !== undefined) return act(refused(`${key} is in the approved plan, where its agent is ${planned.agent}. Call spawn_worker without agent.`));
    const started = () => {
      const worker = this.#worker(main.taskId, key);
      return worker && `${key} ${worker.status === 'queued' ? 'is in the queue' : 'has started'} already. ${this.#describe(worker)} Use message_worker to give it more work.`;
    };
    const waits = this.#worker(main.taskId, key);
    const blocked = waits && this.#heldBy(waits);
    // Not while a message that may say so is still on its way.
    if (blocked && mailbox.heldSince(main.id, key, blocked)?.told && this.#deps.events.unsent(main.id).length === 0) {
      const briefs = mailbox.briefs(waits.id);
      const text = brief ?? briefs.at(-1)!.body.text;
      // The newer brief stands for main's word that the report is not needed (`#missing`), and takes the place of the older one.
      return act(() => this.#startAnswer(waits, this.#deps.holdOf(waits.id)), () => {
        mailbox.delivered(briefs);
        mailbox.add({ taskId: main.taskId, from: main.id, to: waits.id, type: 'brief', body: { text } });
      });
    }
    const already = started();
    if (already) return act(refused(already), () => waits && this.#toldHeld(waits));
    if (!approved || !planned) {
      const agents = this.#workerAgents();
      if (agent === undefined || !agents.some((a) => a.name === agent)) {
        const why = agent === undefined ? `${key} is not in the approved plan.` : `There is no worker agent ${agent}.`;
        const lines = agents.map((a) => `- ${a.name}: ${a.description}`);
        return act(refused(`${why} Call spawn_worker again with a brief and one of these agents:\n${lines.join('\n') || '(none)'}`));
      }
      return act(refused(`Workers outside the approved plan cannot be started yet. Do the work of ${key} yourself only if you have the tools it needs. Otherwise tell the user what is needed.`));
    }
    if (planned.run === 'manual') return act(refused(`The plan says that the user starts ${key}, which is not possible yet. Go on without it, and say so in your answer.`));

    let answer: HarnessCallResult | undefined;
    try {
      await this.#deps.startWorker({
        main,
        key,
        agent: this.#deps.agents.forSession(planned.agent, 'worker'),
        overrides: { model: planned.model, effort: planned.effort },
        budgetUsd: Math.min(planned.budget_usd, approved.budgetCapUsd),
        autoAccept: approved.autoAccept.includes(key),
        brief: brief ?? planned.brief,
        before: () => {
          // Main may call its tools at the same time, and the check above was some time ago.
          if (this.#worker(main.taskId, key)) throw new HttpError(409, 'worker_started', started()!);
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

  /** A worker that only the user can start (DESIGN.md "Plan delta card"). It belongs to main, and no turn waits behind it. */
  openCard(main: Row, request: PlanDeltaRequest): void {
    this.#deps.approvals.create(main.id, 'plan_delta', request);
    this.#deps.cardsChanged(main.taskId);
  }

  /**
   * The user's answer. An approval starts what the card shows, with the switch as the user left it, and
   * only the first answer counts: the card is closed in the transaction that stores the worker. Main hears
   * of it in app's own voice (decision 8), which also wakes a main that was closed for being idle.
   */
  async decideCard(card: DeltaCard, decision: DeltaDecision): Promise<void> {
    const { approvals, db, mailbox } = this.#deps;
    const main = this.#row(card.sessionId);
    if (!main) throw new HttpError(404, 'approval_not_found', 'No such card.');
    const { key, agent } = card.request;
    const tell = (body: Extract<MailRow, { type: 'approval_result' }>['body']) => mailbox.add({ taskId: main.taskId, from: null, to: main.id, type: 'approval_result', body });
    if (decision.decision === 'refuse') {
      const reason = decision.message ?? null;
      db.transaction(() => {
        approvals.resolve(card.id, decision);
        tell({ key, agent, outcome: 'refused', ...(reason !== null && { reason }), text: deltaResultText(card.request, { approved: false, reason }) });
      });
    } else {
      const { request } = card;
      await this.#deps.startWorker({
        main,
        key,
        agent: this.#deps.agents.forSession(agent, 'worker'),
        // A plan always names an effort; sessions on Ollama ignore it.
        overrides: { model: request.model, effort: request.effort ?? 'medium' },
        budgetUsd: request.budgetUsd,
        autoAccept: decision.autoAccept,
        brief: request.brief,
        before: () => {
          // Throws when another answer was first: then nothing is stored.
          approvals.resolve(card.id, decision);
          if (this.#worker(main.taskId, key)) throw new HttpError(409, 'worker_started', `${key} has started already.`);
        },
        after: (worker, hold) => tell({ key, agent, outcome: 'approved', text: deltaResultText(request, { approved: true, started: this.#startAnswer(worker, hold).content }) }),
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
        const { key, agent } = request;
        mailbox.add({ taskId, from: null, to: sessionId, type: 'withdrawn', body: { key, agent, outcome: 'withdrawn', text: withdrawnText(request) } });
      }
    });
    this.#deps.cardsChanged(taskId);
  }

  // --- the queue ----------------------------------------------------------------

  /** Keys of the workers whose report a new worker still waits for. */
  waitsFor(worker: Row): string[] {
    return this.#missing(worker).map((on) => on.key);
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

  /** The newest report `blocked` that keeps a worker in the queue. */
  #heldBy(worker: Row): MailRow | null {
    if (worker.status !== 'queued' || !worker.parentId) return null;
    const reports = this.#missing(worker).flatMap(({ key, why }) => (why === 'blocked' ? [this.#deps.mailbox.lastReport(this.#worker(worker.taskId, key)!.id)!] : []));
    return reports.sort((a, b) => (a.id < b.id ? 1 : -1))[0] ?? null;
  }

  /**
   * A report `done` or `partial` is what a dependent worker waits for, and one that is `blocked` only when
   * main has called spawn_worker again after it. The last report counts.
   */
  #missing(worker: Row): Missing[] {
    const { mailbox } = this.#deps;
    const [, ...again] = mailbox.briefs(worker.id);
    return this.#dependsOn(worker).flatMap((key): Missing[] => {
      const on = this.#worker(worker.taskId, key);
      if (!on) return [{ key, why: 'not_started' }];
      const report = mailbox.lastReport(on.id);
      if (!report) return [{ key, why: 'at_work' }];
      return report.body.status !== 'blocked' || again.some((brief) => brief.id > report.id) ? [] : [{ key, why: 'blocked' }];
    });
  }

  #dependsOn({ taskId, key }: Row): readonly string[] {
    return this.#plan(taskId)?.plan.workers.find((w) => w.key === key)?.depends_on ?? [];
  }

  /** For main, in a sentence. */
  #whyQueued(worker: Row, hold: Hold): string {
    return hold === 'depends_on' ? missingText(worker.key ?? 'it', this.#missing(worker)) : QUEUED[hold];
  }

  #list(main: Row): string {
    const started = this.#workers(main.taskId);
    const lines = started.map((worker) => `- ${worker.key}: ${this.#describe(worker)}`);
    for (const { key, agent, run } of this.#plan(main.taskId)?.plan.workers ?? []) {
      if (!started.some((worker) => worker.key === key)) lines.push(`- ${key}: ${agent}, not started${run === 'manual' ? ' (the user starts it)' : ''}.`);
    }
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
    const reports = (worker ? this.#dependsOn(worker) : []).flatMap((key) => {
      const on = this.#worker(worker!.taskId, key);
      const report = on && mailbox.lastReport(on.id);
      return report ? [{ key, report: report.body }] : [];
    });
    const message = mailMessage(rows, (id) => this.#row(id)?.key ?? 'worker', reports);
    const held = this.#heldMail(waiting);
    const results = waiting.flatMap((row) => (row.type === 'approval_result' ? [row] : []));
    const mail = [
      ...(message ? [{ message, rows }] : []),
      ...(held.length > 0 ? [{ message: { origin: 'harness' as const, text: heldNotice(held) }, rows: held.map(({ row }) => row) }] : []),
      ...results.map((row) => approvalMail(row)),
    ];
    return along || mail.length > 0 ? [...mail, ...waiting.filter(ridesAlong).map((row) => approvalMail(row))] : [];
  }

  /** The workers among what waits for main that are still held. The others have started, or were stopped, meanwhile. */
  #heldMail(waiting: readonly MailRow[]): { row: MailRow; key: string; missing: Missing[] }[] {
    const held = waiting.flatMap((row) => {
      const worker = row.type === 'held' ? this.#workers(this.#row(row.to)!.taskId).find(({ key }) => key === row.body.worker) : undefined;
      return worker && this.#heldBy(worker) ? [{ row, key: worker.key!, missing: this.#missing(worker) }] : [];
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

/** App's words about a Plan delta card, with what main's transcript shows of them as one line. */
function approvalMail(row: Extract<MailRow, { type: 'approval_result' | 'withdrawn' }>): { message: HarnessMessageEvent; rows: MailRow[] } {
  const { text, ...approval } = row.body;
  return { message: { origin: 'harness', text, approval }, rows: [row] };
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
  ollama: 'it starts as soon as Ollama answers.',
  limit: "the plan's 5-hour usage limit is nearly reached. It starts after the reset.",
  slot: 'as many sessions are at work as the settings allow. It starts when one of them ends its turn.',
  lock: 'only one session at a time may edit files in this workspace, you included. It starts when the others have ended their turns.',
};
