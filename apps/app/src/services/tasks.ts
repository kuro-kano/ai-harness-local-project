import { asc, desc, eq, sql } from 'drizzle-orm';
import type { SessionDto, TaskDetail, TaskListItem } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { plans, sessions, tasks, usage, workspaces } from '../db/schema.ts';
import type { ApprovalsService } from './approvals.ts';

/** Read side of tasks for the rail and the Task view. Creating tasks starts in P1. */
export class TasksService {
  readonly #db: Db;
  readonly #approvals: Pick<ApprovalsService, 'pendingForTask'>;

  constructor(db: Db, approvals: Pick<ApprovalsService, 'pendingForTask'>) {
    this.#db = db;
    this.#approvals = approvals;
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
        costUsd: sql<number>`coalesce((select sum(${usage.costUsd}) from ${usage} where ${usage.sessionId} = ${sessions.id}), 0)`,
      })
      .from(sessions)
      .where(eq(sessions.taskId, id))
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
      // Filled by the session core (P1 step 5).
      lastError: null,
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
}
