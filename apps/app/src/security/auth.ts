import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from '../http-error.ts';

export const SESSION_COOKIE = 'harness_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Timing-safe string comparison: both sides are hashed first, so the comparison takes
 * the same time whatever the lengths are and no prefix leaks.
 */
export function safeEqual(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Binds cookies to the current password: changing HARNESS_PASSWORD (and restarting)
 * logs out every browser. Derived with SESSION_SECRET, so it reveals nothing.
 */
export function passwordTag(sessionSecret: string, password: string): string {
  return createHmac('sha256', sessionSecret).update(`harness-password\0${password}`).digest('base64url').slice(0, 22);
}

/** Cookie payload: `<expiresAtMs>.<nonce>.<passwordTag>`; @fastify/cookie signs it. */
export function issueSessionValue(now: number, tag: string): { value: string; expiresAt: number } {
  const expiresAt = now + SESSION_TTL_MS;
  return { value: `${expiresAt}.${randomBytes(16).toString('base64url')}.${tag}`, expiresAt };
}

export function verifySessionValue(value: string, now: number, tag: string): { expiresAt: number } | null {
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [expRaw, nonce, givenTag] = parts as [string, string, string];
  const expiresAt = Number(expRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  if (nonce.length < 16 || !safeEqual(givenTag, tag)) return null;
  return { expiresAt };
}

export type AuthContext = { sessionSecret: string; password: string };

export function setSessionCookie(reply: FastifyReply, value: string, expiresAt: number): void {
  reply.setCookie(SESSION_COOKIE, value, {
    signed: true,
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    // Plain http on localhost: browsers drop Secure cookies outside secure contexts.
    secure: false,
    expires: new Date(expiresAt),
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'strict' });
}

/** Returns the session for a valid signed cookie, else null. */
export function readSession(request: FastifyRequest, auth: AuthContext, now = Date.now()): { expiresAt: number } | null {
  const raw = request.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const unsigned = request.unsignCookie(raw);
  if (!unsigned.valid || unsigned.value === null) return null;
  return verifySessionValue(unsigned.value, now, passwordTag(auth.sessionSecret, auth.password));
}

/** preHandler for every /api route except the public ones. */
export function requireSession(auth: AuthContext) {
  return async (request: FastifyRequest): Promise<void> => {
    if (!readSession(request, auth)) throw new HttpError(401, 'unauthenticated', 'Log in first.');
  };
}
