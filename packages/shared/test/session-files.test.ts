import { describe, expect, it } from 'vitest';
import { reachesOtherSessions } from '@harness/shared/session-files';

const ME = '019b0000-0000-7000-8000-000000000001';
const OTHER = '019b0000-0000-7000-8000-000000000002';
const reaches = (toolName: string, input: Record<string, unknown>, blockedPath?: string, sessionsDir = '/sessions') =>
  reachesOtherSessions({ id: ME, toolName, input, blockedPath }, '/workspaces/demo', sessionsDir);

describe('reachesOtherSessions', () => {
  it.each<[string, Record<string, unknown>, string?]>([
    ['Read', { file_path: `/sessions/${OTHER}/projects/p/t.jsonl` }],
    ['Read', { file_path: `../../sessions/${OTHER}/t.jsonl` }],
    ['Read', { file_path: `/sessions/${ME}/../${OTHER}/t.jsonl` }],
    ['Read', { file_path: `/sessions/${ME}0/t.jsonl` }],
    ['Read', { file_path: 'link/t.jsonl' }, `/sessions/${OTHER}/t.jsonl`],
    ['Write', { file_path: '/sessions/new.txt' }],
    ['Edit', { file_path: `/sessions/${OTHER}/a` }],
    ['NotebookEdit', { notebook_path: `/sessions/${OTHER}/a.ipynb` }],
    ['Grep', { pattern: 'x', path: '/sessions' }],
    ['Grep', { pattern: 'x', path: '/' }],
    ['Glob', { pattern: '/sessions/**/*.jsonl' }],
    ['Glob', { pattern: '/**/*.jsonl' }],
    ['Glob', { pattern: '/s*/**' }],
    ['Glob', { pattern: '../../sessions/*' }],
    ['Glob', { pattern: `../${OTHER}/*`, path: `/sessions/${ME}` }],
    ['Bash', { command: 'cat link/t.jsonl' }, `/sessions/${OTHER}/t.jsonl`],
    ['Bash', { command: 'ls /sessions' }, '/sessions'],
    ['Bash', { command: `cd /sessions/${OTHER}/projects && cat *` }],
    ['Bash', { command: `cat /sessions/${ME}/a /sessions/${OTHER}/a` }],
    ['Bash', { command: `cd /sessions/planner-${OTHER}/projects && cat *` }],
    ['Bash', { command: `cat /sessions/PLANNER-${ME}/a` }],
    ['Read', { file_path: `/sessions/planner-${OTHER}/projects/t.jsonl` }],
    // The snapshots of every workspace.
    ['Read', { file_path: '/sessions/snapshots/demo/HEAD' }],
    ['Bash', { command: 'cd /sessions/snapshots/demo && git log' }],
    ['Bash', { command: 'rm -rf /sessions/snapshots' }],
    ['Bash', { command: 'GIT_DIR=/sessions/Snapshots/demo git show' }],
  ])('%s %j is refused (blockedPath %s)', (tool, input, blockedPath) => {
    expect(reaches(tool, input, blockedPath)).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string?]>([
    ['Read', { file_path: `/sessions/${ME}/.claude.json` }],
    ['Read', { file_path: '/workspaces/other/sessions/a.ts' }],
    ['Read', { file_path: '/sessions-old/a' }],
    ['Read', { file_path: '/etc/hosts' }],
    ['Grep', { pattern: '/sessions/', path: '/workspaces' }],
    ['Glob', { pattern: 'src/**/*.ts' }],
    ['Glob', { pattern: '/workspaces/other/*' }],
    ['Bash', { command: `cat /sessions/${ME}/a` }, `/sessions/${ME}/a`],
    ['Bash', { command: 'git commit -m "Add POST /sessions/:id/messages"' }],
    ['Bash', { command: 'curl localhost:8080/sessions/snapshots-of-today' }],
    ['Bash', { command: 'ls /' }, '/'],
    ['WebFetch', { url: `https://a.example/sessions/${OTHER}` }],
  ])('%s %j still gets its card (blockedPath %s)', (tool, input, blockedPath) => {
    expect(reaches(tool, input, blockedPath)).toBe(false);
  });

  it('uses the folder the runner names', () => {
    expect(reaches('Read', { file_path: `/repo/sessions/${OTHER}/a` }, undefined, '/repo/sessions/')).toBe(true);
    expect(reaches('Grep', { pattern: 'x', path: '/repo' }, undefined, '/repo/sessions/')).toBe(true);
    expect(reaches('Read', { file_path: '/sessions/a' }, undefined, '/repo/sessions/')).toBe(false);
  });
});
