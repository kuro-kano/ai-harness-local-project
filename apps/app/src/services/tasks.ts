import { asc, desc, eq, sql } from 'drizzle-orm';
import { HARNESS_EVENT, SessionError, SessionLimit } from '@harness/shared';
import type { SessionDto, SessionStatus, TaskDetail, TaskListItem } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { plans, sessions, tasks, usage, workspaces } from '../db/schema.ts';
import type { ApprovalsService } from './approvals.ts';
import type { SessionEventsService } from './session-events.ts';

/** Read side of tasks for the rail and the Task view. SessionManager creates and changes them. */
export class TasksService {
  readonly #db: Db;
  readonly #approvals: Pick<ApprovalsService, 'pendingForTask'>;
  readonly #events: Pick<SessionEventsService, 'last'>;

  constructor(db: Db, approvals: Pick<ApprovalsService, 'pendingForTask'>, events: Pick<SessionEventsService, 'last'>) {
    this.#db = db;
    this.#approvals = approvals;
    this.#events = events;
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
    return rows.map((r) => ({ ...r, hasProposedPlan: Boolean(r.hasProposedPlan), activeSessions: Number(r.activeSessions) }));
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

    const plan = this.#db
      .select({ id: plans.id, version: plans.version, status: plans.status, createdAt: plans.createdAt })
      .from(plans)
      .where(eq(plans.taskId, id))
      .orderBy(desc(plans.version))
      .limit(1)
      .get();

    const total = this.#db
      .select({ cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)` })
      .from(usage)
      .where(eq(usage.taskId, id))
      .get();

    const t = task.task;
    return {
      task: {
        id: t.id,
        title: t.title,
        request: t.request,
        status: t.status,
        budgetCapUsd: t.budgetCapUsd,
        plannerEffort: t.plannerEffort,
        createdAt: t.createdAt,
        workspace: task.workspace?.id ? { id: task.workspace.id, name: task.workspace.name } : null,
      },
      sessions: sessionDtos,
      pendingApprovals: this.#approvals.pendingForTask(id),
      plan: plan ?? null,
      costUsd: total?.cost ?? 0,
    };
  }

  #lastError(sessionId: string): SessionError | null {
    return SessionError.safeParse(this.#events.last(sessionId, HARNESS_EVENT.error)?.payload).data ?? null;
  }

  #limit(sessionId: string): SessionLimit | null {
    return SessionLimit.safeParse(this.#events.last(sessionId, HARNESS_EVENT.limited)?.payload).data ?? null;
  }
}
