import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionConfig } from '@harness/shared';
import { buildQueryOptions } from './query-options.ts';
import type { RunnerOptions } from './query-options.ts';

export type LimitsDeps = Pick<RunnerOptions, 'env' | 'executable' | 'oauthToken'> & {
  query: (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;
  timeoutMs?: number;
};

/**
 * The smallest request a plan session can make, for the rate limits in its answer. It has no tools
 * and no workspace, and leaves nothing on the disk. Returns the SDK messages up to the result.
 */
export async function checkLimits(deps: LimitsDeps, request: Pick<SessionConfig, 'model' | 'effort'>): Promise<{ messages: SDKMessage[] }> {
  const timeoutMs = deps.timeoutMs ?? 45_000;
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-limits-'));
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  const messages: SDKMessage[] = [];
  try {
    const options = buildQueryOptions(
      {
        ...request,
        sessionId: 'limits',
        auth: 'plan',
        tools: [],
        allowedTools: [],
        disallowedTools: [],
        permissionMode: 'dontAsk',
        maxTurns: 1,
        cwd: dir,
        systemPrompt: 'Reply with OK.',
        mcpServers: {},
        idleTimeoutMs: timeoutMs,
        env: {},
      },
      { env: deps.env, executable: deps.executable, oauthToken: deps.oauthToken, sessionsDir: dir },
    );
    for await (const message of deps.query({ prompt: 'OK', options: { ...options, persistSession: false, abortController } })) {
      messages.push(message);
      if (message.type === 'result') break;
    }
    return { messages };
  } catch (error) {
    if (abortController.signal.aborted) throw new Error(`No answer from Claude within ${timeoutMs / 1000} s`, { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
