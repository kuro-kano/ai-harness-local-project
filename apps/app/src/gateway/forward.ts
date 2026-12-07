import type { IncomingHttpHeaders } from 'node:http';
import { OLLAMA_PREFIX, matchGatewayRoute } from '@harness/shared';
import { Agent } from 'undici';
import type { Dispatcher } from 'undici';

/**
 * How long Ollama may stay silent, before its headers or between two chunks. fetch's own
 * limit is 5 minutes, which a slow local model with a long prompt can pass. This one is above
 * Claude Code's API_TIMEOUT_MS (600,000 by default) and equals the highest value its stream
 * idle timer accepts (CLI 2.1.337), so the client gives up first, and its disconnect aborts
 * the call. Raising API_TIMEOUT_MS in the runner beyond this means raising this too.
 */
export const OLLAMA_SILENCE_TIMEOUT_MS = 1_800_000;

export function ollamaDispatcher(): Agent {
  return new Agent({ headersTimeout: OLLAMA_SILENCE_TIMEOUT_MS, bodyTimeout: OLLAMA_SILENCE_TIMEOUT_MS });
}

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
  /** Replaces fetch's default connection pool and its timeouts. */
  dispatcher?: Dispatcher;
};

/** `redirect: 'manual'`, so the key cannot follow a redirect to another host. */
export function callUpstream(doFetch: typeof fetch, call: UpstreamCall): Promise<Response> {
  return doFetch(call.url, {
    method: call.method,
    headers: call.headers,
    body: call.body as Uint8Array<ArrayBuffer> | undefined,
    signal: call.signal,
    redirect: 'manual',
    ...(call.dispatcher && { dispatcher: call.dispatcher }),
  });
}

/** The body for Ollama: the same request, but always for the session's local model. */
export function withOllamaModel(body: Record<string, unknown>, sessionModel: string): Buffer {
  const model = sessionModel.startsWith(OLLAMA_PREFIX) ? sessionModel.slice(OLLAMA_PREFIX.length) : sessionModel;
  return Buffer.from(JSON.stringify({ ...body, model }), 'utf8');
}
