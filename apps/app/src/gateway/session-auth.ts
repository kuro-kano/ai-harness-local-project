import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type { Db } from '../db/client.ts';
import { sessions } from '../db/schema.ts';
import { sha256Hex } from '../ids.ts';

export type GatewaySession = typeof sessions.$inferSelect;

/** The session token arrives as `Authorization: Bearer` (ANTHROPIC_AUTH_TOKEN) or `x-api-key`. */
export function extractToken(request: FastifyRequest): string | null {
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim();
    if (token) return token;
  }
  const key = request.headers['x-api-key'];
  if (typeof key === 'string' && key.trim()) return key.trim();
  return null;
}

/** Only the SHA-256 of a token is stored, so lookups compare hashes. */
export function findSessionByToken(db: Db, token: string): GatewaySession | null {
  return db.select().from(sessions).where(eq(sessions.tokenHash, sha256Hex(token))).get() ?? null;
}
