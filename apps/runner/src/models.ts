import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelInfo, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effort } from '@harness/shared';
import type { ModelRow } from '@harness/shared';
import { AsyncQueue } from './async-queue.ts';
import { buildQueryOptions } from './query-options.ts';
import type { RunnerOptions } from './query-options.ts';

export type ModelsDeps = Pick<RunnerOptions, 'env' | 'executable' | 'oauthToken'> & {
  query: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Pick<Query, 'supportedModels' | 'setModel' | 'close'> & AsyncIterable<unknown>;
  timeoutMs?: number;
};

/** What Claude Code offers this login. It answers by itself, without a request to the API. */
export function listModels(deps: ModelsDeps): Promise<ModelRow[]> {
  // Without a model: a query that names an older one gets that one as an extra row.
  return withQuery(deps, null, async (query) => (await query.supportedModels()).map(rowOf));
}

/** Claude Code's words for an ID that the login does not have. Every other refusal leaves the question open. */
const NOT_FOUND = /^Model '.*' not found$/;

/**
 * What Claude Code knows about one ID, from a query that is started on it. The row comes for a made-up ID
 * too, so only setModel(), which sends a request of one token, shows that the ID exists.
 */
export function checkModel(deps: ModelsDeps, { model, exists }: { model: string; exists: boolean }): Promise<{ row: ModelRow | null; exists: boolean | null; reason: string | null }> {
  return withQuery(deps, model, async (query) => {
    const info = (await query.supportedModels()).find((m) => m.value === model || m.resolvedModel === model);
    const row = info ? rowOf(info) : null;
    if (!exists) return { row, exists: null, reason: null };
    try {
      await query.setModel(model);
      return { row, exists: true, reason: null };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { row, exists: NOT_FOUND.test(reason) ? false : null, reason };
    }
  });
}

const rowOf = (info: ModelInfo): ModelRow => ({
  value: info.value,
  resolvedModel: info.resolvedModel ?? info.value,
  displayName: info.displayName,
  // A level that a newer Claude Code adds is left out, not an error.
  efforts: (info.supportedEffortLevels ?? []).filter((level) => Effort.safeParse(level).success),
  autoMode: info.supportsAutoMode ?? false,
});

/** How long Claude Code gets to exit by itself once its input has ended. */
const EXIT_MS = 5_000;

/** Claude Code writes its settings once more on its way out, which would bring a removed folder back. */
async function ended(query: ReturnType<ModelsDeps['query']>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const exit = (async () => {
    for await (const _ of query);
  })().catch(() => {}); // It is over either way.
  await Promise.race([exit, new Promise((resolve) => (timer = setTimeout(resolve, EXIT_MS)))]);
  clearTimeout(timer);
  query.close();
}

/** A query that never gets a message. It leaves nothing on the disk. */
async function withQuery<T>(deps: ModelsDeps, model: string | null, ask: (query: ReturnType<ModelsDeps['query']>) => Promise<T>): Promise<T> {
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-models-'));
  const input = new AsyncQueue<SDKUserMessage>();
  let timer: NodeJS.Timeout | undefined;
  let query: ReturnType<ModelsDeps['query']> | undefined;
  try {
    const { model: _model, ...options } = buildQueryOptions(
      {
        sessionId: 'models',
        auth: 'plan',
        model: model ?? 'default',
        tools: [],
        allowedTools: [],
        disallowedTools: [],
        permissionMode: 'dontAsk',
        cwd: dir,
        systemPrompt: 'Reply with OK.',
        mcpServers: {},
        idleTimeoutMs: timeoutMs,
        env: {},
      },
      { env: deps.env, executable: deps.executable, oauthToken: deps.oauthToken, sessionsDir: dir },
    );
    query = deps.query({ prompt: input, options: { ...options, ...(model !== null && { model }), persistSession: false } });
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No answer from Claude Code within ${timeoutMs / 1000} s`)), timeoutMs);
    });
    return await Promise.race([ask(query), late]);
  } finally {
    clearTimeout(timer);
    input.end();
    if (query) await ended(query);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
