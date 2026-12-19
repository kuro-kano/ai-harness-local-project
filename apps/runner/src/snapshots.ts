import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { access, lstat, rm, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { Logger } from 'pino';
import { RPC_ERROR, RpcError, SNAPSHOTS_KEPT, SNAPSHOT_MAX_CHANGES, SNAPSHOT_MAX_FILE_BYTES, SnapshotInfo, firstSkipped } from '@harness/shared';
import type { ChangeSummary, FileChange, ListedSnapshot, RestoreProblem, RestoreResult, SkippedFile, SnapshotChanges, WrittenFile } from '@harness/shared';
import { SNAPSHOTS_FOLDER } from '@harness/shared/session-files';
import { prepareRepo, snapshotGit } from './snapshot-git.ts';
import type { SnapshotRepo } from './snapshot-git.ts';
import { assertWorkspaceDir, isSkipped, workspacePath } from './workspace.ts';

const REFS = 'refs/snapshots/';
/** For the whole snapshot: the turn waits for it. */
const LIMIT_MS = 30_000;
/** For bringing files back, which must not stop halfway because a disk is slow. */
const RESTORE_LIMIT_MS = 5 * 60_000;
/** Files looked at side by side. */
const BATCH = 200;
/** How changes are listed; by path within a kind. */
const ORDER: readonly FileChange[] = ['deleted', 'changed', 'added'];

/** What a snapshot's commit message holds, as JSON. The time is its name. */
const Message = SnapshotInfo.omit({ id: true, takenAt: true });
type Message = z.infer<typeof Message>;
type Stored = SnapshotInfo & { tree: string };

/** The files of a workspace as git holds them now. */
type Captured = { tree: string; files: ReadonlySet<string>; skipped: SkippedFile[] };

export type SnapshotServiceDeps = {
  workspacesDir: string;
  /** Holds one folder per session, and the snapshots beside them. */
  sessionsDir: string;
  env: NodeJS.ProcessEnv;
  log: Logger;
  limitMs?: number;
  maxFileBytes?: number;
};

/**
 * Snapshots of the workspaces (DESIGN.md "ย้อนไฟล์ (undo)"): before every turn that can write, the
 * files go into a git folder of the harness, `<sessionsDir>/snapshots/<workspace>`, as a commit
 * without a parent and a ref named after the time. What a file is comes from its own path alone:
 * symlinks are saved as links and never followed, for a snapshot and for a restore.
 *
 * One thing at a time per workspace, so a snapshot, a restore and the clean-up never overlap.
 */
export class SnapshotService {
  readonly #deps: SnapshotServiceDeps;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(deps: SnapshotServiceDeps) {
    this.#deps = deps;
  }

  take(workspace: string, sessionId: string): Promise<{ id: string }> {
    return this.#run(workspace, async (repo) => {
      const { id } = await this.#limited((signal) => this.#save(repo, sessionId, [], signal));
      return { id };
    });
  }

  /**
   * Newest first, each with what changed after it and how many files are different now. The files are
   * looked at once and git compares each snapshot only with the next one, so this takes as long as
   * there are changes, however many snapshots hold the same files.
   */
  list(workspace: string): Promise<ListedSnapshot[]> {
    return this.#run(workspace, (repo) =>
      this.#limited(async (signal) => {
        const snapshots = await stored(repo, signal);
        const [newest] = snapshots;
        if (!newest) return [];
        const between = await diffTrees(repo, snapshots.slice(1).map((s, i) => [s.tree, snapshots[i]!.tree] as const), signal);
        // Every file of every snapshot: a comparison with one of them looks at its files too.
        const known = new Set(await filesOf(repo, newest.tree, signal));
        for (const files of between) for (const file of files) known.add(file.path);
        const now = await this.#capture(repo, [...known], signal);
        const steps = [...(await diffTrees(repo, [[newest.tree, now.tree]], signal)), ...between];

        // Back in time: what each file that ever changed is now, and which are not like that at this point.
        const current = new Map<string, string | null>();
        const different = new Set<string>();
        return snapshots.map(({ tree: _, ...info }, i) => {
          for (const { path: file, before, after } of steps[i]!) {
            if (!current.has(file)) current.set(file, after);
            if (before === current.get(file)) different.delete(file);
            else different.add(file);
          }
          return { ...info, next: summaryOf(changesIn(steps[i]!, i === 0 ? now.skipped : snapshots[i - 1]!.skipped)), differs: different.size };
        });
      }),
    );
  }

  compare(workspace: string, id: string): Promise<SnapshotChanges> {
    return this.#run(workspace, (repo) =>
      this.#limited(async (signal) => {
        const snapshot = await find(repo, id, signal);
        const now = await this.#capture(repo, await filesOf(repo, snapshot.tree, signal), signal);
        const changes = await changesSince(repo, snapshot, now, signal);
        const { first: _, ...total } = summaryOf(changes);
        // Git lists them by path, and the sort keeps that within a kind.
        const listed = [...changes].map(([file, change]) => ({ path: file, change })).sort((a, b) => ORDER.indexOf(a.change) - ORDER.indexOf(b.change));
        return { changes: listed.slice(0, SNAPSHOT_MAX_CHANGES), total };
      }),
    );
  }

  /**
   * Brings the files named back to how they were; one added since is deleted. It only ever replaces
   * or deletes what the snapshot that it takes first holds, so every restore can be undone.
   */
  restore(workspace: string, id: string, paths: readonly string[]): Promise<RestoreResult> {
    return this.#run(workspace, async (repo) => {
      const { snapshot, old, now, savedAs } = await this.#limited(async (signal) => {
        const snapshot = await find(repo, id, signal);
        const old = await filesOf(repo, snapshot.tree, signal);
        const { id: savedAs, now } = await this.#save(repo, null, old, signal);
        return { snapshot, old, now, savedAs };
      });
      return this.#limited(async (signal) => {
        const changes = await changesSince(repo, snapshot, now, signal);
        const wanted = [...new Set(paths)].filter((file) => changes.has(file));
        const failed = new Map<string, RestoreProblem>();
        // First the files that go: one of them can stand where a folder was.
        for (const file of wanted) if (changes.get(file) === 'added') await remove(repo.workTree, file);
        const back: string[] = [];
        for (const file of wanted) {
          if (changes.get(file) === 'added') continue;
          const problem = await makeRoom(repo.workTree, file, now.files);
          if (problem) failed.set(file, problem);
          else back.push(file);
        }
        if (back.length > 0) await checkOut(repo, snapshot.tree, back, signal);
        // What git says it wrote is not looked at, but the files themselves.
        const after = await this.#capture(repo, old, signal);
        const left = await changesSince(repo, snapshot, after, signal);
        for (const file of wanted) if (left.has(file) && !failed.has(file)) failed.set(file, 'failed');
        return {
          restored: wanted.length - failed.size,
          failed: [...failed].map(([file, reason]) => ({ path: file, reason })),
          savedAs,
          sessionId: snapshot.sessionId,
          takenAt: snapshot.takenAt,
          written: (await diffTrees(repo, [[now.tree, after.tree]], signal))[0]!,
        };
      }, RESTORE_LIMIT_MS);
    });
  }

  // --- a snapshot -----------------------------------------------------------

  /** The newest snapshot again when nothing has changed since. `known` as in #capture. */
  async #save(repo: SnapshotRepo, sessionId: string | null, known: readonly string[], signal: AbortSignal): Promise<{ id: string; now: Captured }> {
    const [newest] = await stored(repo, signal);
    const now = await this.#capture(repo, known, signal);
    const message: Message = { sessionId, files: now.files.size, skipped: firstSkipped(now.skipped), skippedCount: now.skipped.length };
    if (newest?.tree === now.tree && JSON.stringify(newest.skipped) === JSON.stringify(message.skipped)) return { id: newest.id, now };

    const commit = await text(repo, ['commit-tree', now.tree], { signal, input: JSON.stringify(message) });
    // Never two of the same time, also when the clock goes back.
    const id = String(Math.max(Date.now(), Number(newest?.id ?? 0) + 1));
    // The last command, and the one that puts it on the list: it writes one small file and is not cut off.
    await snapshotGit(repo, ['update-ref', REFS + id, commit]);
    return { id, now };
  }

  /**
   * Puts the files of the workspace into git, in the index that is kept between snapshots: git only
   * reads files again whose size, time or inode has changed. The files are the ones that are in that
   * index, or that no .gitignore ignores, without the skipped folders. `known` adds paths to look at
   * also when they are ignored by now, so that a restore does not take them for deleted.
   */
  async #capture(repo: SnapshotRepo, known: readonly string[], signal: AbortSignal): Promise<Captured> {
    const { names, unreadable: unnamed } = namesIn(await snapshotGit(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { signal }));
    const skipped: SkippedFile[] = unnamed.map((file) => ({ path: file, reason: 'name' }));
    const candidates: string[] = [];
    for (const file of new Set([...names, ...known])) {
      if (isSkipped(file)) continue;
      // Git lists a repository inside the workspace as one folder. Its files are not ours to bring back.
      if (file.endsWith('/')) skipped.push({ path: file, reason: 'repository' });
      else candidates.push(file);
    }

    const seen = await look(repo.workTree, candidates, this.#deps.maxFileBytes ?? SNAPSHOT_MAX_FILE_BYTES, signal);
    skipped.push(...seen.skipped);
    const gone = [...seen.gone, ...seen.skipped.map((file) => file.path)];
    if (gone.length > 0) await snapshotGit(repo, ['update-index', '--force-remove', '-z', '--stdin'], { signal, input: zero(gone) });
    if (seen.files.length > 0) await snapshotGit(repo, ['update-index', '--add', '--remove', '-z', '--stdin'], { signal, input: zero(seen.files) });

    const files = new Set(namesIn(await snapshotGit(repo, ['ls-files', '-z'], { signal })).names);
    // Git leaves out a few names by itself, such as `git~1`.
    for (const file of seen.files) if (!files.has(file)) skipped.push({ path: file, reason: 'name' });
    skipped.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { tree: await text(repo, ['write-tree'], { signal }), files, skipped };
  }

  /** Deletes the snapshots past the limit, and then what only they held, or what one that was cut off had saved. */
  async #cleanUp(repo: SnapshotRepo, signal: AbortSignal): Promise<void> {
    const old = (await text(repo, ['for-each-ref', '--sort=-refname', '--format=%(refname)', REFS], { signal })).split('\n').slice(SNAPSHOTS_KEPT);
    if (old.length === 0) return;
    await snapshotGit(repo, ['update-ref', '--stdin'], { signal, input: old.map((ref) => `delete ${ref}\n`).join('') });
    await snapshotGit(repo, ['prune', '--expire=now'], { signal });
  }

  // --- one at a time --------------------------------------------------------

  /** In the order they were asked for. The clean-up comes after the answer, and before whatever is next. */
  async #run<T>(workspace: string, work: (repo: SnapshotRepo) => Promise<T>): Promise<T> {
    const { workspacesDir, sessionsDir, env, log } = this.#deps;
    const repo: SnapshotRepo = {
      gitDir: path.join(sessionsDir, SNAPSHOTS_FOLDER, workspace),
      workTree: workspacePath(workspacesDir, workspace),
      searchPath: env.PATH,
    };
    const result = (this.#queues.get(workspace) ?? Promise.resolve()).then(async () => {
      await assertWorkspaceDir(workspacesDir, repo.workTree);
      await prepareRepo(repo);
      return work(repo);
    });
    const settled = result
      .then(
        () => this.#limited((signal) => this.#cleanUp(repo, signal)),
        // The next one starts from nothing, in case git cannot use the index any more. Not after the
        // limit: what is in there does not have to be read again.
        (error: unknown) => (error instanceof RpcError ? undefined : rm(path.join(repo.gitDir, 'index'), { force: true })),
      )
      .catch((error: unknown) => log.warn({ err: error, workspace }, 'could not clean up the snapshots'));
    this.#queues.set(workspace, settled);
    void settled.then(() => {
      if (this.#queues.get(workspace) === settled) this.#queues.delete(workspace);
    });
    return result;
  }

  async #limited<T>(work: (signal: AbortSignal) => Promise<T>, limitMs = this.#deps.limitMs ?? LIMIT_MS): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new RpcError(RPC_ERROR.TIMEOUT, `Stopped after ${limitMs / 1000} seconds`)), limitMs);
    try {
      return await work(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

// --- git --------------------------------------------------------------------

const zero = (files: readonly string[]) => files.map((file) => `${file}\0`).join('');
const text = async (...args: Parameters<typeof snapshotGit>) => (await snapshotGit(...args)).toString('utf8').trim();

/** Names that git ended with a NUL. One that is not UTF-8 cannot go through JSON, so it is only named. */
function namesIn(output: Buffer): { names: string[]; unreadable: string[] } {
  if (isUtf8(output)) return { names: output.toString('utf8').split('\0').filter(Boolean), unreadable: [] };
  const names: string[] = [];
  const unreadable: string[] = [];
  for (let from = 0; from < output.length; ) {
    const end = output.indexOf(0, from);
    const name = output.subarray(from, end === -1 ? undefined : end);
    (isUtf8(name) ? names : unreadable).push(name.toString('utf8'));
    from = end === -1 ? output.length : end + 1;
  }
  return { names, unreadable };
}

/** Newest first. */
async function stored(repo: SnapshotRepo, signal: AbortSignal): Promise<Stored[]> {
  const lines = await text(repo, ['for-each-ref', '--sort=-refname', '--format=%(refname:lstrip=2) %(tree) %(contents:subject)', REFS], { signal });
  return lines.split('\n').flatMap((line) => {
    const [, id, tree, json] = /^(\d{13}) ([0-9a-f]+) (.*)$/.exec(line) ?? [];
    const message = json === undefined ? null : Message.safeParse(parseJson(json)).data;
    return id !== undefined && tree !== undefined && message ? [{ id, takenAt: Number(id), tree, ...message }] : [];
  });
}

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

async function find(repo: SnapshotRepo, id: string, signal: AbortSignal): Promise<Stored> {
  const snapshot = (await stored(repo, signal)).find((s) => s.id === id);
  if (!snapshot) throw new RpcError(RPC_ERROR.INVALID_PARAMS, `The workspace has no snapshot ${id}.`);
  return snapshot;
}

const filesOf = async (repo: SnapshotRepo, tree: string, signal: AbortSignal) => namesIn(await snapshotGit(repo, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', tree], { signal })).names;

/**
 * Compares pairs of trees that git holds, all in one command: no file of the workspace is read, and
 * no diff program has a say. For each pair every file that is not the same, by path, with its content
 * on both sides as git's mode and blob id.
 */
async function diffTrees(repo: SnapshotRepo, pairs: readonly (readonly [from: string, to: string])[], signal: AbortSignal): Promise<WrittenFile[][]> {
  if (pairs.length === 0) return [];
  const options = ['--stdin', '--raw', '-r', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
  const input = pairs.map(([from, to]) => `${from} ${to}\n`).join('');
  const output = (await snapshotGit(repo, ['diff-tree', ...options], { signal, input })).toString('utf8');
  const diffs: WrittenFile[][] = [];
  for (let at = 0; at < output.length; ) {
    // Each pair begins with a line that names it, also when nothing differs.
    if (output[at] !== ':') {
      diffs.push([]);
      at = endOf(output, '\n', at);
      continue;
    }
    // ":100644 100644 <blob> <blob> M", with mode 000000 where there is no file. Then its path.
    const name = endOf(output, '\0', at);
    const next = endOf(output, '\0', name);
    const [oldMode, newMode, oldBlob, newBlob] = output.slice(at + 1, name - 1).split(' ');
    const content = (mode?: string, blob?: string) => (mode === '000000' ? null : `${mode} ${blob}`);
    diffs.at(-1)!.push({ path: output.slice(name, next - 1), before: content(oldMode, oldBlob), after: content(newMode, newBlob) });
    at = next;
  }
  if (diffs.length !== pairs.length) throw new Error(`git diff-tree compared ${diffs.length} pairs of ${pairs.length}`);
  return diffs;
}

/** Past the next `mark`. */
function endOf(text: string, mark: string, from: number): number {
  const at = text.indexOf(mark, from);
  return at === -1 ? text.length : at + 1;
}

/** `skipped`: files that are on the later side but not in git. Those have changed, and are not gone. */
function changesIn(files: readonly WrittenFile[], skipped: readonly SkippedFile[]): Map<string, FileChange> {
  const there = new Set(skipped.map((file) => file.path));
  return new Map(files.map(({ path: file, before, after }) => [file, before === null ? 'added' : after === null && !there.has(file) ? 'deleted' : 'changed']));
}

const changesSince = async (repo: SnapshotRepo, snapshot: Stored, now: Captured, signal: AbortSignal) =>
  changesIn((await diffTrees(repo, [[snapshot.tree, now.tree]], signal))[0]!, now.skipped);

function summaryOf(changes: ReadonlyMap<string, FileChange>): ChangeSummary {
  const summary: ChangeSummary = { first: null, deleted: 0, changed: 0, added: 0 };
  for (const change of changes.values()) summary[change]++;
  const kind = ORDER.find((change) => summary[change] > 0);
  for (const [file, change] of changes) if (change === kind && summary.first === null) summary.first = file;
  return summary;
}

/** Writes files of a snapshot. Git replaces a file or a link that is there, and does not write through it. */
async function checkOut(repo: SnapshotRepo, tree: string, files: readonly string[], signal: AbortSignal): Promise<void> {
  const index = path.join(repo.gitDir, 'restore-index');
  try {
    await snapshotGit(repo, ['read-tree', tree], { signal, index });
    // One file that cannot be written does not keep the others from coming back. The caller looks at what is there.
    await snapshotGit(repo, ['checkout-index', '--force', '--quiet', '-z', '--stdin'], { signal, index, input: zero(files) }).catch((error: unknown) => {
      if (signal.aborted) throw error;
    });
  } finally {
    await rm(index, { force: true });
  }
}

// --- files ------------------------------------------------------------------

type Seen = { files: string[]; /** Nothing there that git can hold. */ gone: string[]; skipped: SkippedFile[] };

/** Sorts paths by what is there now, without following a link in any part of one. */
async function look(workTree: string, paths: readonly string[], maxBytes: number, signal: AbortSignal): Promise<Seen> {
  const seen: Seen = { files: [], gone: [], skipped: [] };
  const folders = new Map<string, Promise<boolean>>([['.', Promise.resolve(true)]]);
  const isFolder = (dir: string): Promise<boolean> => {
    let known = folders.get(dir);
    if (!known) {
      known = isFolder(path.posix.dirname(dir)).then(async (parent) => parent && (await kindOf(workTree, dir)) === 'folder');
      folders.set(dir, known);
    }
    return known;
  };
  const one = async (file: string) => {
    const full = path.join(workTree, file);
    try {
      if (!(await isFolder(path.posix.dirname(file)))) return seen.gone.push(file);
      const info = await lstat(full);
      if (info.isSymbolicLink()) return seen.files.push(file);
      if (!info.isFile()) return seen.gone.push(file);
      if (info.size > maxBytes) return seen.skipped.push({ path: file, reason: 'size', bytes: info.size });
      await access(full, constants.R_OK);
      return seen.files.push(file);
    } catch (error) {
      return isMissing(error) ? seen.gone.push(file) : seen.skipped.push({ path: file, reason: 'unreadable' });
    }
  };
  for (let i = 0; i < paths.length; i += BATCH) {
    signal.throwIfAborted();
    await Promise.all(paths.slice(i, i + BATCH).map(one));
  }
  return seen;
}

const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** What is at a path, a link being a file of its own. Null when nothing is. */
async function kindOf(workTree: string, file: string): Promise<'folder' | 'file' | null> {
  try {
    return (await lstat(path.join(workTree, file))).isDirectory() ? 'folder' : 'file';
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** `a`, `a/b` for `a/b/c`. */
const foldersAbove = (file: string) => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/** Deletes one file or link, and the folders that this leaves empty. A link above it could lead out, so then nothing happens. */
async function remove(workTree: string, file: string): Promise<void> {
  const above = foldersAbove(file);
  for (const dir of above) if ((await kindOf(workTree, dir)) !== 'folder') return;
  await unlink(path.join(workTree, file)).catch(() => {});
  for (const dir of above.reverse()) {
    try {
      await rmdir(path.join(workTree, dir));
    } catch {
      return;
    }
  }
}

/**
 * Makes sure that git can write a file, and says why not. Git would take away whatever stands in the
 * way, also a whole folder with files that no snapshot has. So this only lets it replace what is in
 * `saved`, and an empty folder.
 */
async function makeRoom(workTree: string, file: string, saved: ReadonlySet<string>): Promise<RestoreProblem | null> {
  try {
    for (const dir of foldersAbove(file)) {
      const kind = await kindOf(workTree, dir);
      if (kind === null) return null;
      if (kind === 'folder') continue;
      // A file or a link stands where the folder was. The link goes, not what it leads to.
      if (!saved.has(dir)) return 'unsaved';
      await unlink(path.join(workTree, dir));
      return null;
    }
    const kind = await kindOf(workTree, file);
    if (kind === 'file') return saved.has(file) ? null : 'unsaved';
    if (kind === 'folder') await rmdir(path.join(workTree, file));
    return null;
  } catch (error) {
    return ['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '') ? 'folder' : 'failed';
  }
}
