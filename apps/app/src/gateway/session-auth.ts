import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { OLLAMA_PREFIX } from '@harness/shared';
import type { Provider } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { sessions, tasks } from '../db/schema.ts';
import { sha256Hex } from '../ids.ts';
import { plannerId } from '../planner/service.ts';

/** What the gateway serves: a session, or the Planner of a task (DESIGN.md "อายุของ token"). */
export type GatewayCaller = {
  /** The runner's id for it: the session's id, or `planner-<task id>`. */
  id: string;
  taskId: string;
  /** Null for the Planner, which has no row in `sessions`. */
  sessionId: string | null;
  provider: Provider;
  model: string;
  /** Why its token may not be used now; null while it may. */
  closed: string | null;
};

/** A session's token works while the session is working, waits for a card or is idle between turns. */
const SERVED_STATUSES: readonly string[] = ['running', 'waiting', 'idle'];

/** The session token arrives as `Authorization: Bearer` (ANTHROPIC_AUTH_TOKEN) or `x-api-key`. */
export function extractToken(request: FastifyRequest): string | null {
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim();
    if (token) return token;
  }
  const key = request.headers['x-api-key'];
  if (typeof key === 'string' && key.trim()) return key.trim();
  return null;
}

/**
 * Only the SHA-256 of a token is stored, so lookups compare hashes: sessions first, then the
 * Planners of tasks. A token is cleared when its process ends, so a known token belongs to an
 * open process; whether it may be used also depends on the session's or the task's status.
 */
export function findCallerByToken(db: Db, token: string): GatewayCaller | null {
  const hash = sha256Hex(token);
  const session = db.select().from(sessions).where(eq(sessions.tokenHash, hash)).get();
  if (session) {
    return {
      id: session.id,
      taskId: session.taskId,
      sessionId: session.id,
      provider: session.provider,
      model: session.model,
      closed: SERVED_STATUSES.includes(session.status) ? null : `The session is ${session.status}, so the harness gateway does not serve it.`,
    };
  }
  const task = db.select({ id: tasks.id, status: tasks.status, model: tasks.plannerModel }).from(tasks).where(eq(tasks.plannerTokenHash, hash)).get();
  if (!task) return null;
  const model = task.model ?? '';
  return {
    id: plannerId(task.id),
    taskId: task.id,
    sessionId: null,
    provider: model.startsWith(OLLAMA_PREFIX) ? 'ollama' : 'anthropic',
    model,
    closed: task.status === 'planning' ? null : `The task is ${task.status}, so the harness gateway does not serve its Planner.`,
  };
}
