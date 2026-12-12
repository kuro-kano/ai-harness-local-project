import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { OTHER_SESSIONS_REFUSAL } from '@harness/shared/session-files';
import { otherSessionsGuard, realOf } from '../src/session-guard.ts';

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

const check = async (tool_name: string, tool_input: Record<string, unknown>, dir = sessionsDir) => {
  const input: PreToolUseHookInput = { hook_event_name: 'PreToolUse', session_id: 's', transcript_path: 't', cwd, tool_name, tool_input, tool_use_id: 'toolu_1' };
  return otherSessionsGuard(ME, dir, path.join(root, 'home'))(input, 'toolu_1', { signal: new AbortController().signal });
};
const REFUSED = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: OTHER_SESSIONS_REFUSAL } };

describe('otherSessionsGuard', () => {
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

  it("decides nothing about the session's own folder, the workspace, other files and other tools", async () => {
    symlinkSync(path.join(sessionsDir, ME), path.join(cwd, 'mine'));
    for (const file_path of [path.join(sessionsDir, ME, 'a.txt'), 'mine/a.txt', 'new/deep.txt', '/etc/hostname', '~/notes.txt']) {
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
