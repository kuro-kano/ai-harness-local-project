import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { HARNESS_EVENT, PLANNER_MAX_WORKERS, PlannerError, SessionError, SessionLimit, plannerStateOf, validatePlan } from '@harness/shared';
import type { PlanValidationContext, PlanVersionDto, PlannerDto, SessionDto, SessionStatus, TaskDetail, TaskListItem } from '@harness/shared';
import type { AgentsService } from '../agents/service.ts';
import type { Db } from '../db/client.ts';
import { plannerTurns, plans, sessions, tasks, usage, workspaces } from '../db/schema.ts';
import type { ApprovalsService } from './approvals.ts';
import type { ModelsService } from './models.ts';
import type { SessionEventsService } from './session-events.ts';

export type TasksServiceDeps = {
  db: Db;
  approvals: Pick<ApprovalsService, 'pendingForTask'>;
  events: Pick<SessionEventsService, 'last'>;
  agents: Pick<AgentsService, 'ready'>;
  models: Pick<ModelsService, 'load'>;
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
    let modelIds: string[] = [];
    try {
      modelIds = this.#deps.models.load().models.map((m) => m.id);
    } catch {
      // A broken models.yaml: every model is unknown, as the Agents page says too.
    }
    return {
      agents: this.#deps.agents.ready().map(({ name, frontmatter }) => ({ name, role: frontmatter.role })),
      modelIds,
      maxWorkers: PLANNER_MAX_WORKERS,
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
        mainStatus: sql<SessionStatus | null>`(select ${sessions.status} from ${sessions} where ${sessions.taskId} = ${tasks.id} and ${sessions.role} = 'main' order by ${sessions.createdAt} limit 1)`,
        activeSessions: sql<number>`(select count(*) from ${sessions} where ${sessions.taskId} = ${tasks.id} and ${sessions.status} in ('running', 'waiting'))`,
        costUsd: sql<number>`coalesce((select sum(${usage.costUsd}) from ${usage} where ${usage.taskId} = ${tasks.id}), 0)`,
      })
      .from(tasks)
      .leftJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
      .orderBy(desc(tasks.createdAt))
      .limit(limit)
      .all();
    return rows.map(({ plannerStatus, hasProposedPlan, ...r }) => ({
      ...r,
      plannerState: plannerStateOf(r.status, plannerStatus, Boolean(hasProposedPlan)),
      activeSessions: Number(r.activeSessions),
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
      effort: s.effort,
      status: s.status,
      budgetUsd: s.budgetUsd,
      costUsd,
      createdAt: s.createdAt,
      lastError: s.status === 'error' ? this.#lastError(s.id) : null,
      limit: s.status === 'limited' ? this.#limit(s.id) : null,
    }));

    const t = task.task;
    const planValidation = this.planValidation(t.budgetCapUsd);
    const planRows = this.#db.select().from(plans).where(eq(plans.taskId, id)).orderBy(desc(plans.version)).all();
    const planDtos = planRows.map(
      (p): PlanVersionDto => ({
        id: p.id,
        version: p.version,
        status: p.status,
        createdAt: p.createdAt,
        plan: p.json,
        edited: p.editedJson,
        // Worked out on every read, against the agents and models of now. Only a proposed plan can still change.
        warnings: p.status === 'proposed' ? validatePlan(p.json, planValidation) : [],
        // Filled from planner_turns and usage once the Planner writes them (P2 step 4).
        message: null,
        costUsd: null,
        durationMs: null,
        cacheHitRate: null,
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
      pendingApprovals: this.#deps.approvals.pendingForTask(id),
      planner: this.#planner(t, planRows.some((p) => p.status === 'proposed')),
      plans: planDtos,
      planValidation,
      costUsd: total?.cost ?? 0,
    };
  }

  #planner(t: typeof tasks.$inferSelect, hasProposedPlan: boolean): PlannerDto {
    const startedAt = this.#db
      .select({ at: sql<number | null>`max(${plannerTurns.createdAt})` })
      .from(plannerTurns)
      .where(and(eq(plannerTurns.taskId, t.id), eq(plannerTurns.role, 'user')))
      .get();
    // Usage without a session belongs to the Planner (local jobs that name a task come in P4).
    const cost = this.#db
      .select({ cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)` })
      .from(usage)
      .where(and(eq(usage.taskId, t.id), isNull(usage.sessionId)))
      .get();
    return {
      state: plannerStateOf(t.status, t.plannerStatus, hasProposedPlan),
      model: t.plannerModel,
      effort: t.plannerEffort,
      startedAt: startedAt?.at ?? null,
      error: t.plannerStatus === 'failed' ? (PlannerError.safeParse(t.plannerErrorJson).data ?? null) : null,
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
