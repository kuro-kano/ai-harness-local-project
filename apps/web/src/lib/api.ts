import type { z } from 'zod';

/** An error answer from /api, as { error: { code, message, details? } }. */
export class ApiRequestError extends Error {
  override name = 'ApiRequestError';
  readonly status: number;
  readonly code: string;
  /** The list that goes with the code, such as the errors of a plan with `plan_invalid`. Empty without one. */
  readonly details: readonly string[];

  constructor(status: number, code: string, message: string, details: readonly string[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Only a list of strings counts as details; anything else is dropped. */
const detailsOf = (value: unknown): string[] => (Array.isArray(value) && value.every((d) => typeof d === 'string') ? value : []);

type Options<S extends z.ZodType> = {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  /** Validates the answer, so a mismatch shows up here and not deep in a component. */
  schema?: S;
  signal?: AbortSignal;
};

/** Listeners for 401 answers (the app shell sends the user to the login page). */
const unauthorizedListeners = new Set<() => void>();
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export async function api<S extends z.ZodType = z.ZodUnknown>(path: string, options: Options<S> = {}): Promise<z.output<S>> {
  const { method = 'GET', body, schema, signal } = options;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    throw new ApiRequestError(0, 'network_error', error instanceof Error ? error.message : String(error));
  }

  const text = await res.text();
  let json: unknown = undefined;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }

  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    if (res.status === 401 && path !== '/auth/login') for (const l of unauthorizedListeners) l();
    throw new ApiRequestError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? res.statusText, detailsOf(err?.details));
  }
  return schema ? schema.parse(json) : (json as z.output<S>);
}
