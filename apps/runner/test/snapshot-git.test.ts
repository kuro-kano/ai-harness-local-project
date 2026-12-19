import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareRepo, snapshotGit } from '../src/snapshot-git.ts';
import type { SnapshotRepo } from '../src/snapshot-git.ts';
import { HOSTILE_PROGRAMS, breakConfig, hostileWorkspace } from './hostile.ts';

let root: string;
let repo: SnapshotRepo;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'runner-snapshot-git-'));
  repo = { gitDir: path.join(root, 'sessions', 'snapshots', 'demo'), workTree: path.join(root, 'demo'), searchPath: process.env.PATH };
  mkdirSync(repo.workTree);
  await prepareRepo(repo);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const run = async (args: string[], input?: string) => (await snapshotGit(repo, args, { input })).toString('utf8');

describe('snapshotGit', () => {
  it('starts git with an environment of its own', async () => {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'git'), '#!/bin/sh\n/usr/bin/env\n', { mode: 0o755 });
    for (const [name, value] of Object.entries({ GIT_EXTERNAL_DIFF: '/bin/evil', GIT_DIR: '/elsewhere', GIT_CONFIG_COUNT: '1', GIT_SSH_COMMAND: 'evil', HOME: '/home/agent', CLAUDE_CODE_OAUTH_TOKEN: 'secret' })) {
      vi.stubEnv(name, value);
    }
    const seen = (await snapshotGit({ ...repo, searchPath: bin }, ['version'])).toString('utf8').trim().split('\n');
    // What the shell of the fake adds by itself.
    const own = seen.filter((line) => !/^(PWD|OLDPWD|SHLVL|_)=/.test(line)).sort();
    expect(own).toEqual(
      [
        `PATH=${bin}`,
        `HOME=${repo.gitDir}`,
        'LANG=C.UTF-8',
        `GIT_DIR=${repo.gitDir}`,
        `GIT_WORK_TREE=${repo.workTree}`,
        'GIT_CONFIG_NOSYSTEM=1',
        'GIT_CONFIG_GLOBAL=/dev/null',
        'GIT_ATTR_NOSYSTEM=1',
        'GIT_NO_LAZY_FETCH=1',
        'GIT_ALLOW_PROTOCOL=',
        'GIT_TERMINAL_PROMPT=0',
        'GIT_AUTHOR_NAME=harness',
        'GIT_AUTHOR_EMAIL=harness@localhost',
        'GIT_COMMITTER_NAME=harness',
        'GIT_COMMITTER_EMAIL=harness@localhost',
      ].sort(),
    );
  });

  it('runs nothing that the workspace names, also in the commands the snapshots do not use', async () => {
    const hostile = hostileWorkspace(root, repo.workTree);
    expect(hostile.control()).toEqual(HOSTILE_PROGRAMS);
    vi.stubEnv('GIT_EXTERNAL_DIFF', hostile.envProgram);

    const files = ['filtered.evil', 'shown.conv', 'kept.txt', 'removed.txt', '.gitattributes'];
    await run(['update-index', '--add', '-z', '--stdin'], files.join('\0'));
    const before = (await run(['write-tree'])).trim();
    // The same length, so that git has to read them.
    hostile.put('filtered.evil', 'new\n');
    hostile.put('shown.conv', 'new\n');
    expect(await run(['status', '--short'])).toContain('AM filtered.evil');
    expect(await run(['diff'])).toContain('+new');
    await run(['update-index', '--add', '-z', '--stdin'], files.join('\0'));
    const after = (await run(['write-tree'])).trim();
    expect(await run(['diff', before, after])).toContain('+new');
    await run(['read-tree', before]);
    await run(['checkout-index', '--force', '--all']);
    await run(['update-ref', 'refs/snapshots/1', await run(['commit-tree', before], 'x').then((id) => id.trim())]);
    await expect(run(['cat-file', '-p', '1234567890123456789012345678901234567890'])).rejects.toThrow('cat-file failed');
    expect(hostile.ran()).toEqual([]);
  });

  it('would run the filter of a repository inside the workspace, once git records it', async () => {
    // Why the snapshots list the files themselves and never call `git add -A` (snapshots.ts).
    const hostile = hostileWorkspace(root, repo.workTree);
    expect(hostile.control()).toEqual(HOSTILE_PROGRAMS);
    const plain = { GIT_DIR: repo.gitDir, GIT_WORK_TREE: repo.workTree };
    expect(hostile.git(['add', '-A'], { env: plain }).status).toBe(0);
    expect(hostile.git(['ls-files', '--stage', 'nested'], { env: plain }).stdout).toMatch(/^160000 /);
    hostile.git(['status'], { env: plain });
    expect(hostile.ran()).toEqual(['nested-clean', 'nested-fsmonitor']);
    hostile.clear();
    // With its settings the helper does not go in there even then.
    await run(['status']);
    await run(['diff']);
    expect(hostile.ran()).toEqual([]);
  });

  it("never reads the workspace's .git", async () => {
    const hostile = hostileWorkspace(root, repo.workTree);
    breakConfig(repo.workTree);
    const plain = hostile.git(['ls-files']);
    expect(plain.status).toBe(128);
    expect(plain.stderr).toContain('bad config line');
    expect((await run(['ls-files', '--others', '--exclude-standard'])).split('\n')).toContain('kept.txt');
  });

  it("reads no ignore file of the runner's home", async () => {
    const home = path.join(root, 'home', '.config', 'git');
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'ignore'), '*\n');
    vi.stubEnv('HOME', path.join(root, 'home'));
    writeFileSync(path.join(repo.workTree, 'a.txt'), 'a');
    expect(await run(['ls-files', '--others', '--exclude-standard'])).toBe('a.txt\n');
  });

  it('says what git said when it fails, and when there is no git', async () => {
    await expect(run(['cat-file', '-p', 'nothing'])).rejects.toThrow(/git cat-file failed \(128\): fatal: Not a valid object name nothing/);
    await expect(snapshotGit({ ...repo, searchPath: root }, ['version'])).rejects.toThrow('ENOENT');
  });

  it.each([
    ['ends', ''],
    ['does not end by itself', "trap '' TERM\n"],
  ])('answers only when a git that it stopped is gone (%s)', async (_, trap) => {
    const bin = path.join(root, 'bin');
    const pid = path.join(root, 'pid');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${trap}echo $$ > '${pid}'\nexec /bin/sleep 60\n`);
    chmodSync(path.join(bin, 'git'), 0o755);
    const controller = new AbortController();
    const running = snapshotGit({ ...repo, searchPath: bin }, ['version'], { signal: controller.signal });
    const id = await vi.waitFor(() => {
      const text = readFileSync(pid, 'utf8');
      expect(text).toMatch(/^\d+\n$/);
      return Number(text);
    });
    expect(() => process.kill(id, 0)).not.toThrow();
    controller.abort(new Error('too slow'));
    await expect(running).rejects.toThrow('too slow');
    expect(() => process.kill(id, 0)).toThrow('ESRCH');
    // And one that comes too late does not start at all.
    await expect(snapshotGit(repo, ['version'], { signal: controller.signal })).rejects.toThrow('too slow');
  });
});
