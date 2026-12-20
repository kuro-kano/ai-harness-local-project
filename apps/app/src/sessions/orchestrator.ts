import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { HARNESS_EVENT, HARNESS_TOOLS, REPORT_SUMMARY_MAX_WORDS, SessionError, canRunAs, countWords } from '@harness/shared';
import type { AgentDefinition, Effort, HarnessCallParams, HarnessCallResult, HarnessMessageEvent, Plan, Report, SessionStatus } from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { Db } from '../db/client.ts';
import { harnessCalls, plans, sessions, tasks } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { ApprovalsService } from '../services/approvals.ts';
import type { MailboxService, MailRow, WorkerReport } from '../services/mailbox.ts';
import type { SessionEventsService } from '../services/session-events.ts';
import type { SessionStatusService } from '../services/session-status.ts';
import { REPORT_REMINDER, blockedReport, mailMessage, partialReport } from './protocol.ts';

type Row = typeof sessions.$inferSelect;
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
  /** Stores what goes with the session, in the same transaction. May still refuse: then nothing is stored. */
  write: () => void;
};

export type OrchestratorDeps = {
  db: Db;
  agents: Pick<AgentsService, 'forSession' | 'ready'>;
  approvals: Pick<ApprovalsService, 'pendingForSession'>;
  events: Pick<SessionEventsService, 'last' | 'lastText'>;
  mailbox: MailboxService;
  status: Pick<SessionStatusService, 'set'>;
  /** Returns once the session is stored. It begins to work in the background. */
  startWorker(worker: NewWorker): Promise<void>;
  /** Sends what waits in the mailbox of a session, in the background, unless `holdsMail` says that it waits. */
  deliver(sessionId: string): void;
};

/** Statuses in which a session may call its tools: it is in a turn, as far as app knows. */
const CALLING: readonly SessionStatus[] = ['running', 'waiting', 'idle'];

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
    const act = (answer: HarnessCallResult, effect: () => void = () => {}) => {
      db.transaction(() => {
        effect();
        store(answer);
      });
      return answer;
    };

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
        const answer = act(ok(held ? `${key} ${HELD[held]} It gets your message when it goes on.` : 'delivered'), () =>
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
   * Starts a worker of the approved plan. It starts at once: the queue (depends_on, slots and the write
   * lock) is P3 step 5. What needs the user's OK first is refused until its card is there (step 7).
   */
  async #spawn(
    main: Row,
    { key, brief, agent }: MainArgs<'spawn_worker'>,
    { act, store }: { act: (answer: HarnessCallResult) => HarnessCallResult; store: (answer: HarnessCallResult) => void },
  ): Promise<HarnessCallResult> {
    if (key === 'main') return act(refused('main is you. Choose another key.'));
    const approved = this.#plan(main.taskId);
    const planned = approved?.plan.workers.find((w) => w.key === key);
    // Else main could put another agent behind the auto-accept that the user gave to this one.
    if (planned && agent !== undefined) return act(refused(`${key} is in the approved plan, where its agent is ${planned.agent}. Call spawn_worker without agent.`));
    const started = () => {
      const worker = this.#worker(main.taskId, key);
      return worker && `${key} has started already. ${this.#describe(worker)} Use message_worker to give it more work.`;
    };
    const already = started();
    if (already) return act(refused(already));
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

    const answer = ok('started');
    try {
      await this.#deps.startWorker({
        main,
        key,
        agent: this.#deps.agents.forSession(planned.agent, 'worker'),
        overrides: { model: planned.model, effort: planned.effort },
        budgetUsd: Math.min(planned.budget_usd, approved.budgetCapUsd),
        autoAccept: approved.autoAccept.includes(key),
        brief: brief ?? planned.brief,
        write: () => {
          // Main may call its tools at the same time, and the check above was some time ago.
          if (this.#worker(main.taskId, key)) throw new HttpError(409, 'worker_started', started()!);
          store(answer);
        },
      });
    } catch (error) {
      // Nothing was stored: the agent is gone, the runner is away and the like.
      if (error instanceof HttpError) return act(refused(error.code === 'worker_started' ? error.message : `${key} cannot start. ${error.message}`));
      throw error;
    }
    return answer;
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
    return `${worker.agent}, ${held ? HELD[held] : `${worker.status}.`}${said}`;
  }

  // --- the mailbox ------------------------------------------------------------

  /** What waits for a session, as one message. `taken` is for when the runner has it. */
  mailFor(sessionId: string): { message: HarnessMessageEvent; taken: () => void } | null {
    const rows = this.#deps.mailbox.waiting(sessionId);
    const message = mailMessage(rows, (id) => this.#row(id)?.key ?? 'worker');
    return message && { message, taken: () => this.#deps.mailbox.delivered(rows) };
  }

  /**
   * Why mail alone does not wake a session (DESIGN.md "main ที่ถูกหยุดหรือ error"): it then goes with the
   * next message or Resume. App never wakes what the user has stopped. A worker in `error` wakes,
   * because a message from main is how it tries again.
   */
  holdsMail(row: Row): keyof typeof HELD | null {
    const task = this.#deps.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, row.taskId)).get();
    if (task?.status === 'done' || row.status === 'interrupted') return 'stopped';
    if (row.status === 'limited') return 'limited';
    if (row.status === 'waiting' && this.#deps.approvals.pendingForSession(row.id).some((card) => card.kind === 'budget')) return 'budget';
    if (row.role === 'main' && (row.status === 'error' || row.status === 'done')) return 'stopped';
    return null;
  }

  /**
   * The runner is there (again): whoever still has something to say or to hear. Not a worker in
   * `error`, whose error main has been told.
   */
  hello(): void {
    const { db, mailbox } = this.#deps;
    const ended = db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.role, 'worker'), inArray(sessions.status, ['idle', 'error']))).all();
    for (const { id } of ended) this.turnOver(id);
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
    if (mailbox.waiting(sessionId).length > 0) return deliver(sessionId);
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

const HELD = {
  stopped: 'was stopped by the user.',
  limited: 'waits for the usage limit of the plan to reset.',
  budget: 'is at its budget and waits for the user.',
} as const;
