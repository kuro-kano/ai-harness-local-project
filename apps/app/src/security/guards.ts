import type { FastifyReply, FastifyRequest } from 'fastify';
import { safeEqual } from './auth.ts';

/**
 * DNS rebinding: the page may only be reached by these host names (any port, because
 * HARNESS_PORT is published by Docker and app cannot see it).
 */
export const ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Parses a Host header; rejects anything that is not a bare host[:port]. */
export function parseHostHeader(host: string | undefined): URL | null {
  if (!host) return null;
  let url: URL;
  try {
    url = new URL(`http://${host}`);
  } catch {
    return null;
  }
  // Rejects userinfo, paths, queries and the like smuggled into the header.
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  if (url.host !== host.toLowerCase()) return null;
  return url;
}

export function isAllowedHost(host: string | undefined): boolean {
  const url = parseHostHeader(host);
  return url !== null && ALLOWED_HOSTNAMES.has(url.hostname);
}

/**
 * CSRF: the Origin must be exactly the page's own origin, `http://<Host>`. Pages on
 * other localhost ports count as "same site" for SameSite cookies, so the port matters.
 */
export function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !isAllowedHost(host)) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const expected = new URL(`http://${host}`);
  return originUrl.origin === expected.origin;
}

function isWebSocketUpgrade(request: FastifyRequest): boolean {
  return request.headers.upgrade?.toLowerCase() === 'websocket';
}

/** onRequest hook for the public port: Host on every request, Origin on writes and WS upgrades. */
export async function browserGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const host = request.headers.host;
  if (!isAllowedHost(host)) {
    await reply.code(403).send({ error: { code: 'host_not_allowed', message: 'Open Harness at http://localhost.' } });
    return reply;
  }
  if (!SAFE_METHODS.has(request.method) || isWebSocketUpgrade(request)) {
    if (!isAllowedOrigin(request.headers.origin, host)) {
      await reply.code(403).send({ error: { code: 'origin_not_allowed', message: 'Cross-origin request refused.' } });
      return reply;
    }
  }
}

/** `Authorization: Bearer <RUNNER_SECRET>` on the runner channel. */
export function hasRunnerSecret(request: FastifyRequest, secret: string): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  return safeEqual(header.slice('Bearer '.length), secret);
}
