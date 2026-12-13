import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RPC_ERROR } from '@harness/shared';
import { TOOL_RESULT_MAX_BYTES, readToolResult } from '../src/tool-results.ts';

const ME = '019b0000-0000-7000-8000-000000000001';
const OTHER = '019b0000-0000-7000-8000-000000000002';
const SDK = '60697a40-cff7-42b6-b0e5-2862ac9995c8';
const SDK2 = '60697a40-cff7-42b6-b0e5-2862ac9995c9';
const SDK3 = '60697a40-cff7-42b6-b0e5-2862ac9995ca';

let root: string;
let sessionsDir: string;
const folder = (id: string, sdkId = SDK) => path.join(sessionsDir, id, 'projects', '-workspaces-demo', sdkId, 'tool-results');
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harness-results-')));
  sessionsDir = path.join(root, 'sessions');
  for (const dir of [folder(ME), folder(ME, SDK2), folder(OTHER), path.join(root, 'workspaces', 'demo')]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(folder(ME), 'a.txt'), 'MINE ก\n');
  writeFileSync(path.join(folder(OTHER), 'a.txt'), 'SECRET');
  writeFileSync(path.join(sessionsDir, ME, 'projects', '-workspaces-demo', `${SDK}.jsonl`), 'TRANSCRIPT');
  writeFileSync(path.join(root, 'workspaces', 'demo', 'a.txt'), 'WORKSPACE');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const read = (file: string, id = ME) => readToolResult(sessionsDir, id, file);
const refused = (file: string, id = ME) => expect(read(file, id), `${id} ${file}`).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS, message: 'The session has no such saved tool output.' });

describe('readToolResult', () => {
  it("reads a file of the session's tool-results folders, also of an earlier SDK session", async () => {
    expect(await read(path.join(folder(ME), 'a.txt'))).toEqual({ text: 'MINE ก\n', bytes: 9, truncated: false });
    writeFileSync(path.join(folder(ME, SDK2), 'b.txt'), '');
    expect(await read(path.join(folder(ME, SDK2), 'b.txt'))).toEqual({ text: '', bytes: 0, truncated: false });
  });

  it("refuses another session's tool results, however the path is written", async () => {
    await refused(path.join(folder(OTHER), 'a.txt'));
    await refused(`${folder(ME)}/../../../../../${OTHER}/projects/-workspaces-demo/${SDK}/tool-results/a.txt`);
    for (const id of [`${ME}/../${OTHER}`, `../sessions/${OTHER}`, `${OTHER}/`, 'planner', '..', '.', '']) await refused(path.join(folder(OTHER), 'a.txt'), id);
  });

  it('reads the names that Claude Code gives its files, and no others', async () => {
    const write = (name: string) => writeFileSync(path.join(folder(ME), name), 'x');
    // A command, a call, a structured result, an MCP tool, a call of a local model.
    for (const name of ['by5yirje9.txt', 'toolu_01AbC-9.txt', 'toolu_01AbC.json', 'mcp-docs-search-1765600000000-a1b2c3.txt', 'call_x.y.txt']) {
      write(name);
      expect(await read(path.join(folder(ME), name)), name).toMatchObject({ text: 'x' });
    }
    for (const name of ['.hidden.txt', 'a', 'a.html', 'a.txt.html', 'a.jsonl', 'a b.txt', 'a\nb.txt', 'a.txt\n', 'ก.txt', '%2e.txt', '.txt']) {
      write(name);
      await refused(path.join(folder(ME), name));
    }
    // Nor in a folder that is not named like an SDK session.
    const odd = folder(ME, 'not-a-session');
    mkdirSync(odd, { recursive: true });
    writeFileSync(path.join(odd, 'a.txt'), 'x');
    await refused(path.join(odd, 'a.txt'));
  });

  it('refuses everything else, like a file that does not exist: the transcript, the workspace, the container, a folder, a relative path', async () => {
    const own = path.join(sessionsDir, ME);
    writeFileSync(path.join(own, 'projects', 'tool-results'), 'x');
    mkdirSync(path.join(folder(ME), 'deep'));
    writeFileSync(path.join(folder(ME), 'deep', 'a.txt'), 'x');
    mkdirSync(path.join(own, 'tool-results'));
    writeFileSync(path.join(own, 'tool-results', 'a.txt'), 'x');
    for (const file of [
      path.join(folder(ME), 'missing.txt'),
      path.join(own, 'projects', '-workspaces-demo', `${SDK}.jsonl`),
      `${folder(ME)}/../../${SDK}.jsonl`,
      path.join(root, 'workspaces', 'demo', 'a.txt'),
      '/etc/hostname',
      '/proc/self/environ',
      folder(ME),
      path.join(folder(ME), 'deep', 'a.txt'),
      path.join(own, 'tool-results', 'a.txt'),
      path.join(own, 'projects', 'tool-results'),
      path.relative(process.cwd(), path.join(folder(ME), 'a.txt')),
      '',
    ])
      await refused(file);
  });

  it('follows no link out of its folders, at any level, and reads no pipe', async () => {
    const project = path.join(sessionsDir, ME, 'projects', '-workspaces-demo');
    symlinkSync(path.join(folder(OTHER), 'a.txt'), path.join(folder(ME), 'link.txt'));
    symlinkSync('/etc/hostname', path.join(folder(ME), 'host.txt'));
    symlinkSync(path.join(project, `${SDK}.jsonl`), path.join(folder(ME), 'transcript.txt'));
    execFileSync('mkfifo', [path.join(folder(ME), 'pipe.txt')]);
    for (const name of ['link.txt', 'host.txt', 'transcript.txt', 'pipe.txt']) await refused(path.join(folder(ME), name));
    // A tool-results folder, the folder of an SDK session and that of a workspace.
    mkdirSync(path.join(project, SDK3));
    symlinkSync(folder(OTHER), path.join(project, SDK3, 'tool-results'));
    await refused(path.join(folder(ME, SDK3), 'a.txt'));
    rmSync(path.join(project, SDK3), { recursive: true });
    symlinkSync(path.dirname(folder(OTHER)), path.join(project, SDK3));
    await refused(path.join(folder(ME, SDK3), 'a.txt'));
    symlinkSync(path.join(sessionsDir, OTHER, 'projects', '-workspaces-demo'), path.join(sessionsDir, ME, 'projects', '-linked'));
    await refused(path.join(sessionsDir, ME, 'projects', '-linked', SDK, 'tool-results', 'a.txt'));
  });

  it("refuses a session whose folder is itself a link to another one's", async () => {
    renameSync(path.join(sessionsDir, ME), path.join(root, 'moved'));
    symlinkSync(path.join(sessionsDir, OTHER), path.join(sessionsDir, ME));
    await refused(path.join(folder(ME), 'a.txt'));
    await refused(path.join(folder(OTHER), 'a.txt'));
  });

  it('a link between its own saved files opens the file it leads to', async () => {
    symlinkSync(path.join(folder(ME), 'a.txt'), path.join(folder(ME, SDK2), 'same.txt'));
    expect(await read(path.join(folder(ME, SDK2), 'same.txt'))).toMatchObject({ text: 'MINE ก\n' });
  });

  it('works when the sessions folder is itself reached through a link', async () => {
    const linked = path.join(root, 'linked');
    symlinkSync(sessionsDir, linked);
    expect(await readToolResult(linked, ME, path.join(linked, path.relative(sessionsDir, folder(ME)), 'a.txt'))).toMatchObject({ text: 'MINE ก\n' });
  });

  it('cuts a long file at the limit, between two characters, and says how long it is', async () => {
    const file = path.join(folder(ME), 'long.txt');
    writeFileSync(file, 'x'.repeat(TOOL_RESULT_MAX_BYTES));
    expect(await read(file)).toMatchObject({ bytes: TOOL_RESULT_MAX_BYTES, truncated: false });
    writeFileSync(file, `${'x'.repeat(TOOL_RESULT_MAX_BYTES - 1)}ก and more`);
    const { text, bytes, truncated } = await read(file);
    expect([text.length, text.at(-1), bytes, truncated]).toEqual([TOOL_RESULT_MAX_BYTES - 1, 'x', TOOL_RESULT_MAX_BYTES + 11, true]);
  });
});
