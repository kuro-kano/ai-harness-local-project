import { describe, expect, it } from 'vitest';
import { matchGatewayRoute } from '../src/index.ts';

describe('matchGatewayRoute', () => {
  it.each([
    ['POST', '/v1/messages', 'messages'],
    ['POST', '/v1/messages/count_tokens', 'count_tokens'],
    ['GET', '/v1/models', 'models'],
    ['GET', '/v1/models/claude-opus-5-5', 'models'],
    ['GET', '/v1/models/qwen3:8b', 'models'],
  ])('allows %s %s', (method, path, route) => {
    expect(matchGatewayRoute(method, path)).toBe(route);
  });

  it.each([
    ['GET', '/v1/messages'],
    ['HEAD', '/v1/models'],
    ['POST', '/v1/models'],
    ['DELETE', '/v1/models/claude-opus-5-5'],
    ['POST', '/v1/messages/'],
    ['POST', '/v1/messages\n'],
    ['POST', '/v1/messages/batches'],
    ['POST', '/v1/files'],
    ['POST', '/v1/complete'],
    ['GET', '/v1/models/..'],
    ['GET', '/v1/models/%2e%2e'],
    ['GET', '/v1/models/../organizations'],
    ['GET', '/v1/models/a/b'],
    ['POST', '//v1/messages'],
    ['POST', 'http://evil.test/v1/messages'],
    ['POST', '/api/delete'],
  ])('refuses %s %j', (method, path) => {
    expect(matchGatewayRoute(method, path)).toBeNull();
  });
});
