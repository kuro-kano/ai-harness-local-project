import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApprovalDecision, CreateTaskRequest, SendMessageRequest, SessionEventsQuery, SetAutoAcceptRequest } from '@harness/shared';
import type { AppContext } from '../context.ts';

const Params = z.object({ id: z.string().min(1) });
const OK = { ok: true } as const;

/** Everything that starts, changes or follows a session. */
export async function sessionRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  const { sessions, planner } = ctx;

  app.post('/tasks', async (request, reply) => {
    const body = CreateTaskRequest.parse(request.body);
    const created = body.skipPlanner === true ? await sessions.createTask(body) : await planner.createTask(body);
    return reply.code(201).send(created);
  });
  app.post('/tasks/:id/stop', async (request) => {
    const { id } = Params.parse(request.params);
    // While planning, Stop task stops the draft (DESIGN.md "Planner").
    await Promise.all([planner.stop(id), sessions.stopTask(id)]);
    return OK;
  });
  app.post('/tasks/:id/done', async (request) => {
    sessions.finishTask(Params.parse(request.params).id);
    return OK;
  });

  app.post('/sessions/:id/messages', async (request) => {
    await sessions.send(Params.parse(request.params).id, SendMessageRequest.parse(request.body).text);
    return OK;
  });
  app.post('/sessions/:id/interrupt', async (request) => {
    await sessions.interrupt(Params.parse(request.params).id);
    return OK;
  });
  app.post('/sessions/:id/resume', async (request) => {
    await sessions.resume(Params.parse(request.params).id);
    return OK;
  });
  app.put('/sessions/:id/auto-accept', async (request) => {
    await sessions.setAutoAccept(Params.parse(request.params).id, SetAutoAcceptRequest.parse(request.body).enabled);
    return OK;
  });
  app.get('/sessions/:id/events', async (request) => {
    const { id } = Params.parse(request.params);
    return sessions.history(id, SessionEventsQuery.parse(request.query).after);
  });

  app.post('/approvals/:id', async (request) => {
    await sessions.decide(Params.parse(request.params).id, ApprovalDecision.parse(request.body));
    return OK;
  });
}
