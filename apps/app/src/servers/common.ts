import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { HttpError } from '../http-error.ts';

/** Renders every error as { error: { code, message } } and hides 5xx details. */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | HttpError | ZodError, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, ...(error.details && { details: error.details }) } });
    }
    if (error instanceof ZodError) {
      const message = error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: { code: 'invalid_request', message } });
    }
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status === 429) {
      return reply.code(429).send({ error: { code: 'rate_limited', message: error.message } });
    }
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
      return reply.code(status).send({ error: { code: 'internal_error', message: 'Internal error' } });
    }
    return reply.code(status).send({ error: { code: error.code ?? 'bad_request', message: error.message } });
  });
}
