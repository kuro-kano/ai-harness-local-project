import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RPC_ERROR } from '@harness/shared';
import { snapshotGit } from '../src/snapshot-git.ts';
import { SnapshotService } from '../src/snapshots.ts';
import type { SnapshotServiceDeps } from '../src/snapshots.ts';
import { FETCH_PROGRAMS, HOSTILE_PROGRAMS, breakConfig, hostileWorkspace, partialClone } from './hostile.ts';

const log = pino({ level: 'silent' });
const ME = '019b0000-0000-7000-8000-000000000001';

let root: string;
let dir: string;
let gitDir: string;
let service: SnapshotService;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'runner-snapshots-'));
  dir = path.join(root, 'workspaces', 'demo');
  gitDir = path.join(root, 'sessions', 'snapshots', 'demo');
  mkdirSync(dir, { recursive: true });
  service = create();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const create = (deps: Partial<SnapshotServiceDeps> = {}) =>
  new SnapshotService({ workspacesDir: path.join(root, 'workspaces'), sessionsDir: path.join(root, 'sessions'), env: process.env, log, ...deps });

const at = (file: string) => path.join(dir, file);
const put = (file: string, content: string | Buffer = 'x') => {
  mkdirSync(path.dirname(at(file)), { recursive: true });
  writeFileSync(at(file), content);
};
const read = (file: string) => readFileSync(at(file), 'utf8');
const gone = (file: string) => rmSync(at(file), { recursive: true });

const take = async (from = service) => (await from.take('demo', ME)).id;
const changes = async (id: string) => Object.fromEntries((await service.compare('demo', id)).changes.map((c) => [c.path, c.change]));
const restore = (id: string, ...paths: string[]) => service.restore('demo', id, paths);
const names = async (from = service) => (await from.list('demo')).map((s) => s.id);

/** Git on the harness's folder, to look at what is stored. */
const git = async (...args: string[]) => (await snapshotGit({ gitDir, workTree: dir, searchPath: process.env.PATH }, args)).toString('utf8');
const filesIn = async (id: string) => (await git('ls-tree', '-r', '-z', '--name-only', `refs/snapshots/${id}`)).split('\0').filter(Boolean);

/** A git that does something else first when `command` is among its arguments. */
function gitThat(command: string, body: string): NodeJS.ProcessEnv {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = ${command} ]; then\n${body}\n  fi\ndone\nexec ${real} "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}` };
}

describe('a snapshot and what changed since', () => {
  it('brings back deleted and changed files, and takes away added ones', async () => {
    put('src/a.ts', 'one');
    put('src/b.ts', 'one');
    put('README.md', 'kept');
    const id = await take();
    gone('src');
    put('src/b.ts', 'two');
    put('new/deep/c.ts', 'new');
    expect(await service.compare('demo', id)).toEqual({
      changes: [
        { path: 'src/a.ts', change: 'deleted' },
        { path: 'src/b.ts', change: 'changed' },
        { path: 'new/deep/c.ts', change: 'added' },
      ],
      total: { deleted: 1, changed: 1, added: 1 },
    });

    // Only what is asked for.
    expect(await restore(id, 'src/a.ts')).toMatchObject({ restored: 1, failed: [], savedAs: expect.any(String) });
    expect([read('src/a.ts'), read('src/b.ts'), read('new/deep/c.ts')]).toEqual(['one', 'two', 'new']);
    expect(await restore(id, 'src/b.ts', 'new/deep/c.ts', 'README.md', '../../../etc/passwd')).toMatchObject({ restored: 2, failed: [] });
    expect(read('src/b.ts')).toBe('one');
    expect(readdirSync(dir).sort()).toEqual(['README.md', 'src']);
    expect(await changes(id)).toEqual({});
  });

  it('can undo a restore: it saves the files as they are first', async () => {
    put('a.ts', 'one');
    const first = await take();
    put('a.ts', 'two');
    put('b.ts', 'new');
    const { savedAs } = await restore(first, 'a.ts', 'b.ts');
    expect(existsSync(at('b.ts'))).toBe(false);
    expect((await service.list('demo')).map((s) => [s.id, s.sessionId, s.files])).toEqual([
      [savedAs, null, 2],
      [first, ME, 1],
    ]);
    expect(await restore(savedAs, 'a.ts', 'b.ts')).toMatchObject({ restored: 2, failed: [] });
    expect([read('a.ts'), read('b.ts')]).toEqual(['two', 'new']);
  });

  it('keeps every byte, whatever .gitattributes says, the names and the exec bit', async () => {
    put('.gitattributes', '* text=auto eol=crlf ident\n*.utf16 text working-tree-encoding=UTF-16\n');
    const files: Record<string, string | Buffer> = {
      crlf: 'a\r\nb\n', id: '$Id$ $Id: x $\n', 'x.utf16': 'not utf-16', bytes: Buffer.from([0, 255, 13, 10, 10]), empty: '', 'a b/-dash': '1', 'src/ก\nline.ts': '2', '"quoted"': '3', 'tab\there': '4',
    };
    for (const [name, content] of Object.entries(files)) put(name, content);
    put('run.sh', '#!/bin/sh\n');
    chmodSync(at('run.sh'), 0o755);
    const id = await take();
    expect((await filesIn(id)).sort()).toEqual([...Object.keys(files), 'run.sh', '.gitattributes'].sort());
    for (const name of readdirSync(dir)) gone(name);
    const all = Object.keys(await changes(id));
    expect(await restore(id, ...all)).toMatchObject({ restored: all.length, failed: [] });
    for (const [name, content] of Object.entries(files)) expect(readFileSync(at(name)), name).toEqual(Buffer.from(content));
    expect(statSync(at('run.sh')).mode & 0o111).toBe(0o111);
    expect(statSync(at('crlf')).mode & 0o111).toBe(0);
  });

  it('takes no second one while nothing changes, and sees a change of the same length', async () => {
    put('a.ts', 'one');
    const first = await take();
    expect(await take()).toBe(first);
    put('a.ts', 'two');
    const second = await take();
    expect(Number(second)).toBeGreaterThan(Number(first));
    expect(await names()).toEqual([second, first]);
    const next = { first: 'a.ts', deleted: 0, changed: 1, added: 0 };
    expect((await service.list('demo'))[1]).toEqual({ id: first, takenAt: Number(first), sessionId: ME, files: 1, skipped: [], skippedCount: 0, next, differs: 1 });
  });

  it('works for an empty workspace, and for one whose .git is gone', async () => {
    const empty = await take();
    put('a.ts');
    expect(await changes(empty)).toEqual({ 'a.ts': 'added' });
    const { savedAs } = await restore(empty, 'a.ts');
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(await changes(savedAs)).toEqual({ 'a.ts': 'deleted' });
  });

  it('goes on when its index is broken', async () => {
    put('a.ts');
    await take();
    put('b.ts');
    writeFileSync(path.join(gitDir, 'index'), 'not an index');
    await expect(take()).rejects.toThrow('failed (128)');
    const id = await take();
    expect(await filesIn(id)).toEqual(['a.ts', 'b.ts']);
  });

  it('refuses a snapshot that is not there, and a workspace that is not a folder', async () => {
    put('a.ts');
    const id = await take();
    for (const run of [() => service.compare('demo', '1000000000000'), () => restore('1000000000000', 'a.ts'), () => service.take('missing', ME)]) {
      await expect(run()).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    }
    symlinkSync(dir, path.join(root, 'workspaces', 'link'));
    await expect(service.take('link', ME)).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    await expect(service.take('../demo', ME)).rejects.toThrow('Invalid workspace name');
    expect(await names()).toEqual([id]);
  });
});

describe('the list', () => {
  const list = async (from = service) => (await from.list('demo')).map(({ next: { first, deleted, changed, added }, differs }) => [first, deleted, changed, added, differs]);

  it('says what changed after each one, and how many files are different now', async () => {
    expect(await service.list('demo')).toEqual([]);
    put('src/a.ts', 'one');
    put('src/b.ts', 'one');
    put('old.txt', 'one');
    await take();
    expect(await list()).toEqual([[null, 0, 0, 0, 0]]);
    // One kind of change after each of three, and every kind after the last.
    put('z.ts');
    put('new/y.ts');
    await take();
    put('src/a.ts', 'two');
    await take();
    gone('old.txt');
    await take();
    gone('src/b.ts');
    put('src/a.ts', 'three');
    put('0.ts');
    expect(await list()).toEqual([
      // Deleted files come first, although a.ts and 0.ts are before it by path.
      ['src/b.ts', 1, 1, 1, 3],
      ['old.txt', 1, 0, 0, 4],
      ['src/a.ts', 0, 1, 0, 4],
      ['new/y.ts', 0, 0, 2, 6],
    ]);
  });

  it('counts as many files as a comparison with that one finds', async () => {
    const same = async () => {
      const points = await service.list('demo');
      // Asked for one by one, the newest last: each of them looks at files that others do not know.
      for (const { id, differs } of points.toReversed()) {
        const { total } = await service.compare('demo', id);
        expect(total.deleted + total.changed + total.added, id).toBe(differs);
      }
      return points.map((point) => point.differs);
    };
    put('a.ts', 'one');
    put('b.ts', 'one');
    put('kind', 'a file');
    put('notes.txt', 'one');
    put('late.txt', 'one');
    await take();
    put('a.ts', 'two');
    gone('kind');
    put('kind/x.ts');
    await take();
    // Back as it was, but for the files of the next line.
    put('a.ts', 'one');
    gone('kind');
    put('kind', 'a file');
    chmodSync(at('b.ts'), 0o755);
    // Gone in one snapshot, and there again but ignored: a comparison with the first finds it as it was.
    gone('notes.txt');
    await take();
    put('.gitignore', 'notes.txt\nlate.txt\n');
    put('notes.txt', 'one');
    gone('late.txt');
    expect(await same()).toEqual([3, 6, 3]);
    // The same again, with a file of the newest snapshot.
    put('late.txt', 'one');
    put('kind', 'another');
    gone('b.ts');
    symlinkSync('a.ts', at('b.ts'));
    expect(await same()).toEqual([4, 5, 3]);
  });

  it('a file that is too large by now has changed, and is not deleted', async () => {
    service = create({ maxFileBytes: 10 });
    put('grows.bin', 'small');
    await take();
    put('grows.bin', 'x'.repeat(11));
    // The folder itself says that it is there, and then the next snapshot.
    expect(await list()).toEqual([['grows.bin', 0, 1, 0, 1]]);
    await take();
    expect(await list()).toEqual([[null, 0, 0, 0, 0], ['grows.bin', 0, 1, 0, 1]]);
    put('grows.bin', 'x'.repeat(12));
    const ids = await take().then(() => names());
    expect(ids).toHaveLength(3);
    // The same files as in the one before: only what could not be saved is not the same.
    expect(await list()).toEqual([[null, 0, 0, 0, 0], [null, 0, 0, 0, 0], ['grows.bin', 0, 1, 0, 1]]);
    service = create();
    gone('grows.bin');
    expect((await list())[2]).toEqual(['grows.bin', 0, 1, 0, 1]);
    expect(await changes(ids[2]!)).toEqual({ 'grows.bin': 'deleted' });
  });

  it('keeps names with line breaks apart', async () => {
    const tree = (await take().then((id) => git('rev-parse', `refs/snapshots/${id}^{tree}`))).trim();
    // What git writes between two comparisons, and the start of a file in one.
    put(`${tree} ${tree}\n:x`);
    put(':100644\n');
    await take();
    put('a.ts');
    expect(await list()).toEqual([['a.ts', 0, 0, 1, 1], [`${tree} ${tree}\n:x`, 0, 0, 2, 3]]);
  });

  it('starts as many git processes for many snapshots as for two', async () => {
    const calls = path.join(root, 'calls');
    // Without the command that the clean-up runs too, after the answer.
    const counted = create({ env: gitThat('core.hooksPath=/dev/null', `case "$*" in *for-each-ref*) ;; *) echo x >> '${calls}' ;; esac`) });
    const started = async () => {
      rmSync(calls, { force: true });
      await counted.list('demo');
      return readFileSync(calls, 'utf8').length;
    };
    for (const content of ['one', 'two']) {
      put('a.ts', content);
      await take();
    }
    const few = await started();
    for (let i = 0; i < 10; i++) {
      put('a.ts', `${i}`);
      await take();
    }
    expect(await names()).toHaveLength(12);
    expect(await started()).toBe(few);
  });

  it('stops after the limit', async () => {
    put('a.ts');
    await take();
    put('a.ts', 'two');
    const slow = create({ limitMs: 400, env: gitThat('update-index', 'exec sleep 60') });
    await expect(slow.list('demo')).rejects.toMatchObject({ code: RPC_ERROR.TIMEOUT });
    expect(await list()).toEqual([['a.ts', 0, 1, 0, 1]]);
  });
});

describe('which files', () => {
  it('leaves out what .gitignore ignores, and the folders that a command makes again', async () => {
    put('.gitignore', 'dist/\n.env\n');
    for (const file of ['src/a.ts', 'build/out.js', 'vendor/v.js', 'dist/x.js', '.env']) put(file);
    for (const folder of ['.harness', 'node_modules', '.pnpm-store', '.venv', 'venv', '__pycache__', '.tox', '.next', '.nuxt', '.turbo', '.gradle', '.mypy_cache', '.pytest_cache', '.ruff_cache']) {
      put(`${folder}/x`);
      put(`packages/p/${folder}/x`);
    }
    expect(await filesIn(await take())).toEqual(['.gitignore', 'build/out.js', 'src/a.ts', 'vendor/v.js']);
  });

  it('holds nothing of node_modules and the like, also when .gitignore wants them and git tracks a file in there', async () => {
    const plain = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' } });
    put('.gitignore', '!node_modules\n!node_modules/**\n!.venv\n');
    put('.venv/bin/python');
    put('node_modules/patched/index.js');
    put('node_modules/other/index.js');
    put('a.ts');
    plain('init', '--quiet');
    plain('add', '--force', 'node_modules/patched/index.js');
    expect(plain('ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter((f) => f.startsWith('node_modules'))).toHaveLength(2);
    const id = await take();
    expect(await filesIn(id)).toEqual(['.gitignore', 'a.ts']);
    gone('node_modules');
    expect(await changes(id)).toEqual({});
  });

  it('goes on saving a file that is ignored later, so a new .gitignore hides no loss', async () => {
    put('notes.txt', 'one');
    put('a.ts');
    const first = await take();
    put('.gitignore', '*\n');
    put('notes.txt', 'two');
    const second = await take();
    expect(await filesIn(second)).toEqual(['a.ts', 'notes.txt']);
    expect(await changes(first)).toEqual({ 'notes.txt': 'changed' });
  });

  it('names what it cannot save, and never writes over it', async () => {
    service = create({ maxFileBytes: 10 });
    put('small.bin', 'x'.repeat(10));
    put('grows.bin', 'small');
    const first = await take();
    put('grows.bin', 'x'.repeat(11));
    put('git~1', 'x');
    put('locked.txt', 'x');
    chmodSync(at('locked.txt'), 0);
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff, 0x2e])]), 'x');
    const root = process.getuid?.() === 0;
    const [second] = await service.list('demo').then(() => take()).then(() => service.list('demo'));
    expect(second).toMatchObject({ files: root ? 2 : 1, skippedCount: root ? 3 : 4 });
    expect(second!.skipped).toEqual([
      { path: 'git~1', reason: 'name' },
      { path: 'grows.bin', reason: 'size', bytes: 11 },
      ...(root ? [] : [{ path: 'locked.txt', reason: 'unreadable' }]),
      { path: '\uFFFD.', reason: 'name' },
    ]);
    // It is still there, so it is not a deleted file, and this version of it is in no snapshot.
    expect(await changes(first)).toMatchObject({ 'grows.bin': 'changed' });
    expect(await restore(first, 'grows.bin')).toMatchObject({ restored: 0, failed: [{ path: 'grows.bin', reason: 'unsaved' }] });
    expect(read('grows.bin')).toBe('x'.repeat(11));
  });

  it.skipIf(process.getuid?.() === 0)('goes on without what is below a folder that it cannot open', async () => {
    put('shut/in/a.ts', 'a');
    put('b.ts', 'b');
    const first = await take();
    chmodSync(at('shut'), 0);
    try {
      const second = await take();
      expect((await service.list('demo'))[0]).toMatchObject({ id: second, files: 1, skipped: [{ path: 'shut/in/a.ts', reason: 'unreadable' }] });
      expect(await changes(first)).toEqual({ 'shut/in/a.ts': 'changed' });
    } finally {
      chmodSync(at('shut'), 0o755);
    }
    expect(await changes(first)).toEqual({});
  });

  it('takes away only what it has saved, when something else stands where a file was', async () => {
    put('.gitignore', '.env\nsecret\n');
    put('conf', 'a file');
    put('lib/a.ts', 'a');
    put('tools', 'a file');
    put('etc/x', 'x');
    const id = await take();
    // Folders where files were: one has an ignored file in it, the other only saved ones.
    gone('conf');
    put('conf/.env', 'PRECIOUS');
    gone('tools');
    put('tools/deep/t.ts', 't');
    // A file where a folder was, and an ignored one.
    gone('lib');
    put('lib', 'a saved file');
    gone('etc');
    put('etc', 'x');
    put('.gitignore', '.env\nsecret\n/etc\n');

    expect(await changes(id)).toEqual({ conf: 'deleted', 'lib/a.ts': 'deleted', tools: 'deleted', 'etc/x': 'deleted', '.gitignore': 'changed', lib: 'added', 'tools/deep/t.ts': 'added' });
    expect(await restore(id, 'conf', 'lib/a.ts', 'tools', 'etc/x')).toMatchObject({
      restored: 1,
      failed: [
        { path: 'conf', reason: 'folder' },
        { path: 'tools', reason: 'folder' },
        { path: 'etc/x', reason: 'unsaved' },
      ],
    });
    expect([read('conf/.env'), read('lib/a.ts'), read('tools/deep/t.ts'), read('etc')]).toEqual(['PRECIOUS', 'a', 't', 'x']);
    // With the file that stands in the way along, the folder goes.
    expect(await restore(id, 'tools', 'tools/deep/t.ts')).toMatchObject({ restored: 2, failed: [] });
    expect(read('tools')).toBe('a file');
  });
});

describe('what a restore wrote', () => {
  /** Git's own names for the content, worked out by plain git. */
  const blob = async (content: string, mode = '100644') => `${mode} ${execFileSync('git', ['hash-object', '--stdin'], { input: content, encoding: 'utf8' }).trim()}`;

  it('names every file it changed, with the content before and after, and whose turn the snapshot came before', async () => {
    for (const file of ['deleted.ts', 'changed.ts', 'same.ts', 'left.ts']) put(file, `${file} one`);
    const id = await take();
    gone('deleted.ts');
    put('changed.ts', 'two');
    put('left.ts', 'two');
    put('src/added.ts', 'new');
    const result = await service.restore('demo', id, ['deleted.ts', 'changed.ts', 'src/added.ts', 'same.ts', 'nowhere.ts']);
    expect(result).toMatchObject({ restored: 3, sessionId: ME, takenAt: Number(id) });
    expect(result.written).toEqual([
      { path: 'changed.ts', before: await blob('two'), after: await blob('changed.ts one') },
      { path: 'deleted.ts', before: null, after: await blob('deleted.ts one') },
      { path: 'src/added.ts', before: await blob('new'), after: null },
    ]);
    // Undone again, it is the other way round, and no turn came after that snapshot.
    const undone = await service.restore('demo', result.savedAs, ['deleted.ts', 'changed.ts', 'src/added.ts']);
    expect(undone.sessionId).toBeNull();
    expect(undone.written).toEqual(result.written.map(({ path: file, before, after }) => ({ path: file, before: after, after: before })));
  });

  it('leaves out what it could not restore, and names what it took away to make room', async () => {
    put('a/b.ts', 'one');
    put('c', 'one');
    const id = await take();
    // A file stands where the folder was, and a folder with a file that is not saved where the file was.
    gone('a');
    put('a', 'in the way');
    gone('c');
    put('c/node_modules/x', 'x');
    const result = await service.restore('demo', id, ['a/b.ts', 'c']);
    expect(result).toMatchObject({ restored: 1, failed: [{ path: 'c', reason: 'folder' }] });
    expect(result.written).toEqual([
      { path: 'a', before: await blob('in the way'), after: null },
      { path: 'a/b.ts', before: null, after: await blob('one') },
    ]);
  });
});

describe('a hostile workspace', () => {
  /** Snapshot, the restore screen and a restore, with a change to every file that a program is named for. */
  async function everything(hostile: ReturnType<typeof hostileWorkspace>) {
    const id = await take();
    expect(await filesIn(id)).toEqual(['.gitattributes', 'filtered.evil', 'kept.txt', 'removed.txt', 'shown.conv']);
    const before = { filtered: read('filtered.evil'), shown: read('shown.conv') };
    hostile.put('filtered.evil', 'new\n');
    hostile.put('shown.conv', 'new\n');
    hostile.put('nested/n.txt', 'ten\n');
    gone('removed.txt');
    const next = { first: 'removed.txt', deleted: 1, changed: 2, added: 0 };
    expect(await service.list('demo')).toMatchObject([{ id, skipped: [{ path: 'nested/', reason: 'repository' }], skippedCount: 1, next, differs: 3 }]);
    expect(await changes(id)).toEqual({ 'removed.txt': 'deleted', 'filtered.evil': 'changed', 'shown.conv': 'changed' });
    expect(await restore(id, 'removed.txt', 'filtered.evil', 'shown.conv')).toMatchObject({ restored: 3, failed: [] });
    expect({ filtered: read('filtered.evil'), shown: read('shown.conv') }).toEqual(before);
    expect(read('removed.txt')).toBe('removed\n');
    // What is inside the other repository is not restored.
    expect(read('nested/n.txt')).toBe('ten\n');
    // With the snapshot that the restore took, the list compares snapshots with each other too.
    expect(await service.list('demo')).toMatchObject([{ sessionId: null, next: { ...next, deleted: 0, added: 1, first: 'filtered.evil' }, differs: 3 }, { id, next, differs: 0 }]);
  }

  it('starts none of the programs that it names', async () => {
    const hostile = hostileWorkspace(root, dir);
    expect(hostile.control()).toEqual(HOSTILE_PROGRAMS);
    vi.stubEnv('GIT_EXTERNAL_DIFF', hostile.envProgram);
    await everything(hostile);
    expect(hostile.ran()).toEqual([]);
  });

  it('never reads its .git/config: an invalid line there changes nothing', async () => {
    const hostile = hostileWorkspace(root, dir);
    breakConfig(dir);
    const plain = hostile.git(['ls-files']);
    expect(plain.status).toBe(128);
    expect(plain.stderr).toContain('bad config line');
    await everything(hostile);
    expect(hostile.ran()).toEqual([]);
  });

  it.each(FETCH_PROGRAMS)('fetches nothing for a partial clone that names a program for it (%s)', async (how) => {
    const clone = partialClone(root, dir, how);
    // Plain git starts it, with the command that lists the files here too.
    clone.git('-c', 'core.fsmonitor=false', 'ls-files', '--cached', '--others', '--exclude-standard');
    expect(clone.ran()).toBe(true);
    clone.clear();
    const id = await take();
    expect(await filesIn(id)).toEqual(['README.md', 'src/a.ts']);
    gone('src/a.ts');
    put('README.md', 'two');
    expect(await service.list('demo')).toMatchObject([{ id, next: { first: 'src/a.ts', deleted: 1, changed: 1, added: 0 }, differs: 2 }]);
    expect(await changes(id)).toEqual({ 'src/a.ts': 'deleted', 'README.md': 'changed' });
    expect(await restore(id, 'src/a.ts', 'README.md')).toMatchObject({ restored: 2, failed: [] });
    expect((await service.list('demo')).map((point) => point.differs)).toEqual([2, 0]);
    expect(clone.ran()).toBe(false);
  });

  it('goes on with a folder that becomes a repository, or that has one without a commit', async () => {
    put('pkg/a.ts', 'one');
    const first = await take();
    const hostile = hostileWorkspace(root, path.join(dir, 'pkg'));
    mkdirSync(at('fresh'));
    hostile.git(['init', '--quiet', 'fresh'], { cwd: dir });
    put('fresh/z.ts');
    put('pkg/a.ts', 'two');
    hostile.clear();
    // Its files are in the snapshot before, so they still are.
    expect(await changes(first)).toMatchObject({ 'pkg/a.ts': 'changed' });
    expect(await restore(first, 'pkg/a.ts')).toMatchObject({ restored: 1 });
    expect(read('pkg/a.ts')).toBe('one');
    expect((await service.list('demo'))[0]!.skipped).toContainEqual({ path: 'fresh/', reason: 'repository' });
    expect(hostile.ran()).toEqual([]);
  });
});

describe('symlinks', () => {
  const MARKER = 'the file outside\n';
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(path.join(tmpdir(), 'runner-outside-'));
    writeFileSync(path.join(outside, 'marker.txt'), MARKER);
  });
  afterEach(() => {
    // After every case: nothing new, nothing gone, the same content.
    const state = readdirSync(outside, { recursive: true }).map((name) => [name, readFileSync(path.join(outside, String(name)), 'utf8')]);
    rmSync(outside, { recursive: true, force: true });
    expect(state).toEqual([['marker.txt', MARKER]]);
  });
  const isLink = (file: string) => lstatSync(at(file)).isSymbolicLink();

  it('saves a link itself, never what it leads to', async () => {
    symlinkSync(outside, at('folder'));
    symlinkSync(path.join(outside, 'marker.txt'), at('file'));
    symlinkSync('nowhere', at('broken'));
    const id = await take();
    expect((await git('ls-tree', '-r', `refs/snapshots/${id}`)).trim().split('\n').map((line) => [line.slice(0, 6), line.split('\t')[1]])).toEqual([
      ['120000', 'broken'],
      ['120000', 'file'],
      ['120000', 'folder'],
    ]);
    expect(await git('cat-file', 'blob', `refs/snapshots/${id}:folder`)).toBe(outside);
    // No object at all has the content of the file outside.
    const objects = (await git('cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)')).trim().split('\n').filter((l) => l.startsWith('blob '));
    expect(objects).toHaveLength(3);
    for (const object of objects) expect(await git('cat-file', 'blob', object.slice(5))).not.toBe(MARKER);
  });

  it('brings back a file whose folder is now a link to the outside, without writing there', async () => {
    put('docs/marker.txt', 'the file inside\n');
    put('docs/deep/b.txt', 'b');
    const id = await take();
    gone('docs');
    symlinkSync(outside, at('docs'));
    // A snapshot in this state does not take the file outside for the one inside.
    expect(await filesIn(await take())).toEqual(['docs']);
    expect(await changes(id)).toEqual({ 'docs/marker.txt': 'deleted', 'docs/deep/b.txt': 'deleted', docs: 'added' });
    expect(await restore(id, 'docs/marker.txt', 'docs/deep/b.txt')).toMatchObject({ restored: 2, failed: [] });
    expect(isLink('docs')).toBe(false);
    expect([read('docs/marker.txt'), read('docs/deep/b.txt')]).toEqual(['the file inside\n', 'b']);
  });

  it('brings back a file that is now a link to the outside, without writing through it', async () => {
    put('marker.txt', 'the file inside\n');
    const id = await take();
    gone('marker.txt');
    symlinkSync(path.join(outside, 'marker.txt'), at('marker.txt'));
    expect(await changes(id)).toEqual({ 'marker.txt': 'changed' });
    expect(await restore(id, 'marker.txt')).toMatchObject({ restored: 1, failed: [] });
    expect(isLink('marker.txt')).toBe(false);
    expect(read('marker.txt')).toBe('the file inside\n');
  });

  it('removes a link that was made since, and not what it leads to', async () => {
    put('a.ts');
    const id = await take();
    symlinkSync(outside, at('folder'));
    symlinkSync(path.join(outside, 'marker.txt'), at('file'));
    expect(await changes(id)).toEqual({ folder: 'added', file: 'added' });
    expect(await restore(id, 'folder', 'file')).toMatchObject({ restored: 2, failed: [] });
    expect(readdirSync(dir)).toEqual(['a.ts']);
  });

  it('does not delete through a folder that became a link while it was restoring', async () => {
    put('a.ts');
    const id = await take();
    put('docs/marker.txt', 'made since\n');
    // As the restore starts: after the files were looked at, before any of them goes.
    service = create({ env: gitThat('diff-tree', `rm -rf '${at('docs')}'; ln -s '${outside}' '${at('docs')}'`) });
    expect(await restore(id, 'docs/marker.txt')).toMatchObject({ restored: 1 });
    expect(isLink('docs')).toBe(true);
  });

  it('brings back a link as a link', async () => {
    symlinkSync(outside, at('folder'));
    symlinkSync(path.join(outside, 'marker.txt'), at('file'));
    const id = await take();
    gone('folder');
    gone('file');
    put('folder/marker.txt', 'a real folder now');
    put('file', 'a real file now');
    expect(await changes(id)).toEqual({ folder: 'deleted', file: 'changed', 'folder/marker.txt': 'added' });
    expect(await restore(id, 'folder', 'file', 'folder/marker.txt')).toMatchObject({ restored: 3, failed: [] });
    expect([readlinkSync(at('folder')), readlinkSync(at('file'))]).toEqual([outside, path.join(outside, 'marker.txt')]);
  });
});

describe('the limits', () => {
  it('stops a slow snapshot and throws it away, and the next one works', async () => {
    put('a.ts', 'one');
    const first = await take();
    put('a.ts', 'two');
    const pid = path.join(root, 'pid');
    const slow = create({ limitMs: 400, env: gitThat('update-index', `touch '${gitDir}/index.lock'; echo $$ > '${pid}'; trap '' TERM; exec sleep 60`) });
    await expect(take(slow)).rejects.toMatchObject({ code: RPC_ERROR.TIMEOUT, message: 'Stopped after 0.4 seconds' });
    // The answer came when git was gone, and the lock that it left is no problem for the next one.
    expect(() => process.kill(Number(readFileSync(pid, 'utf8')), 0)).toThrow('ESRCH');
    expect(existsSync(path.join(gitDir, 'index.lock'))).toBe(true);
    expect(await names()).toEqual([first]);
    const second = await take();
    expect(await names()).toEqual([second, first]);
    expect(await git('cat-file', 'blob', `refs/snapshots/${second}:a.ts`)).toBe('two');
  });

  it('stops one that has everything but its place on the list, too', async () => {
    put('a.ts');
    const slow = create({ limitMs: 400, env: gitThat('commit-tree', 'exec sleep 60') });
    await expect(take(slow)).rejects.toMatchObject({ code: RPC_ERROR.TIMEOUT });
    expect(await names()).toEqual([]);
  });

  it('keeps 50, and really deletes what only the older ones held', { timeout: 60_000 }, async () => {
    const ids: string[] = [];
    const blobs: string[] = [];
    // What a snapshot that was cut off had saved.
    put('cut-off.ts', 'never on the list');
    await expect(take(create({ limitMs: 400, env: gitThat('write-tree', 'exec sleep 60') }))).rejects.toMatchObject({ code: RPC_ERROR.TIMEOUT });
    const cutOff = (await git('rev-parse', ':cut-off.ts')).trim();
    expect(await git('cat-file', 'blob', cutOff)).toBe('never on the list');
    gone('cut-off.ts');
    for (let i = 0; i < 60; i++) {
      put('a.ts', `version ${i}`);
      ids.push(await take());
      blobs.push((await git('rev-parse', `refs/snapshots/${ids[i]}:a.ts`)).trim());
    }
    expect(await names()).toEqual(ids.slice(10).reverse());
    for (const blob of [...blobs.slice(0, 10), cutOff]) await expect(git('cat-file', '-e', blob), blob).rejects.toThrow('cat-file failed');
    for (const blob of blobs.slice(10)) await git('cat-file', '-e', blob);
    // The oldest one that is left, although saving the files before it makes one too many.
    put('a.ts', 'now');
    expect(await restore(ids[10]!, 'a.ts')).toMatchObject({ restored: 1, failed: [] });
    expect(read('a.ts')).toBe('version 10');
    expect(await names()).toHaveLength(50);
    expect(await names()).not.toContain(ids[10]);
  });

  it('does one thing at a time in a workspace, and others do not wait', async () => {
    const log = path.join(root, 'log');
    mkdirSync(path.join(root, 'workspaces', 'other'));
    put('a.ts', 'one');
    const slow = create({ env: gitThat('write-tree', `echo start >> '${log}'; sleep 0.3; echo end >> '${log}'`) });
    const order: string[] = [];
    const first = slow.take('demo', ME).then(({ id }) => (order.push('demo'), id));
    const second = slow.take('demo', ME).then(({ id }) => id);
    await slow.list('other').then(() => order.push('other'));
    expect(await second).toBe(await first);
    expect(readFileSync(log, 'utf8')).toBe('start\nend\nstart\nend\n');
    expect(order).toEqual(['other', 'demo']);
  });
});
