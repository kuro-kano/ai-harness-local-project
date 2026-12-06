import type { FastifyInstance } from 'fastify';
import { LoginRequest } from '@harness/shared';
import type { MeResponse } from '@harness/shared';
import type { AppContext } from '../context.ts';
import { HttpError } from '../http-error.ts';
import {
  clearSessionCookie,
  issueSessionValue,
  passwordTag,
  readSession,
  safeEqual,
  setSessionCookie,
} from '../security/auth.ts';

/** Five attempts a minute. Behind Docker every request has the same source address, so this is a global limit. */
export const LOGIN_RATE_LIMIT = { max: 5, timeWindow: '1 minute' } as const;

export async function authRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  const auth = { sessionSecret: ctx.config.sessionSecret, password: ctx.config.password };

  app.post('/auth/login', { config: { public: true, rateLimit: LOGIN_RATE_LIMIT } }, async (request, reply) => {
    const body = LoginRequest.safeParse(request.body);
    if (!body.success) throw new HttpError(400, 'invalid_request', 'Send { "password": "..." }.');
    if (!safeEqual(body.data.password, ctx.config.password)) {
      request.log.warn('failed login attempt');
      throw new HttpError(401, 'invalid_password', 'Wrong password.');
    }
    const { value, expiresAt } = issueSessionValue(Date.now(), passwordTag(auth.sessionSecret, auth.password));
    setSessionCookie(reply, value, expiresAt);
    request.log.info('login');
    const res: MeResponse = { authenticated: true, expiresAt };
    return res;
  });

  app.post('/auth/logout', { config: { public: true } }, async (_request, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/auth/me', async (request) => {
    const session = readSession(request, auth);
    if (!session) throw new HttpError(401, 'unauthenticated', 'Log in first.');
    const res: MeResponse = { authenticated: true, expiresAt: session.expiresAt };
    return res;
  });
}
