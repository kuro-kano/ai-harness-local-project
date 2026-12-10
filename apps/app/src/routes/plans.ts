import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApprovePlanRequest, RevisePlanRequest, RevisePlannerRequest } from '@harness/shared';
import type { ApprovePlanResponse } from '@harness/shared';
import type { AppContext } from '../context.ts';

const Params = z.object({ id: z.string().min(1) });
const OK = { ok: true } as const;

/** What the user does while a task is being planned (DESIGN.md "Planner"). A new version comes as `plan.updated`. */
export async function planRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  const { planner } = ctx;

  app.post('/plans/:id/revise', async (request, reply) => {
    await planner.revise(Params.parse(request.params).id, RevisePlanRequest.parse(request.body));
    return reply.code(202).send(OK);
  });
  app.post('/plans/:id/approve', async (request): Promise<ApprovePlanResponse> => {
    return planner.approve(Params.parse(request.params).id, ApprovePlanRequest.parse(request.body ?? {}));
  });

  app.post('/tasks/:id/cancel', async (request) => {
    await planner.cancel(Params.parse(request.params).id);
    return OK;
  });
  app.post('/tasks/:id/planner/retry', async (request, reply) => {
    await planner.retry(Params.parse(request.params).id);
    return reply.code(202).send(OK);
  });
  app.post('/tasks/:id/planner/revise', async (request, reply) => {
    await planner.redraft(Params.parse(request.params).id, RevisePlannerRequest.parse(request.body));
    return reply.code(202).send(OK);
  });
}
