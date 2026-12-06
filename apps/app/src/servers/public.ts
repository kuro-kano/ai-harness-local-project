import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, { LogController } from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import type { AppContext } from '../context.ts';
import { apiRoutes } from '../routes/api.ts';
import { requireSession } from '../security/auth.ts';
import { browserGuard } from '../security/guards.ts';
import { installErrorHandler } from './common.ts';

/**
 * Port 3000: the UI, /api and WS /ws. Every request passes the Host allowlist; writes
 * and the WebSocket upgrade also pass the Origin check (security/guards.ts).
 */
export async function buildPublicServer(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.log.child({ server: 'public' }) as FastifyBaseLogger,
    trustProxy: false,
    bodyLimit: 1024 * 1024,
    logController: new LogController({ disableRequestLogging: ctx.config.env === 'test' }),
  });
  installErrorHandler(app);

  app.addHook('onRequest', browserGuard);
  await app.register(fastifyCookie, { secret: ctx.config.sessionSecret });
  await app.register(fastifyHelmet, {
    // TODO(P1): highlighted code (Shiki) writes inline style attributes. Either add
    // "style-src-attr 'unsafe-inline'" or switch Shiki to class-based output
    // (DESIGN.md P1 prompt). React's style props use the CSSOM and are not affected.
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    // Plain http on localhost: HSTS would only get in the way.
    strictTransportSecurity: false,
  });
  await app.register(fastifyRateLimit, { global: false });
  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

  // The context goes under `ctx`: spreading it next to `prefix` would hand the prefix on
  // to nested plugins (auth routes ended up at /api/api/auth/*).
  await app.register(apiRoutes, { prefix: '/api', ctx });

  const guard = requireSession({ sessionSecret: ctx.config.sessionSecret, password: ctx.config.password });
  app.get('/ws', { websocket: true, preValidation: guard }, (socket) => {
    ctx.events.add(socket);
  });

  const webDist = ctx.config.webDistDir;
  const hasWeb = existsSync(path.join(webDist, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: webDist,
      cacheControl: false,
      setHeaders: (reply, filePath) => {
        reply.header(
          'cache-control',
          filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
  } else {
    ctx.log.warn({ webDist }, 'web UI is not built; in dev open the Vite server instead');
  }

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? '';
    if (pathname.startsWith('/api/') || pathname === '/api' || request.method !== 'GET') {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
    }
    if (!hasWeb) {
      return reply.code(404).send({ error: { code: 'ui_not_built', message: 'Run `pnpm build`, or open the Vite dev server.' } });
    }
    // Client-side routes (/tasks/..., /settings, /setup) get the SPA shell.
    reply.header('cache-control', 'no-cache');
    return reply.sendFile('index.html');
  });

  return app;
}
