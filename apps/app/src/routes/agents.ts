import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentName, SaveAgentRequest, ValidateAgentRequest } from '@harness/shared';
import type { AgentsResponse } from '@harness/shared';
import type { AppContext } from '../context.ts';
import { HttpError } from '../http-error.ts';

/** The name becomes a folder under agents/; AgentName keeps it inside. */
const Params = z.object({ name: AgentName });

export async function agentRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  app.get('/agents', async (): Promise<AgentsResponse> => ({ agents: ctx.agents.list() }));

  app.get('/agents/:name', async (request) => {
    const agent = ctx.agents.get(Params.parse(request.params).name);
    if (!agent) throw new HttpError(404, 'agent_not_found', 'No such agent.');
    return agent;
  });

  app.put('/agents/:name', async (request) => {
    const { name } = Params.parse(request.params);
    return ctx.agents.save(name, SaveAgentRequest.parse(request.body).content);
  });

  app.post('/agents/validate', async (request) => {
    const { name, content } = ValidateAgentRequest.parse(request.body);
    return ctx.agents.validate(name, content);
  });
}
