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

/** Prefix of the message when a budget blocks a request (DESIGN.md "Model Gateway"). */
export const BUDGET_EXCEEDED_PREFIX = 'HARNESS_BUDGET_EXCEEDED';
