import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { checkLimits } from '../src/limits.ts';

const REQUEST = { model: 'claude-haiku-5-5', effort: 'low' } as const;

/** The real answer is in contract.test.ts. */
describe('checkLimits', () => {
  const setup = (answer: (options: Options) => AsyncIterable<SDKMessage>) => {
    let options: Options | undefined;
    const run = checkLimits(
      {
        query: (params) => answer((options = params.options)),
        env: { PATH: '/usr/bin' },
        executable: '/fake/claude',
        oauthToken: 'plan-token',
        timeoutMs: 50,
      },
      REQUEST,
    );
    return { run, options: () => options! };
  };

  it('runs on the plan without tools, and stops at the result', async () => {
    const { run, options } = setup(async function* () {
      yield { type: 'result' } as SDKMessage;
      throw new Error('read past the result');
    });
    await expect(run).resolves.toEqual({ messages: [{ type: 'result' }] });
    expect(options()).toMatchObject({ ...REQUEST, tools: [], maxTurns: 1, persistSession: false, settingSources: [] });
    expect(options()).toHaveProperty('spawnClaudeCodeProcess');
    expect(() => readdirSync(options().cwd!)).toThrow('ENOENT');
  });

  it('gives up after the timeout and cleans up', async () => {
    // eslint-disable-next-line require-yield
    const { run, options } = setup(async function* ({ abortController }) {
      await new Promise((_, reject) => abortController!.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    await expect(run).rejects.toThrow('No answer from Claude within 0.05 s');
    expect(() => readdirSync(options().cwd!)).toThrow('ENOENT');
  });
});
