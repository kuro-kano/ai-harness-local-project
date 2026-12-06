import { z } from 'zod';
import type { OllamaModelDto } from '@harness/shared';

const VersionResponse = z.object({ version: z.string() });

const TagsResponse = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      size: z.number().optional(),
      modified_at: z.string().optional(),
      details: z
        .object({ family: z.string().optional(), parameter_size: z.string().optional() })
        .partial()
        .optional(),
    }),
  ),
});

export class OllamaUnreachableError extends Error {
  override name = 'OllamaUnreachableError';
}
export class OllamaBadResponseError extends Error {
  override name = 'OllamaBadResponseError';
}

/** Read-only calls to the native Ollama API (the gateway handles /v1 traffic in P1). */
export class OllamaClient {
  readonly baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 5000;
  }

  /** GET /api/version */
  async version(): Promise<string> {
    const body = VersionResponse.safeParse(await this.#get('/api/version'));
    if (!body.success) throw new OllamaBadResponseError('GET /api/version returned an unexpected body');
    return body.data.version;
  }

  /** GET /api/tags: the models pulled on this machine. */
  async models(): Promise<OllamaModelDto[]> {
    const body = TagsResponse.safeParse(await this.#get('/api/tags'));
    if (!body.success) throw new OllamaBadResponseError('GET /api/tags returned an unexpected body');
    return body.data.models
      .map((m) => ({
        name: m.name,
        sizeBytes: m.size ?? null,
        parameterSize: m.details?.parameter_size ?? null,
        family: m.details?.family ?? null,
        modifiedAt: m.modified_at ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async #get(pathname: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.baseUrl}${pathname}`, { signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch (error) {
      throw new OllamaUnreachableError(`${this.baseUrl}${pathname}: ${errorMessage(error)}`);
    }
    if (!res.ok) throw new OllamaBadResponseError(`GET ${pathname} answered HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new OllamaBadResponseError(`GET ${pathname} did not return JSON`);
    }
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
  }
  return String(error);
}
