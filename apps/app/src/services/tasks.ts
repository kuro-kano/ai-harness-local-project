import { and, asc, desc, eq, gt, lte, sql } from 'drizzle-orm';
import { HARNESS_EVENT, PlannerError, SessionError, SessionLimit, plannerStateOf, promptTokens, validatePlan } from '@harness/shared';
import type { LastDraft, PlanValidationContext, PlanVersionDto, PlannerDto, PlannerStatus, SessionDto, SessionNode, TaskDetail, TaskLine, TaskListItem, TaskStatus } from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { Db } from '../db/client.ts';
import { events, plannerTurns, plans, sessions, tasks, usage, workspaces } from '../db/schema.ts';
import { isRetryMessage } from '../planner/input.ts';
import { picksInPlan } from '../planner/picks.ts';
import { sessionMode } from '../sessions/config-builder.ts';
import type { ApprovalsService } from './approvals.ts';
import type { ModelCatalog } from './model-catalog.ts';
import type { SessionEventsService } from './session-events.ts';
import type { SettingsService } from './settings.ts';

export type TasksServiceDeps = {
  db: Db;
  approvals: Pick<ApprovalsService, 'pendingForTask'>;
  events: Pick<SessionEventsService, 'last' | 'shortenedSince'>;
  agents: Pick<AgentsService, 'ready'>;
  models: Pick<ModelCatalog, 'effort' | 'ids' | 'problems' | 'resolve'>;
  settings: Pick<SettingsService, 'get'>;
  /** What each node of the session line says (`SessionManager.nodesOf`). */
  lines: {
    nodesOf(taskId: string): SessionNode[];
    /** What the rail says about each task (`SessionManager.linesOf`). */
    linesOf(tasks: readonly { id: string; status: TaskStatus }[]): Map<string, TaskLine>;
  };
};

/** Read side of tasks for the rail and the Task view. SessionManager creates and changes them. */
export class TasksService {
  readonly #db: Db;
  readonly #deps: TasksServiceDeps;

  constructor(deps: TasksServiceDeps) {
    this.#db = deps.db;
    this.#deps = deps;
  }

  /** What a plan of a task with this cap is checked against now (DESIGN.md "Plan"). */
  planValidation(taskBudgetCapUsd: number): PlanValidationContext {
    let models: Pick<PlanValidationContext, 'modelIds' | 'modelProblems'> = { modelIds: [], modelProblems: [] };
    try {
      models = { modelIds: this.#deps.models.ids(), modelProblems: this.#deps.models.problems() };
    } catch {
      // A broken models.yaml: every model is unknown, as the Agents page says too.
    }
    return {
      agents: this.#deps.agents.ready({ anyModel: true }).map(({ name, frontmatter }) => ({ name, role: frontmatter.role, model: frontmatter.model })),
      ...models,
      maxWorkers: this.#deps.settings.get('workers.max_per_plan'),
      taskBudgetCapUsd,
    };
  }

  list(limit = 100): TaskListItem[] {
    const rows = this.#db
      .select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        createdAt: tasks.createdAt,
        budgetCapUsd: tasks.budgetCapUsd,
        workspaceName: workspaces.name,
        plannerStatus: tasks.plannerStatus,
        hasProposedPlan: sql<number>`exists (select 1 from ${plans} where ${plans.taskId} = ${tasks.id} and ${plans.status} = 'proposed')`,
        plannerFinishedAt: tasks.plannerFinishedAt,
        // The newest event of each session by its seq, which the index has.
        lastEventAt: sql<number | null>`(select max(${events.createdAt}) from ${sessions} join ${events} on ${events.sessionId} = ${sessions.id} and ${events.seq} = (select max(newest.seq) from ${events} newest where newest.session_id = ${sessions.id}) where ${sessions.taskId} = ${tasks.id})`,
        costUsd: sql<number>`coalesce((select sum(${usage.costUsd}) from ${usage} where ${usage.taskId} = ${tasks.id}), 0)`,
      })
      .from(tasks)
      .leftJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
      .orderBy(desc(tasks.createdAt))
      .limit(limit)
      .all();
    const lines = this.#deps.lines.linesOf(rows);
    return rows.map(({ plannerStatus, hasProposedPlan, plannerFinishedAt, lastEventAt, ...r }) => ({
      ...r,
      plannerState: plannerStateOf(r.status, plannerStatus, Boolean(hasProposedPlan)),
      line: lines.get(r.id)!,
      finishedAt: lastEventAt ?? plannerFinishedAt ?? r.createdAt,
    }));
  }

  get(id: string): TaskDetail | null {
    const task = this.#db
      .select({ task: tasks, workspace: { id: workspaces.id, name: workspaces.name } })
      .from(tasks)
      .leftJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
      .where(eq(tasks.id, id))
      .get();
    if (!task) return null;

    const sessionRows = this.#db
      .select({
        session: sessions,
        // A join, not a subquery: with one table in `from`, drizzle writes plain column names, and
        // `id` inside a subquery would be the one of `usage`.
        costUsd: sql<number>`coalesce(sum(${usage.costUsd}), 0)`,
      })
      .from(sessions)
      .leftJoin(usage, eq(usage.sessionId, sessions.id))
      .where(eq(sessions.taskId, id))
      .groupBy(sessions.id)
      .orderBy(asc(sessions.createdAt))
      .all();
    const sessionDtos: SessionDto[] = sessionRows.map(({ session: s, costUsd }) => ({
      id: s.id,
      parentId: s.parentId,
      role: s.role,
      key: s.key,
      agent: s.agent,
      provider: s.provider,
      model: s.model,
      nextModel: s.nextModel,
      effort: s.effort,
      contextTokens: this.#contextTokens(s.id),
      status: s.status,
      autoAccept: s.autoAccept,
      permissionMode: s.configJson ? sessionMode(s.configJson, s.autoAccept) : null,
      budgetUsd: s.budgetUsd,
      costUsd,
      createdAt: s.createdAt,
      lastError: s.status === 'error' ? this.#lastError(s.id) : null,
      limit: s.status === 'limited' ? this.#limit(s.id) : null,
    }));

    const t = task.task;
    const planValidation = this.planValidation(t.budgetCapUsd);
    const planRows = this.#db.select().from(plans).where(eq(plans.taskId, id)).orderBy(desc(plans.version)).all();
    const turns = this.#db
      .select({ role: plannerTurns.role, content: plannerTurns.content, planId: plannerTurns.planId, createdAt: plannerTurns.createdAt })
      .from(plannerTurns)
      .where(eq(plannerTurns.taskId, id))
      .orderBy(asc(plannerTurns.createdAt), asc(plannerTurns.id))
      .all();
    const drafts = draftsOf(turns, t.request);
    const planDtos = planRows.map(
      (p): PlanVersionDto => ({
        id: p.id,
        version: p.version,
        status: p.status,
        createdAt: p.createdAt,
        plan: p.json,
        edited: p.editedJson,
        autoAccept: p.autoAcceptJson ?? [],
        // Worked out on every read, against the agents and models of now. Only a proposed plan can still change.
        warnings: p.status === 'proposed' ? validatePlan(p.editedJson ?? p.json, planValidation) : [],
        picks: p.status === 'proposed' ? picksInPlan(planRows.filter((row) => row.version < p.version).reverse(), p.json, (model) => this.#deps.models.resolve(model)) : [],
        ...this.#draft(id, drafts.get(p.id)),
      }),
    );

    const total = this.#db
      .select({ cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)` })
      .from(usage)
      .where(eq(usage.taskId, id))
      .get();

    return {
      task: {
        id: t.id,
        title: t.title,
        request: t.request,
        status: t.status,
        budgetCapUsd: t.budgetCapUsd,
        createdAt: t.createdAt,
        workspace: task.workspace?.id ? { id: task.workspace.id, name: task.workspace.name } : null,
      },
      sessions: sessionDtos,
      nodes: this.#deps.lines.nodesOf(id),
      pendingApprovals: this.#deps.approvals.pendingForTask(id),
      planner: this.#planner(t, planRows.some((p) => p.status === 'proposed'), turns),
      plans: planDtos,
      planValidation,
      costUsd: total?.cost ?? 0,
    };
  }

  /**
   * What the last request of a session held, from the ledger (DESIGN.md "เลือก model ได้อิสระ", decision 56). Nobody
   * knows it from a compaction to the next request: what Claude Code says it kept counts only the messages.
   */
  #contextTokens(sessionId: string): number | null {
    const last = this.#db.select().from(usage).where(and(eq(usage.sessionId, sessionId), eq(usage.kind, 'session'))).orderBy(desc(usage.id)).limit(1).get();
    return last && !this.#deps.events.shortenedSince(sessionId, last.createdAt) ? promptTokens(last) : null;
  }

  /** What a version's draft cost and took: the Planner's usage rows from the version before it to it. */
  #draft(taskId: string, draft: Draft | undefined): Pick<PlanVersionDto, 'message' | 'costUsd' | 'durationMs' | 'cacheHitRate'> {
    if (!draft) return { message: null, costUsd: null, durationMs: null, cacheHitRate: null };
    const row = this.#db
      .select({
        cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)`,
        input: sql<number>`coalesce(sum(${usage.input}), 0)`,
        written: sql<number>`coalesce(sum(${usage.cacheWrite5m} + ${usage.cacheWrite1h}), 0)`,
        read: sql<number>`coalesce(sum(${usage.cacheRead}), 0)`,
      })
      .from(usage)
      .where(and(eq(usage.taskId, taskId), eq(usage.kind, 'planner'), gt(usage.createdAt, draft.after), lte(usage.createdAt, draft.endedAt)))
      .get();
    const prompt = (row?.input ?? 0) + (row?.written ?? 0) + (row?.read ?? 0);
    return {
      message: draft.message,
      costUsd: row?.cost ?? 0,
      durationMs: draft.endedAt - draft.startedAt,
      cacheHitRate: prompt > 0 ? (row?.read ?? 0) / prompt : null,
    };
  }

  #planner(t: typeof tasks.$inferSelect, hasProposedPlan: boolean, turns: readonly Turn[]): PlannerDto {
    // The harness's own message about a plan that did not pass is part of the draft, not a new one.
    const startedAt = turns.findLast((turn) => turn.role === 'user' && !isRetryMessage(turn.content))?.createdAt ?? null;
    const cost = this.#db
      .select({ cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)` })
      .from(usage)
      .where(and(eq(usage.taskId, t.id), eq(usage.kind, 'planner')))
      .get();
    return {
      state: plannerStateOf(t.status, t.plannerStatus, hasProposedPlan),
      model: t.plannerModel,
      effort: t.plannerModel === null ? t.plannerEffort : this.#deps.models.effort(t.plannerModel, t.plannerEffort),
      startedAt,
      lastDraft: lastDraftOf(t),
      costUsd: cost?.cost ?? 0,
    };
  }

  #lastError(sessionId: string): SessionError | null {
    return SessionError.safeParse(this.#deps.events.last(sessionId, HARNESS_EVENT.error)?.payload).data ?? null;
  }

  #limit(sessionId: string): SessionLimit | null {
    return SessionLimit.safeParse(this.#deps.events.last(sessionId, HARNESS_EVENT.limited)?.payload).data ?? null;
  }
}

const OUTCOME = { ready: 'plan', stopped: 'stopped', failed: 'failed' } as const satisfies Record<Exclude<PlannerStatus, 'drafting'>, LastDraft['outcome']>;

function lastDraftOf(t: typeof tasks.$inferSelect): LastDraft | null {
  if (t.plannerStatus === null || t.plannerStatus === 'drafting') return null;
  const outcome = OUTCOME[t.plannerStatus];
  return {
    outcome,
    error: outcome === 'failed' ? (PlannerError.safeParse(t.plannerErrorJson).data ?? null) : null,
    finishedAt: t.plannerFinishedAt,
  };
}

type Turn = { role: 'user' | 'assistant'; content: string; planId: string | null; createdAt: number };
type Draft = { message: string; after: number; startedAt: number; endedAt: number };

/**
 * The draft of each version, from planner_turns: the turns after the version before it, up to the
 * answer that stored it. Its message is the last message the user sent in that span (a Retry sends
 * it again), the request itself for the first draft; it started when that message was sent last.
 * Its usage is everything metered in the span, also of drafts that stopped or failed on the way.
 */
function draftsOf(turns: readonly Turn[], request: string): Map<string, Draft> {
  const drafts = new Map<string, Draft>();
  const first = turns[0];
  let after = 0;
  let sent: Turn | undefined;
  for (const turn of turns) {
    if (turn.role === 'user' && !isRetryMessage(turn.content)) sent = turn;
    if (turn.role !== 'assistant' || !turn.planId) continue;
    if (sent) {
      drafts.set(turn.planId, { message: sent.content === first?.content ? request : sent.content, after, startedAt: sent.createdAt, endedAt: turn.createdAt });
    }
    after = turn.createdAt;
    sent = undefined;
  }
  return drafts;
}

