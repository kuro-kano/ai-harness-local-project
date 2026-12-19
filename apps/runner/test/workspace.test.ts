import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RPC_ERROR } from '@harness/shared';
import { execProcess } from '../src/claude-cli.ts';
import type { ExecFn } from '../src/claude-cli.ts';
import { createWorkspace, ensureGitignore, scanWorkspace, workspacePath } from '../src/workspace.ts';
import { FETCH_PROGRAMS, HOSTILE_PROGRAMS, breakConfig, hostileWorkspace, partialClone } from './hostile.ts';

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
    expect(readFileSync(path.join(root, 'demo', '.gitignore'), 'utf8')).toBe('.harness/\nnode_modules/\n');
  });

  it('adopts an existing repository without git init, idempotently', async () => {
    const dir = path.join(root, 'existing');
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, '.gitignore'), 'dist');
    const exec = fakeGit();
    const first = await createWorkspace(root, 'existing', { exec, env: {} });
    const second = await createWorkspace(root, 'existing', { exec, env: {} });
    expect(first).toMatchObject({ created: false, gitInitialized: false });
    expect(second).toMatchObject({ created: false, gitInitialized: false });
    expect(exec).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('dist\n.harness/\n');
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
  let dir: string;
  const put = (file: string, content = 'x') => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  };
  /** Real git; HOME is empty, so no global config or excludes of this machine apply. */
  const deps = () => ({ exec: execProcess, env: { PATH: process.env.PATH, HOME: path.join(root, 'home') } });
  const scan = () => scanWorkspace(root, 'demo', deps());
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env: deps().env, stdio: 'pipe' });
  beforeEach(() => {
    dir = path.join(root, 'demo');
    mkdirSync(dir);
  });

  it('lists files in a fixed order, without .git, node_modules and .harness at any depth', async () => {
    for (const file of ['src/deep/b.ts', 'src/a.ts', 'B.md', 'a.md', 'ก.md', '.env.example']) put(file);
    for (const file of ['.git/HEAD', 'node_modules/x/i.js', '.harness/uploads/u', 'packages/p/node_modules/y/i.js', 'packages/p/.git']) put(file);
    mkdirSync(path.join(dir, 'empty'));
    expect(await scan()).toEqual({
      name: 'demo',
      files: ['.env.example', 'B.md', 'a.md', 'src/a.ts', 'src/deep/b.ts', 'ก.md'],
      truncated: false,
      treeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      claudeMd: null,
      claudeMdTruncated: false,
    });
  });

  it.each(['with git', 'without git'])('leaves out every folder that a command makes again, and keeps the ones that somebody can write (%s)', async (how) => {
    if (how === 'with git') git('init', '--quiet');
    const kept = ['build/a', 'dist/a', 'packages/p/vendor/a', 'target/a', 'venv.md'];
    for (const file of kept) put(file);
    for (const folder of ['.harness', 'node_modules', '.pnpm-store', '.venv', 'venv', '__pycache__', '.tox', '.next', '.nuxt', '.turbo', '.gradle', '.mypy_cache', '.pytest_cache', '.ruff_cache']) {
      put(`${folder}/x`);
      put(`packages/p/${folder}/x`);
    }
    expect((await scan()).files).toEqual(kept);
  });

  it('lists symlinks and never follows them, also when they loop or lead nowhere', async () => {
    put('src/a.ts');
    symlinkSync('/etc', path.join(dir, 'outside'));
    symlinkSync('..', path.join(dir, 'src', 'loop'));
    symlinkSync('gone', path.join(dir, 'broken'));
    expect((await scan()).files).toEqual(['broken', 'outside', 'src/a.ts', 'src/loop']);
  });

  it('returns the first 2,000 files and says that there are more', async () => {
    const name = (i: number) => `f${String(i).padStart(4, '0')}`;
    for (let i = 0; i < 2000; i++) put(name(i));
    const full = await scan();
    expect(full).toMatchObject({ truncated: false });
    expect(full.files).toHaveLength(2000);
    put(name(2000));
    const over = await scan();
    expect(over).toMatchObject({ truncated: true, files: full.files });
    // A change beyond the limit still counts.
    expect(over.treeHash).not.toBe(full.treeHash);
  });

  it('has a hash that follows the paths and not the content', async () => {
    put('a/b.ts');
    put('c.ts');
    const { treeHash } = await scan();
    put('c.ts', 'changed');
    expect((await scan()).treeHash).toBe(treeHash);
    renameSync(path.join(dir, 'c.ts'), path.join(dir, 'd.ts'));
    expect((await scan()).treeHash).not.toBe(treeHash);
    renameSync(path.join(dir, 'd.ts'), path.join(dir, 'c.ts'));
    expect((await scan()).treeHash).toBe(treeHash);
    put('e.ts');
    expect((await scan()).treeHash).not.toBe(treeHash);
    rmSync(path.join(dir, 'e.ts'));
    expect((await scan()).treeHash).toBe(treeHash);
  });

  // root may read every folder.
  it.skipIf(process.getuid?.() === 0)('leaves out a folder it may not read', async () => {
    put('a.ts');
    put('locked/b.ts');
    chmodSync(path.join(dir, 'locked'), 0);
    try {
      expect((await scan()).files).toEqual(['a.ts']);
    } finally {
      chmodSync(path.join(dir, 'locked'), 0o755);
    }
  });

  it('returns the CLAUDE.md of the root only', async () => {
    put('docs/CLAUDE.md', 'nested');
    expect((await scan()).claudeMd).toBeNull();
    put('CLAUDE.md', 'สวัสดี');
    expect(await scan()).toMatchObject({ claudeMd: 'สวัสดี', claudeMdTruncated: false });
    put('CLAUDE.md', '');
    expect((await scan()).claudeMd).toBe('');
  });

  it('cuts CLAUDE.md at 64 KB, and never inside a character', async () => {
    const limit = 64 * 1024;
    put('CLAUDE.md', 'a'.repeat(limit));
    expect(await scan()).toMatchObject({ claudeMd: 'a'.repeat(limit), claudeMdTruncated: false });
    put('CLAUDE.md', 'a'.repeat(limit + 1));
    expect(await scan()).toMatchObject({ claudeMd: 'a'.repeat(limit), claudeMdTruncated: true });
    // Thai letters take 3 bytes, so the limit falls inside one.
    put('CLAUDE.md', 'ก'.repeat(limit));
    expect(await scan()).toMatchObject({ claudeMd: 'ก'.repeat(Math.floor(limit / 3)), claudeMdTruncated: true });
  });

  it('ignores a CLAUDE.md that is not a regular file', async () => {
    const file = path.join(dir, 'CLAUDE.md');
    symlinkSync('/etc/passwd', file);
    expect(await scan()).toMatchObject({ claudeMd: null, claudeMdTruncated: false });
    rmSync(file);
    mkdirSync(file);
    expect((await scan()).claudeMd).toBeNull();
    rmSync(file, { recursive: true });
    // Reading a pipe would wait for a writer.
    execFileSync('mkfifo', [file]);
    expect((await scan()).claudeMd).toBeNull();
  });

  it('refuses a missing workspace, a symlink in its place and a bad name', async () => {
    symlinkSync('/etc', path.join(root, 'link'));
    for (const name of ['missing', 'link']) await expect(scanWorkspace(root, name, deps())).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    await expect(scanWorkspace(root, '../demo', deps())).rejects.toThrow('Invalid workspace name');
  });

  describe('in a git repository', () => {
    beforeEach(() => git('init', '--quiet'));

    it('leaves out what .gitignore, at any depth, and .git/info/exclude ignore', async () => {
      put('.gitignore', 'dist/\n.venv/\n*.log\n!keep.log\n');
      put('packages/p/.gitignore', 'build/\n');
      put('.git/info/exclude', 'secret.txt\n');
      for (const file of ['src/a.ts', 'dist/x.js', '.venv/bin/python', 'a.log', 'keep.log', 'packages/p/build/out.js', 'packages/p/src/i.ts', 'secret.txt']) put(file);
      // Never listed, even where .gitignore does not mention them.
      for (const file of ['node_modules/m/i.js', 'packages/p/node_modules/n/i.js', '.harness/uploads/u']) put(file);
      expect((await scan()).files).toEqual(['.gitignore', 'keep.log', 'packages/p/.gitignore', 'packages/p/src/i.ts', 'src/a.ts']);
    });

    it('lists tracked files even when ignored, and not those deleted since', async () => {
      put('.gitignore', 'dist/\n');
      put('dist/vendored.js');
      put('gone.ts');
      git('add', '--force', 'dist/vendored.js', 'gone.ts');
      rmSync(path.join(dir, 'gone.ts'));
      expect((await scan()).files).toEqual(['.gitignore', 'dist/vendored.js']);
    });

    it('keeps names exactly, and lists symlinks without following them', async () => {
      put('src/a b.ts');
      put('src/ก\nline.ts');
      symlinkSync('/etc', path.join(dir, 'outside'));
      expect((await scan()).files).toEqual(['outside', 'src/a b.ts', 'src/ก\nline.ts']);
    });

    it('has a hash of what it lists, so ignored files do not change it', async () => {
      put('.gitignore', 'dist/\n');
      put('src/a.ts');
      const { treeHash } = await scan();
      put('dist/new.js');
      expect((await scan()).treeHash).toBe(treeHash);
      put('src/b.ts');
      expect((await scan()).treeHash).not.toBe(treeHash);
    });

    it('never reads the repository of a folder above the workspace', async () => {
      rmSync(path.join(dir, '.git'), { recursive: true });
      execFileSync('git', ['-C', root, 'init', '--quiet'], { env: deps().env });
      writeFileSync(path.join(root, '.gitignore'), 'demo/ignored.txt\n');
      put('ignored.txt');
      // Not a repository itself: every file, as the walk finds it.
      expect((await scan()).files).toEqual(['ignored.txt']);
    });

    it('lists the untracked files of a repository with no commits', async () => {
      put('src/a.ts');
      put('README.md');
      expect(() => git('rev-parse', '--verify', 'HEAD')).toThrow();
      expect((await scan()).files).toEqual(['README.md', 'src/a.ts']);
    });

    it('reads a repository that belongs to another user (a bind mount under 1000:1000)', async () => {
      put('.gitignore', 'dist/\n');
      put('dist/x.js');
      put('a.ts');
      // Git's own hook for its ownership check: without safe.directory it refuses the repository.
      const other = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
      expect(() => execFileSync('git', ['-C', dir, 'ls-files'], { env: { ...deps().env, ...other }, stdio: 'pipe' })).toThrow(/dubious ownership/);
      // The runner's own GIT_* variables do not reach git, so it is set on the way.
      const exec: ExecFn = (file, args, options) => execProcess(file, args, { ...options, env: { ...options.env, ...other } });
      expect((await scanWorkspace(root, 'demo', { ...deps(), exec })).files).toEqual(['.gitignore', 'a.ts']);
    });

    it('walks the folder when git refuses the repository or is missing, never answering an empty list', async () => {
      put('.gitignore', 'dist/\n');
      put('dist/x.js');
      put('a.ts');
      const walked = ['.gitignore', 'a.ts', 'dist/x.js'];
      const missing: ExecFn = () => Promise.reject(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }));
      expect((await scanWorkspace(root, 'demo', { exec: missing, env: deps().env })).files).toEqual(walked);
      // The real refusal: a .git folder git does not take as a repository.
      rmSync(path.join(dir, '.git'), { recursive: true });
      mkdirSync(path.join(dir, '.git'));
      expect(() => git('ls-files')).toThrow(/not a git repository/);
      expect((await scan()).files).toEqual(walked);
    });

    it('walks the folder when .git is a gitdir file or a symlink, so another repository is never read', async () => {
      // Another repository with a file in its index that it does not check out.
      const other = path.join(root, 'other');
      mkdirSync(other);
      execFileSync('git', ['-C', other, 'init', '--quiet'], { env: deps().env });
      writeFileSync(path.join(other, 'other-secret.ts'), '');
      execFileSync('git', ['-C', other, 'add', 'other-secret.ts'], { env: deps().env });
      execFileSync('git', ['-C', other, 'update-index', '--skip-worktree', 'other-secret.ts'], { env: deps().env });
      writeFileSync(path.join(other, '.git', 'info', 'exclude'), 'a.ts\n');
      put('a.ts');
      rmSync(path.join(dir, '.git'), { recursive: true });

      writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(other, '.git')}\n`);
      // What git itself would list from there: the other index, with the other excludes.
      expect(git('ls-files', '--cached', '--others', '--exclude-standard').toString()).toBe('other-secret.ts\n');
      expect((await scan()).files).toEqual(['a.ts']);

      rmSync(path.join(dir, '.git'));
      symlinkSync(path.join(other, '.git'), path.join(dir, '.git'));
      expect((await scan()).files).toEqual(['a.ts']);
    });

    it('reads no system or global config', async () => {
      const home = deps().env.HOME;
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, 'global-ignore'), 'a.ts\n');
      writeFileSync(path.join(home, '.gitconfig'), `[core]\n\texcludesFile = ${path.join(home, 'global-ignore')}\n`);
      put('a.ts');
      expect(git('ls-files', '--others', '--exclude-standard').toString()).toBe('');
      expect((await scan()).files).toEqual(['a.ts']);
    });

    it.each(['HOME', 'XDG_CONFIG_HOME'])("follows the user's own ignore file, which git finds through %s", async (name) => {
      const config = path.join(root, 'config');
      const ignore = path.join(config, ...(name === 'HOME' ? ['.config'] : []), 'git', 'ignore');
      mkdirSync(path.dirname(ignore), { recursive: true });
      writeFileSync(ignore, 'a.ts\n');
      put('a.ts');
      put('b.ts');
      const env = { ...deps().env, [name]: config };
      expect((await scanWorkspace(root, 'demo', { exec: execProcess, env })).files).toEqual(['b.ts']);
    });

    it("gives git none of the runner's GIT_* variables", async () => {
      put('a.ts');
      const env = { ...deps().env, GIT_INDEX_FILE: '/nowhere/index', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: '/bin/evil', SECRET: 'x' };
      const seen: NodeJS.ProcessEnv[] = [];
      const exec: ExecFn = (file, args, options) => (seen.push(options.env), execProcess(file, args, options));
      expect((await scanWorkspace(root, 'demo', { exec, env })).files).toEqual(['a.ts']);
      expect(seen).toHaveLength(2);
      for (const got of seen) {
        expect(got).toEqual({
          ...deps().env,
          LANG: 'C.UTF-8',
          GIT_DIR: path.join(dir, '.git'),
          GIT_WORK_TREE: dir,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
        });
      }
    });

    it("stays in the workspace when the repository's config names another work tree", async () => {
      const other = path.join(root, 'other');
      mkdirSync(other);
      writeFileSync(path.join(other, 'secret-name.txt'), '');
      // As an agent could write it; `git config` itself would refuse to run with it.
      writeFileSync(path.join(dir, '.git', 'config'), `${readFileSync(path.join(dir, '.git', 'config'), 'utf8')}\tworktree = ${other}\n`);
      put('a.ts');
      expect((await scan()).files).toEqual(['a.ts']);
    });

    it('does not run the program a repository names as its fsmonitor', async () => {
      const marker = path.join(root, 'ran');
      const script = path.join(root, 'fsmonitor.sh');
      writeFileSync(script, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
      git('config', 'core.fsmonitor', script);
      put('a.ts');
      // Plain git runs it.
      git('ls-files', '--others');
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      expect((await scan()).files).toEqual(['a.ts']);
      expect(existsSync(marker)).toBe(false);
    });

    it('runs none of the programs that a hostile workspace names', async () => {
      const hostile = hostileWorkspace(root, dir);
      expect(hostile.control()).toEqual(HOSTILE_PROGRAMS);
      hostile.put('filtered.evil', 'new\n');
      const env = { ...deps().env, GIT_EXTERNAL_DIFF: hostile.envProgram };
      const scanned = async () => (await scanWorkspace(root, 'demo', { exec: execProcess, env })).files;
      const files = ['.gitattributes', 'filtered.evil', 'kept.txt', 'removed.txt', 'shown.conv'];
      expect(await scanned()).toEqual(files);
      rmSync(path.join(dir, 'removed.txt'));
      expect(await scanned()).toEqual(files.filter((file) => file !== 'removed.txt'));
      // Git refuses this one, so the folder is walked: the nested repository is in the list then.
      breakConfig(dir);
      expect(hostile.git(['ls-files']).stderr).toContain('bad config line');
      expect(await scanned()).toEqual(['.gitattributes', 'filtered.evil', 'kept.txt', 'nested/.gitattributes', 'nested/n.txt', 'shown.conv']);
      expect(hostile.ran()).toEqual([]);
    });

    it.each(FETCH_PROGRAMS)('does not fetch a folder that a partial clone does not have (%s)', async (how) => {
      const clone = partialClone(root, dir, how);
      // Plain git starts the program, with each of the two commands that the scan runs.
      for (const args of [['--cached', '--others', '--exclude-standard'], ['--deleted']]) {
        clone.git('-c', 'core.fsmonitor=false', 'ls-files', ...args);
        expect(clone.ran()).toBe(true);
        clone.clear();
      }
      expect((await scan()).files).toEqual(['README.md', 'src/a.ts']);
      expect(clone.ran()).toBe(false);
    });
  });
});
