import Fastify, { LogController } from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { RUNNER_CHANNEL_PATH } from '@harness/shared';
import type { AppContext } from '../context.ts';
import { sendAnthropicError } from '../gateway/errors.ts';
import { gatewayRoutes } from '../gateway/routes.ts';
import { hasRunnerSecret } from '../security/guards.ts';

/**
 * Port 3001, reachable only inside the Docker network (never published): the Model
 * Gateway on /v1/* (session tokens) and the runner channel on /internal (RUNNER_SECRET).
 */
export async function buildInternalServer(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.log.child({ server: 'internal' }) as FastifyBaseLogger,
    trustProxy: false,
    // Claude requests carry whole conversations (1M-token context, images).
    bodyLimit: 64 * 1024 * 1024,
    logController: new LogController({ disableRequestLogging: ctx.config.env === 'test' }),
  });

  // One message per tick: when the runner says that a turn is over, app has to have gone on from the answer
  // that came before it (Turns in sessions/turns.ts).
  await app.register(fastifyWebsocket, { options: { maxPayload: 32 * 1024 * 1024, allowSynchronousEvents: false } });

  app.get(
    RUNNER_CHANNEL_PATH,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (!hasRunnerSecret(request, ctx.config.runnerSecret)) {
          request.log.warn('runner channel: wrong or missing secret');
          return reply.code(401).send({ error: { code: 'unauthorized', message: 'Bad runner secret.' } });
        }
      },
    },
    (socket) => {
      ctx.runner.attach(socket);
    },
  );

  await app.register(gatewayRoutes, { prefix: '/v1', ctx });

  app.setNotFoundHandler(async (_request, reply) => sendAnthropicError(reply, 404, 'not_found_error', 'Not found.'));
  app.setErrorHandler(async (error: { statusCode?: number; message: string }, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'internal request failed');
    return sendAnthropicError(
      reply,
      status,
      status >= 500 ? 'api_error' : 'invalid_request_error',
      status >= 500 ? 'Internal error' : error.message,
    );
  });

  return app;
}
