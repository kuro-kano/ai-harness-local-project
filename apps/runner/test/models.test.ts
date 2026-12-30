import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ModelInfo, Options } from '@anthropic-ai/claude-agent-sdk';
import { checkModel, listModels } from '../src/models.ts';

/** The real answers are in contract.test.ts. */
const setup = (answers: { models?: () => Promise<Partial<ModelInfo>[]>; setModel?: (model?: string) => Promise<void> }) => {
  const seen: Options[] = [];
  const close = vi.fn();
  /** What the CLI does on its way out, after its input has ended. */
  const exit = vi.fn(async (options: Options) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    mkdirSync(path.join(options.cwd!, 'models'), { recursive: true });
  });
  const setModel = vi.fn(answers.setModel ?? (async () => {}));
  const deps = {
    query: ({ options }: { options: Options }) => {
      seen.push(options);
      return { supportedModels: (answers.models ?? (async () => [])) as () => Promise<ModelInfo[]>, setModel, close, [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: await exit(options) }) }) };
    },
    env: { PATH: '/usr/bin' },
    executable: '/fake/claude',
    oauthToken: 'plan-token',
    timeoutMs: 50,
  };
  const cleanedUp = () => {
    expect(exit).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => readdirSync(seen[0]!.cwd!)).toThrow('ENOENT');
  };
  return { deps, options: () => seen[0]!, setModel, cleanedUp };
};

describe('listModels', () => {
  it('asks without a model, and reads each row', async () => {
    const { deps, options, cleanedUp } = setup({
      models: async () => [
        { value: 'opus', resolvedModel: 'claude-opus-9', displayName: 'Opus', supportedEffortLevels: ['low', 'ultra' as 'low'], supportsAutoMode: true },
        { value: 'claude-old-1', displayName: 'Old' },
      ],
    });
    expect(await listModels(deps)).toEqual([
      { value: 'opus', resolvedModel: 'claude-opus-9', displayName: 'Opus', efforts: ['low'], autoMode: true },
      { value: 'claude-old-1', resolvedModel: 'claude-old-1', displayName: 'Old', efforts: [], autoMode: false },
    ]);
    expect(options()).not.toHaveProperty('model');
    expect(options()).toMatchObject({ persistSession: false, tools: [], settingSources: [] });
    cleanedUp();
  });

  it('gives up after the timeout and cleans up', async () => {
    const { deps, cleanedUp } = setup({ models: () => new Promise(() => {}) });
    await expect(listModels(deps)).rejects.toThrow('No answer from Claude Code within 0.05 s');
    cleanedUp();
  });
});

describe('checkModel', () => {
  const info = async () => [{ value: 'claude-x', displayName: 'X', supportsAutoMode: true }];

  it.each([
    ['exists', undefined, true],
    ['does not exist', "Model 'claude-x' not found", false],
    ['cannot be checked', 'API error: 529 Overloaded · model not changed', null],
  ])('an ID that %s', async (_what, refusal, exists) => {
    const { deps, options, setModel, cleanedUp } = setup({ models: info, setModel: async () => (refusal ? Promise.reject(new Error(refusal)) : undefined) });
    expect(await checkModel(deps, { model: 'claude-x', exists: true })).toMatchObject({ row: { value: 'claude-x', autoMode: true }, exists, reason: refusal ?? null });
    expect(options().model).toBe('claude-x');
    expect(setModel.mock.calls).toEqual([['claude-x']]);
    cleanedUp();
  });

  it('sends nothing when only the row is asked for', async () => {
    const { deps, setModel } = setup({ models: info });
    expect(await checkModel(deps, { model: 'claude-x', exists: false })).toMatchObject({ row: { value: 'claude-x' }, exists: null, reason: null });
    expect(setModel).not.toHaveBeenCalled();
  });
});
