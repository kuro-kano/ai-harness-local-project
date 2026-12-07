import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecFn } from '../src/claude-cli.ts';
import { createWorkspace, ensureGitignore, scanWorkspace, workspacePath } from '../src/workspace.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'runner-ws-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Stands in for `git init`: makes the .git folder, runs nothing. */
const fakeGit = () =>
  vi.fn<ExecFn>(async (file, args) => {
    expect(file).toBe('git');
    const dir = args[args.length - 1] as string;
    mkdirSync(path.join(dir, '.git'));
    return { stdout: '', stderr: '', exitCode: 0 };
  });

describe('workspacePath', () => {
  it('stays a direct child of the root', () => {
    expect(workspacePath(root, 'demo')).toBe(path.join(root, 'demo'));
    for (const bad of ['..', '../x', 'a/b', '/etc', '.git', 'A', '']) expect(() => workspacePath(root, bad), bad).toThrow();
  });
});

describe('createWorkspace', () => {
  it('creates the folder, runs git init and ignores .harness/', async () => {
    const exec = fakeGit();
    const result = await createWorkspace(root, 'demo', { exec, env: {} });
    expect(result).toEqual({ name: 'demo', path: path.join(root, 'demo'), created: true, gitInitialized: true });
    expect(exec).toHaveBeenCalledWith('git', ['init', '--quiet', path.join(root, 'demo')], { env: {}, timeoutMs: 15_000 });
    expect(readFileSync(path.join(root, 'demo', '.gitignore'), 'utf8')).toBe('.harness/\n');
  });

  it('adopts an existing repository without git init, idempotently', async () => {
    const dir = path.join(root, 'existing');
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, '.gitignore'), 'node_modules');
    const exec = fakeGit();
    const first = await createWorkspace(root, 'existing', { exec, env: {} });
    const second = await createWorkspace(root, 'existing', { exec, env: {} });
    expect(first).toMatchObject({ created: false, gitInitialized: false });
    expect(second).toMatchObject({ created: false, gitInitialized: false });
    expect(exec).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n.harness/\n');
  });

  it('refuses a symlink or a file in place of the folder', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'runner-outside-'));
    try {
      symlinkSync(outside, path.join(root, 'link'));
      writeFileSync(path.join(root, 'file'), 'x');
      const exec = fakeGit();
      await expect(createWorkspace(root, 'link', { exec, env: {} })).rejects.toThrow('not a folder');
      await expect(createWorkspace(root, 'file', { exec, env: {} })).rejects.toThrow('not a folder');
      expect(exec).not.toHaveBeenCalled();
      expect(existsSync(path.join(outside, '.gitignore'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports a failed git init', async () => {
    const exec = vi.fn<ExecFn>(async () => ({ stdout: '', stderr: 'fatal: nope', exitCode: 128 }));
    await expect(createWorkspace(root, 'demo', { exec, env: {} })).rejects.toThrow('git init failed: fatal: nope');
  });
});

describe('ensureGitignore', () => {
  it('accepts the usual spellings and leaves the file alone', async () => {
    for (const line of ['.harness', '.harness/', '/.harness', '/.harness/']) {
      const file = path.join(root, `gi-${line.replaceAll('/', '_')}`);
      writeFileSync(file, `dist\n${line}\n`);
      await ensureGitignore(file);
      expect(readFileSync(file, 'utf8')).toBe(`dist\n${line}\n`);
    }
  });

  it('refuses a .gitignore that is a symlink', async () => {
    const target = path.join(root, 'target');
    writeFileSync(target, '');
    symlinkSync(target, path.join(root, '.gitignore'));
    await expect(ensureGitignore(path.join(root, '.gitignore'))).rejects.toThrow('not a regular file');
    expect(readFileSync(target, 'utf8')).toBe('');
  });
});

describe('scanWorkspace', () => {
  it('lists files without following symlinks and returns CLAUDE.md', async () => {
    const dir = path.join(root, 'demo');
    for (const sub of ['src/deep', '.git', 'node_modules/x', '.harness']) mkdirSync(path.join(dir, sub), { recursive: true });
    for (const file of ['src/deep/b.ts', 'src/a.ts', '.git/HEAD', 'node_modules/x/i.js', '.harness/u', 'CLAUDE.md']) {
      writeFileSync(path.join(dir, file), 'สวัสดี');
    }
    symlinkSync('/etc', path.join(dir, 'link'));
    const scan = await scanWorkspace(root, 'demo');
    expect(scan).toMatchObject({ name: 'demo', truncated: false, claudeMd: 'สวัสดี', claudeMdTruncated: false });
    expect(scan.files).toEqual(['CLAUDE.md', 'link', 'src/a.ts', 'src/deep/b.ts']);

    writeFileSync(path.join(dir, 'src/a.ts'), 'changed');
    expect((await scanWorkspace(root, 'demo')).treeHash).toBe(scan.treeHash);
  });

  it('ignores a CLAUDE.md that is a symlink, and refuses a missing workspace', async () => {
    mkdirSync(path.join(root, 'demo'));
    symlinkSync('/etc/passwd', path.join(root, 'demo', 'CLAUDE.md'));
    expect(await scanWorkspace(root, 'demo')).toMatchObject({ claudeMd: null, claudeMdTruncated: false });
    await expect(scanWorkspace(root, 'missing')).rejects.toThrow('not a workspace folder');
  });
});
