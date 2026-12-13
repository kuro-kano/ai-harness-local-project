import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { OTHER_SESSIONS_REFUSAL, harnessRefusal, outsideRefusal } from '@harness/shared';
import { realOf, sessionGuard } from '../src/session-guard.ts';

const ME = '019b0000-0000-7000-8000-000000000001';
const OTHER = '019b0000-0000-7000-8000-000000000002';

let root: string;
let sessionsDir: string;
let cwd: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harness-guard-')));
  sessionsDir = path.join(root, 'sessions');
  cwd = path.join(root, 'workspaces', 'demo');
  for (const dir of [cwd, path.join(root, 'home'), path.join(sessionsDir, ME), path.join(sessionsDir, OTHER)]) mkdirSync(dir, { recursive: true });
  for (const id of [ME, OTHER]) writeFileSync(path.join(sessionsDir, id, 'a.txt'), id);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const guard = async (tool_name: string, tool_input: Record<string, unknown>, { dir = sessionsDir, workspace = cwd, from = cwd }: { dir?: string; workspace?: string; from?: string } = {}) => {
  const input: PreToolUseHookInput = { hook_event_name: 'PreToolUse', session_id: 's', transcript_path: 't', cwd: from, tool_name, tool_input, tool_use_id: 'toolu_1' };
  const hook = sessionGuard({ id: ME, sessionsDir: dir, home: path.join(root, 'home'), workspace });
  return hook(input, 'toolu_1', { signal: new AbortController().signal });
};
const refusedWith = (permissionDecisionReason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } });
const REFUSED = refusedWith(OTHER_SESSIONS_REFUSAL);

describe("sessionGuard: other sessions' folders", () => {
  const check = (tool: string, input: Record<string, unknown>, dir = sessionsDir) => guard(tool, input, { dir });

  it("refuses another session's folder by its path, however it is written", async () => {
    const file = path.join(sessionsDir, OTHER, 'a.txt');
    for (const file_path of [file, `../../sessions/${OTHER}/a.txt`, `  ${file}`, `~/../sessions/${OTHER}/a.txt`, `${sessionsDir}/${ME}/../${OTHER}/a.txt`]) {
      expect(await check('Read', { file_path }), file_path).toEqual(REFUSED);
    }
    expect(await check('Bash', { command: `cat ${file}` })).toEqual(REFUSED);
    expect(await check('Grep', { pattern: 'x', path: root })).toEqual(REFUSED);
  });

  it('follows links: to a folder, through a missing file, and one that leads to another', async () => {
    symlinkSync(path.join(sessionsDir, OTHER), path.join(cwd, 'link'));
    symlinkSync(path.join(sessionsDir, OTHER, 'new.txt'), path.join(cwd, 'dangling.txt'));
    symlinkSync('dangling.txt', path.join(cwd, 'twice.txt'));
    symlinkSync(root, path.join(cwd, 'above'));
    expect(await check('Read', { file_path: 'link/a.txt' })).toEqual(REFUSED);
    expect(await check('Write', { file_path: 'link/deep/new.txt', content: 'x' })).toEqual(REFUSED);
    expect(await check('Write', { file_path: 'dangling.txt', content: 'x' })).toEqual(REFUSED);
    expect(await check('Write', { file_path: 'twice.txt', content: 'x' })).toEqual(REFUSED);
    expect(await check('Grep', { pattern: 'x', path: 'above' })).toEqual(REFUSED);
    expect(await check('Glob', { pattern: 'link/*' })).toEqual(REFUSED);
  });

  it('works when the sessions folder is itself reached through a link', async () => {
    const linked = path.join(root, 'linked-sessions');
    symlinkSync(sessionsDir, linked);
    expect(await check('Read', { file_path: path.join(sessionsDir, OTHER, 'a.txt') }, linked)).toEqual(REFUSED);
    expect(await check('Read', { file_path: path.join(sessionsDir, ME, 'a.txt') }, linked)).toEqual({});
  });

  it("decides nothing about the session's own folder, the workspace and other tools", async () => {
    symlinkSync(path.join(sessionsDir, ME), path.join(cwd, 'mine'));
    for (const file_path of [path.join(sessionsDir, ME, 'a.txt'), 'mine/a.txt', 'new/deep.txt']) {
      expect(await check('Read', { file_path }), file_path).toEqual({});
    }
    expect(await check('Bash', { command: 'npm test' })).toEqual({});
    expect(await check('WebFetch', { url: 'https://example.com/sessions' })).toEqual({});
    expect(await check('Grep', { pattern: 'x' })).toEqual({});
  });

  it('refuses a path that cannot be checked', async () => {
    symlinkSync('loop', path.join(cwd, 'loop'));
    expect(await check('Read', { file_path: 'loop' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('could not be checked') } });
    await expect(realOf(path.join(cwd, 'loop'))).rejects.toThrow('too many symbolic links');
  });
});

describe('sessionGuard: Bash, which it sees only as text', () => {
  it("refuses a command that has another session's folder in full, its own is free", async () => {
    for (const command of [`cat ${sessionsDir}/${OTHER}/a.txt`, `cd ${sessionsDir}/${OTHER} && cat *`, `cat "${sessionsDir}/planner-${OTHER}/a.txt"`]) {
      expect(await guard('Bash', { command }), command).toEqual(REFUSED);
    }
    expect(await guard('Bash', { command: `cat ${sessionsDir}/${ME}/a.txt` })).toEqual({});
  });

  /** DESIGN.md "Security": open until P5's sandbox. When one of these is refused, that table is out of date. */
  it.each([
    ['a glob', () => `cat ${sessionsDir}/*/a.txt`],
    ['a part of the id', () => `cat ${sessionsDir}/${OTHER.slice(0, 8)}*/a.txt`],
    ['a variable', () => `D=${sessionsDir}; cat $D/${OTHER}/a.txt`],
    ['cd into the folder above', () => `cd ${sessionsDir} && cat ${OTHER}/a.txt`],
    ['another way to write the path', () => `cat ${sessionsDir}//${OTHER}/a.txt`],
    ["the session's own folder in the environment", () => 'cat "$CLAUDE_CONFIG_DIR"/../*/a.txt'],
    ['a search from above', () => `grep -r x ${sessionsDir}`],
  ])('does not see through %s', async (_how, command) => {
    expect(await guard('Bash', { command: command() })).toEqual({});
  });
});

describe("sessionGuard: what the agent gets is recognised as the harness's refusal", () => {
  it('also after the words Claude Code puts before it, and nothing else is', () => {
    expect(harnessRefusal(`PreToolUse:Bash hook error: ${OTHER_SESSIONS_REFUSAL}`)).toBe(OTHER_SESSIONS_REFUSAL);
    expect(harnessRefusal(`PreToolUse:mcp__x__y hook error: ${outsideRefusal('/w')}`)).toBe(outsideRefusal('/w'));
    expect(harnessRefusal(OTHER_SESSIONS_REFUSAL)).toBe(OTHER_SESSIONS_REFUSAL);
    for (const output of ['', 'Exit code 1\nPreToolUse:Bash hook error: x', `I read: ${OTHER_SESSIONS_REFUSAL}`, 'PostToolUse:Bash hook error: x']) expect(harnessRefusal(output), output).toBeNull();
  });
});

describe('sessionGuard: only the own workspace', () => {
  const check = (tool: string, input: Record<string, unknown>, from = cwd) => guard(tool, input, { from });
  let other: string;
  beforeEach(() => {
    other = path.join(root, 'workspaces', 'other');
    mkdirSync(other);
    writeFileSync(path.join(other, 'a.txt'), 'NEIGHBOUR');
  });

  it('refuses every file tool a path in another workspace, however it is written, and the rest of the container', async () => {
    const OUTSIDE = refusedWith(outsideRefusal(cwd));
    symlinkSync(other, path.join(cwd, 'link'));
    symlinkSync(path.join(other, 'new.txt'), path.join(cwd, 'dangling.txt'));
    const file = path.join(other, 'a.txt');
    for (const file_path of [file, '../other/a.txt', `${cwd}/../other/a.txt`, 'link/a.txt', `  ${file}`, '~/notes.txt', '/etc/hostname', `${cwd}-old/a.txt`, path.join(root, 'workspaces')]) {
      expect(await check('Read', { file_path }), file_path).toEqual(OUTSIDE);
    }
    for (const file_path of [path.join(other, 'new.txt'), 'link/deep/new.txt', 'dangling.txt']) {
      expect(await check('Write', { file_path, content: 'x' }), file_path).toEqual(OUTSIDE);
      expect(await check('Edit', { file_path, old_string: '', new_string: 'x' }), file_path).toEqual(OUTSIDE);
      expect(await check('NotebookEdit', { notebook_path: file_path, new_source: 'x' }), file_path).toEqual(OUTSIDE);
    }
    for (const dir of [other, '../other', 'link', '..']) expect(await check('Grep', { pattern: 'x', path: dir }), dir).toEqual(OUTSIDE);
    for (const pattern of [`${other}/*`, '../other/*', 'link/*', '../*/a.txt', '~/*']) expect(await check('Glob', { pattern }), pattern).toEqual(OUTSIDE);
    expect(await check('Glob', { pattern: '*', path: other })).toEqual(OUTSIDE);
    // Without a path a search starts in the folder a Bash `cd` may have left the session in.
    expect(await check('Grep', { pattern: 'x' }, other)).toEqual(OUTSIDE);
    expect(await check('Glob', { pattern: '*' }, other)).toEqual(OUTSIDE);
  });

  it('decides nothing about the workspace, attachments, the own folder and tools without a path', async () => {
    mkdirSync(path.join(cwd, '.harness', 'uploads'), { recursive: true });
    const own = path.join(sessionsDir, ME);
    const inside = ['a.txt', 'new/deep.txt', cwd, path.join(cwd, '.harness', 'uploads', 'shot.png'), path.join(own, 'plans', 'plan.md'), path.join(own, 'projects', 'p', 'tool-results', 'b.txt')];
    for (const file_path of inside) {
      expect(await check('Read', { file_path }), file_path).toEqual({});
      expect(await check('Write', { file_path, content: 'x' }), file_path).toEqual({});
    }
    for (const call of [{ pattern: 'x' }, { pattern: 'x', path: own }, { pattern: 'x', path: '.harness' }]) expect(await check('Grep', call)).toEqual({});
    for (const pattern of ['**/*.ts', `${cwd}/src/*`, '.harness/uploads/*']) expect(await check('Glob', { pattern }), pattern).toEqual({});
    expect(await check('Bash', { command: `cat ${other}/a.txt` })).toEqual({});
    expect(await check('WebFetch', { url: 'https://example.com/etc/hostname' })).toEqual({});
  });

  it("says that another session's folder is another session's, and works when the workspace is reached through a link", async () => {
    expect(await check('Read', { file_path: path.join(sessionsDir, OTHER, 'a.txt') })).toEqual(REFUSED);
    const linked = path.join(root, 'linked');
    symlinkSync(cwd, linked);
    expect(await guard('Read', { file_path: path.join(cwd, 'a.txt') }, { workspace: linked })).toEqual({});
    expect(await guard('Read', { file_path: path.join(linked, 'a.txt') }, { workspace: cwd })).toEqual({});
  });
});
