/**
 * The Model Gateway's allowlist (DESIGN.md "Model Gateway" item 3). Other Anthropic paths can
 * cost money without returning usage (for example POST /v1/messages/batches), so they would
 * bypass the ledger. The runner's contract test compares this same list with the calls the
 * real CLI makes.
 */
export type GatewayRoute = 'messages' | 'count_tokens' | 'models';

/**
 * Patterns match the path as the client sent it. A model id starts with a letter or digit and
 * has no `%` or `/`, so neither `..` nor an encoded form of it can match.
 */
export const GATEWAY_ALLOWLIST: readonly { method: 'GET' | 'POST'; path: RegExp; route: GatewayRoute }[] = [
  { method: 'POST', path: /^\/v1\/messages$/, route: 'messages' },
  { method: 'POST', path: /^\/v1\/messages\/count_tokens$/, route: 'count_tokens' },
  { method: 'GET', path: /^\/v1\/models(?:\/[A-Za-z0-9][A-Za-z0-9._:@-]*)?$/, route: 'models' },
];

/** Which allowed call this is, or null when the gateway must refuse it. `path` has no query. */
export function matchGatewayRoute(method: string, path: string): GatewayRoute | null {
  return GATEWAY_ALLOWLIST.find((r) => r.method === method && r.path.test(path))?.route ?? null;
}
