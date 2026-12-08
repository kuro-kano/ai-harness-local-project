import { describe, expect, it } from 'vitest';
import { alwaysRules } from '../src/sessions/always-rules.ts';
import { TOOL_RESULT_MAX_BYTES, storedMessage, turnOutcome } from '../src/sessions/messages.ts';
import { loadConfig } from '../src/config.ts';

describe('turnOutcome', () => {
  const failed = (status: number | null, result: string) => ({ type: 'result', subtype: 'success', is_error: true, api_error_status: status, terminal_reason: 'api_error', result });

  it.each([
    ['a refused login', failed(401, 'bad token'), false, 'auth_failed'],
    ['a login that never reached the API', failed(null, 'Please run /login'), true, 'auth_failed'],
    ['an API error', failed(529, 'Overloaded'), false, 'api_error'],
    ['max_turns', { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Reached'] }, false, 'max_turns'],
    ['a resume without a transcript', { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found'] }, false, 'execution_error'],
  ])('%s', (_name, result, authFailed, code) => {
    expect(turnOutcome(result, authFailed)).toMatchObject({ kind: 'error', code });
  });

  it('knows what app caused itself', () => {
    expect(turnOutcome(failed(400, 'API Error: 400 HARNESS_BUDGET_EXCEEDED: session budget'), false)).toEqual({ kind: 'budget' });
    expect(turnOutcome({ type: 'result', is_error: true, terminal_reason: 'aborted_streaming' }, false)).toEqual({ kind: 'aborted' });
    expect(turnOutcome({ type: 'result', is_error: false }, false)).toEqual({ kind: 'success' });
  });
});

describe('storedMessage', () => {
  const user = (content: unknown, extra: object = {}) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content }] }, ...extra });
  const contentOf = (message: unknown) => (message as { message: { content: { content: unknown }[] } }).message.content[0]!.content;

  it('keeps small results and other messages as they are', () => {
    const small = user('ok', { tool_use_result: { stdout: 'ok' } });
    expect(storedMessage(small)).toEqual(small);
    const assistant = { type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(100_000) }] } };
    expect(storedMessage(assistant)).toBe(assistant);
  });

  it('cuts a long result at 32 KB without breaking a character', () => {
    const text = contentOf(storedMessage(user('ก'.repeat(20_000), { tool_use_result: 'x'.repeat(40_000) }))) as string;
    const [kept, note] = text.split('\n');
    expect(kept).toBe('ก'.repeat(Math.floor(TOOL_RESULT_MAX_BYTES / 3)));
    expect(note).toBe(`[${60_000 - Buffer.byteLength(kept!)} more bytes not stored]`);
    expect(storedMessage(user('ok', { tool_use_result: 'x'.repeat(40_000) }))).toEqual(user('ok'));
  });

  it('keeps the patch of an edit to a large file, without the file', () => {
    const big = 'x'.repeat(40_000);
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }];
    const write = { type: 'update', filePath: '/w/a', structuredPatch: patch };
    expect(storedMessage(user('ok', { tool_use_result: { ...write, content: big, originalFile: big } }))).toEqual(user('ok', { tool_use_result: write }));
    const cell = { notebook_path: '/w/n.ipynb', edit_mode: 'replace', old_source: 'a', new_source: 'b' };
    expect(storedMessage(user('ok', { tool_use_result: { ...cell, original_file: big, updated_file: big } }))).toEqual(user('ok', { tool_use_result: cell }));
    const huge = { ...write, structuredPatch: [{ ...patch[0], lines: [`+${big}`] }] };
    expect(storedMessage(user('ok', { tool_use_result: huge }))).toEqual(user('ok'));
    // Only edits: other results stay whole or are left out.
    expect(storedMessage(user('ok', { tool_use_result: { content: big, code: 200 } }))).toEqual(user('ok'));
  });

  it('shares the limit between the parts of a result and drops large images', () => {
    const parts = [{ type: 'text', text: 'a'.repeat(30_000) }, { type: 'image', source: { data: 'b'.repeat(50_000) } }, { type: 'text', text: 'c'.repeat(9000) }];
    const content = contentOf(storedMessage(user(parts))) as { type: string; text: string }[];
    expect(content[0]).toEqual(parts[0]);
    expect(content[1]!.text).toMatch(/^\[image of \d+ bytes not stored\]$/);
    expect(content[2]!.text).toBe('\n[9000 more bytes not stored]');
  });
});

describe('alwaysRules', () => {
  const bash = (command: string, suggestions?: unknown[]) => alwaysRules({ toolName: 'Bash', input: { command }, suggestions }, '/workspaces/demo');

  it('takes only allow rules from the suggestions', () => {
    const add = (behavior: string, ...rules: object[]) => ({ type: 'addRules', behavior, destination: 'session', rules });
    const directories = { type: 'addDirectories', directories: ['/etc'], destination: 'session' };
    const test = { toolName: 'Bash', ruleContent: 'npm test *' };
    expect(bash('npm i && npm test', [add('allow', { toolName: 'Bash', ruleContent: 'npm i *' }, test), add('allow', test), add('deny', { toolName: 'Read' }), directories])).toEqual([
      'Bash(npm i *)',
      'Bash(npm test *)',
    ]);
    expect(bash('echo a > /etc/x', [directories])).toEqual(['Bash(echo a > /etc/x)']);
  });

  it('offers nothing when no rule says exactly this', () => {
    expect(bash('rm $(ls *.log)')).toBeNull();
    expect(bash('echo "), Write, ("')).toBeNull();
    expect(bash('x', [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'echo "), Write, ("' }] }])).toBeNull();
    expect(alwaysRules({ toolName: 'Bash', input: {} }, '/workspaces/demo')).toBeNull();
  });

  it('offers nothing when the command reads outside the workspace', () => {
    // As SDK 0.3.337 suggests them for `cat /workspaces/other/a.txt`.
    const suggest = (toolName: string, ruleContent: string) => ({ type: 'addRules', behavior: 'allow', rules: [{ toolName, ruleContent }] });
    const command = 'cat /workspaces/other/a.txt';
    expect(bash(command, [suggest('Bash', command), suggest('Read', '//workspaces/other/**')])).toBeNull();
  });

  describe('file tools', () => {
    const MODE = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
    const suggest = (toolName: string, ruleContent?: string) => [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName, ruleContent }] }];
    const rulesFor = (toolName: string, file: unknown, extra: object = {}) =>
      alwaysRules({ toolName, input: { [toolName === 'NotebookEdit' ? 'notebook_path' : 'file_path']: file }, suggestions: [MODE], ...extra }, '/workspaces/demo');

    it.each(['Write', 'Edit', 'NotebookEdit'])('%s: the workspace for a path inside it, nothing for any other', (toolName) => {
      for (const file of ['/workspaces/demo/a.txt', '/workspaces/demo/x/../a.txt', 'notes/a.txt', '/workspaces/demo/..a']) {
        expect(rulesFor(toolName, file), file).toEqual(['Edit(./**)']);
      }
      for (const file of ['/etc/x', '/workspaces/demo-2/a.txt', '/workspaces/demo/../other/a.txt', '../a.txt', '/workspaces/demo', '', undefined]) {
        expect(rulesFor(toolName, file), String(file)).toBeNull();
        expect(rulesFor(toolName, file, { suggestions: suggest('Edit', '//etc/**') }), String(file)).toBeNull();
      }
    });

    it.each(['Read', 'Glob', 'Grep'])('%s: never, also not the folder the SDK suggests', (toolName) => {
      const input = toolName === 'Read' ? { file_path: '/workspaces/other/a.txt' } : { pattern: '*', path: '/workspaces/other' };
      for (const suggestions of [suggest('Read', '//workspaces/other/**'), suggest(toolName), []]) {
        expect(alwaysRules({ toolName, input, suggestions }, '/workspaces/demo')).toBeNull();
      }
    });

    it('a path inside that leads outside through a symlink gets nothing', () => {
      expect(rulesFor('Write', '/workspaces/demo/link/a.txt', { blockedPath: '/workspaces/other/a.txt' })).toBeNull();
    });

    it('keeps a narrower rule the SDK suggests', () => {
      expect(rulesFor('Write', '/workspaces/demo/.claude/skills/x/SKILL.md', { suggestions: suggest('Edit', '/.claude/skills/x/**') })).toEqual(['Edit(/.claude/skills/x/**)']);
    });

    it.each(['Write', 'Edit', 'NotebookEdit'])('never the bare name %s, not even when the SDK suggests it', (toolName) => {
      expect(rulesFor(toolName, '/workspaces/demo/a.txt', { suggestions: suggest(toolName) })).toBeNull();
      expect(rulesFor(toolName, '/workspaces/demo/a.txt', { suggestions: [] }) ?? []).not.toContain(toolName);
    });
  });
});

describe('GATEWAY_URL', () => {
  const env = { HARNESS_PASSWORD: 'x', SESSION_SECRET: 's'.repeat(32), RUNNER_SECRET: 'r'.repeat(32) };
  it('defaults to the internal port on this machine', () => {
    expect(loadConfig({ ...env, INTERNAL_PORT: '4001' }).gatewayUrl).toBe('http://127.0.0.1:4001');
    expect(loadConfig({ ...env, GATEWAY_URL: 'http://app:3001/' }).gatewayUrl).toBe('http://app:3001');
  });
});
