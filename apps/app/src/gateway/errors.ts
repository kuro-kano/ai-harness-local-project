import type { FastifyReply } from 'fastify';

/** Anthropic API error types (https://docs.claude.com/en/api/errors). */
export type AnthropicErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'request_too_large'
  | 'rate_limit_error'
  | 'api_error'
  | 'overloaded_error';

export function anthropicErrorBody(type: AnthropicErrorType, message: string) {
  return { type: 'error' as const, error: { type, message } };
}

export function sendAnthropicError(
  reply: FastifyReply,
  status: number,
  type: AnthropicErrorType,
  message: string,
): FastifyReply {
  return reply.code(status).type('application/json').send(anthropicErrorBody(type, message));
}

/**
 * Sent with a 401 for the API key, and with every refusal of a session token (401 unknown, 403
 * known but not usable now). Without it Claude Code retries for about 3 minutes (CLI 2.1.337),
 * and the session looks busy all that time. With it the turn ends at once, and app reads the
 * result: for the API key, the session is `error` and Claude health is red.
 */
export const NO_RETRY = { 'x-should-retry': 'false' } as const;

/** Prefix of the message when a budget blocks a request (DESIGN.md "Model Gateway"). */
export const BUDGET_EXCEEDED_PREFIX = 'HARNESS_BUDGET_EXCEEDED';
