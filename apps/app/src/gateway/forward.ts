import type { IncomingHttpHeaders } from 'node:http';
import { OLLAMA_PREFIX, matchGatewayRoute } from '@harness/shared';

/** Response headers passed back to the client, besides `anthropic-*`. */
const RESPONSE_HEADERS = new Set(['content-type', 'request-id', 'retry-after', 'x-should-retry']);

/**
 * The URL to call: `baseUrl` plus the client's path and query, unchanged. Null when the
 * result would leave `baseUrl` or the allowlist, whatever trick the path used.
 */
export function upstreamUrl(baseUrl: string, method: string, rawUrl: string): URL | null {
  const base = baseUrl.replace(/\/+$/, '');
  const url = URL.parse(`${base}${rawUrl}`);
  const origin = URL.parse(base);
  if (!url || !origin || url.origin !== origin.origin || url.username || url.password) return null;
  const prefix = origin.pathname.replace(/\/+$/, '');
  if (!url.pathname.startsWith(prefix)) return null;
  return matchGatewayRoute(method, url.pathname.slice(prefix.length)) ? url : null;
}

/**
 * Request headers are built from nothing, so the client's Authorization, x-api-key and
 * cookies can never reach the upstream. `apiKey` is only passed for Anthropic.
 */
export function upstreamHeaders(client: IncomingHttpHeaders, apiKey?: string): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(client)) {
    if (value === undefined) continue;
    if (name.startsWith('anthropic-') || name === 'content-type' || name === 'accept') {
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
  }
  // The body is read for usage on its way through, so it must not be compressed.
  headers.set('accept-encoding', 'identity');
  if (apiKey) headers.set('x-api-key', apiKey);
  return headers;
}

export function clientHeaders(upstream: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  upstream.forEach((value, name) => {
    if (RESPONSE_HEADERS.has(name) || name.startsWith('anthropic-')) out[name] = value;
  });
  return out;
}

export type UpstreamCall = {
  url: URL;
  method: string;
  headers: Headers;
  body: Buffer | undefined;
  signal: AbortSignal;
};

/** `redirect: 'manual'`, so the key cannot follow a redirect to another host. */
export function callUpstream(doFetch: typeof fetch, call: UpstreamCall): Promise<Response> {
  return doFetch(call.url, {
    method: call.method,
    headers: call.headers,
    body: call.body as Uint8Array<ArrayBuffer> | undefined,
    signal: call.signal,
    redirect: 'manual',
  });
}

/** The body for Ollama: the same request, but always for the session's local model. */
export function withOllamaModel(body: Record<string, unknown>, sessionModel: string): Buffer {
  const model = sessionModel.startsWith(OLLAMA_PREFIX) ? sessionModel.slice(OLLAMA_PREFIX.length) : sessionModel;
  return Buffer.from(JSON.stringify({ ...body, model }), 'utf8');
}
