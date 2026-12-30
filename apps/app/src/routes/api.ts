import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CreateWorkspaceRequest, RestoreRequest, SnapshotId } from '@harness/shared';
import type { SettingsResponse, WorkspaceScanResponse } from '@harness/shared';
import type { AppContext } from '../context.ts';
import { HttpError } from '../http-error.ts';
import { requireSession } from '../security/auth.ts';
import { OllamaUnreachableError } from '../services/ollama.ts';
import { agentRoutes } from './agents.ts';
import { authRoutes } from './auth.ts';
import { planRoutes } from './plans.ts';
import { sessionRoutes } from './sessions.ts';

/** /api/* on the public port. Every route needs the session cookie unless config.public is set. */
export async function apiRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  const guard = requireSession({ sessionSecret: ctx.config.sessionSecret, password: ctx.config.password });
  app.addHook('preHandler', async (request) => {
    if (request.routeOptions.config.public) return;
    await guard(request);
  });

  await app.register(authRoutes, { ctx });
  await app.register(agentRoutes, { ctx });
  await app.register(sessionRoutes, { ctx });
  await app.register(planRoutes, { ctx });

  // --- tasks (read side) -----------------------------------------------------
  app.get('/tasks', async () => ({ tasks: ctx.tasks.list() }));

  app.get('/tasks/:id', async (request) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const task = ctx.tasks.get(id);
    if (!task) throw new HttpError(404, 'task_not_found', 'No such task.');
    return task;
  });

  // --- settings --------------------------------------------------------------
  const plannerModels = () => {
    const choices = ctx.catalog.choices();
    // What is stored stays in the list, so that the page can show it.
    const current = ctx.settings.get('planner.model');
    return choices.some((m) => m.id === current) ? choices : [...choices, { id: current, label: ctx.catalog.label(current) }];
  };
  const settingsResponse = (): SettingsResponse => ({
    values: ctx.settings.getAll(),
    meta: {
      anthropicApiKeySet: Boolean(ctx.config.anthropicApiKey),
      passwordSource: 'env',
      writersPerWorkspace: 1,
      plannerModels: plannerModels(),
      ollamaModels: ctx.models.byProvider('ollama').map((m) => ({ id: m.id, label: m.label ?? m.id })),
    },
  });

  app.get('/settings', async () => settingsResponse());

  app.put('/settings', async (request) => {
    await ctx.settings.update(request.body);
    return settingsResponse();
  });

  // --- models ----------------------------------------------------------------
  app.get('/models', async () => ctx.catalog.list());

  app.post('/models/refresh', async () => {
    await ctx.catalog.refresh();
    return ctx.catalog.list();
  });

  app.post('/models', async (request) => {
    await ctx.catalog.add(z.object({ id: z.string() }).parse(request.body).id);
    return ctx.catalog.list();
  });

  app.delete('/models/:id', async (request) => {
    ctx.catalog.remove(z.object({ id: z.string() }).parse(request.params).id);
    return ctx.catalog.list();
  });

  // --- health ----------------------------------------------------------------
  app.get('/health', async (request) => {
    const { refresh } = z.object({ refresh: z.string().optional() }).parse(request.query);
    return ctx.health.check({ force: refresh === '1' || refresh === 'true' });
  });

  // --- ollama ----------------------------------------------------------------
  app.get('/ollama/models', async () => {
    try {
      return { models: await ctx.ollama.models() };
    } catch (error) {
      const code = error instanceof OllamaUnreachableError ? 'ollama_unreachable' : 'ollama_bad_response';
      throw new HttpError(502, code, error instanceof Error ? error.message : String(error));
    }
  });

  // --- workspaces ------------------------------------------------------------
  app.get('/workspaces', async () => ({ workspaces: ctx.workspaces.list() }));

  app.post('/workspaces', async (request, reply) => {
    const body = CreateWorkspaceRequest.safeParse(request.body);
    if (!body.success) {
      throw new HttpError(400, 'invalid_workspace_name', body.error.issues[0]?.message ?? 'Invalid workspace name.');
    }
    const result = await ctx.workspaces.create(body.data.name);
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.get('/workspaces/:name/scan', async (request): Promise<WorkspaceScanResponse> => {
    const { name } = z.object({ name: z.string() }).parse(request.params);
    return ctx.workspaces.scan(name);
  });

  // --- undo ------------------------------------------------------------------
  const SnapshotParams = z.object({ name: z.string(), id: SnapshotId });

  app.get('/workspaces/:name/snapshots', async (request) => ctx.undo.list(z.object({ name: z.string() }).parse(request.params).name));

  app.get('/workspaces/:name/snapshots/:id', async (request) => {
    const { name, id } = SnapshotParams.parse(request.params);
    return ctx.undo.compare(name, id);
  });

  app.post('/workspaces/:name/snapshots/:id/restore', async (request) => {
    const { name, id } = SnapshotParams.parse(request.params);
    return ctx.undo.restore(name, id, RestoreRequest.parse(request.body).paths);
  });

  // --- usage (rail meters) ---------------------------------------------------
  app.get('/usage', async () => ctx.usage.summary());

  app.post('/usage/refresh', async () => ctx.limitRefresh.refresh());
}
