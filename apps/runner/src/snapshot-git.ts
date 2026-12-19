import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SKIPPED_FOLDERS } from './workspace.ts';

/**
 * Git for the snapshots (DESIGN.md "ย้อนไฟล์ (undo)"). Agents write the workspace, also its `.git`, so
 * nothing in there may tell this git what to run or where to read and write:
 * - its repository is the harness's own folder. GIT_DIR names it, so git never looks for another one
 *   and never reads the workspace's `.git`;
 * - no system or global config, and no file from a home folder: HOME is that same folder;
 * - the environment is built from nothing, so no GIT_* variable of the runner gets through;
 * - no fsmonitor, no hook, no transport and no fetch of a missing object. Filters and diff drivers
 *   need a config that names their program, and there is none;
 * - nothing goes into a repository inside the workspace. The snapshots do not record one either
 *   (snapshots.ts), because `git status` would run git in there, which reads that config.
 */
const SETTINGS = [
  'core.fsmonitor=false',
  'core.hooksPath=/dev/null',
  'diff.ignoreSubmodules=all',
  'submodule.recurse=false',
  // Old snapshots are pruned by the runner, one thing at a time.
  'gc.auto=0',
  'maintenance.auto=false',
].flatMap((setting) => ['-c', setting]);

/** Who the commits of the snapshots are by. Git wants a name, and nobody reads it. */
const IDENTITY = { GIT_AUTHOR_NAME: 'harness', GIT_AUTHOR_EMAIL: 'harness@localhost', GIT_COMMITTER_NAME: 'harness', GIT_COMMITTER_EMAIL: 'harness@localhost' };

const FILES: Record<string, string> = {
  HEAD: 'ref: refs/heads/none\n',
  config: '[core]\n\trepositoryformatversion = 0\n\tbare = false\n',
  // It beats every .gitattributes in the workspace: files are saved and restored byte for byte.
  'info/attributes': '* -text -eol -crlf -ident -filter -working-tree-encoding\n',
  // For speed. A .gitignore in the workspace beats it, so snapshots.ts leaves them out again.
  'info/exclude': SKIPPED_FOLDERS.map((name) => `${name}\n`).join(''),
};

/** How long git gets to end by itself before it is killed. */
const KILL_AFTER_MS = 2000;

export type SnapshotRepo = {
  /** The harness's git folder of this workspace. */
  gitDir: string;
  /** The workspace. */
  workTree: string;
  /** PATH of the runner, where git is found. */
  searchPath: string | undefined;
};

/** Makes the git folder, or puts it right: what git reads first is written again, and locks of a git that was killed go. */
export async function prepareRepo({ gitDir }: SnapshotRepo): Promise<void> {
  const refs = path.join(gitDir, 'refs', 'snapshots');
  for (const dir of [path.join(gitDir, 'objects'), path.join(gitDir, 'info'), refs]) await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(FILES)) await writeFile(path.join(gitDir, name), text);
  for (const dir of [gitDir, refs]) {
    for (const name of await readdir(dir)) if (name.endsWith('.lock')) await rm(path.join(dir, name), { force: true });
  }
}

/**
 * Runs git and resolves with its output. It rejects when git fails, and when `signal` stops it, but
 * never before the process is gone: nothing reads or writes the workspace after the answer.
 */
export async function snapshotGit(
  { gitDir, workTree, searchPath }: SnapshotRepo,
  args: readonly string[],
  { signal, input = '', index }: { signal?: AbortSignal; input?: string; /** Another index file than the folder's own. */ index?: string } = {},
): Promise<Buffer> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...SETTINGS, ...args], {
      cwd: workTree,
      env: {
        ...(searchPath !== undefined && { PATH: searchPath }),
        HOME: gitDir,
        LANG: 'C.UTF-8',
        GIT_DIR: gitDir,
        GIT_WORK_TREE: workTree,
        ...(index !== undefined && { GIT_INDEX_FILE: index }),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0',
        ...IDENTITY,
      },
      stdio: 'pipe',
    });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
    // It ended before it read everything: its exit code says why.
    child.stdin.on('error', () => {}).end(input);

    let killer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    };
    signal?.addEventListener('abort', stop, { once: true });
    const done = () => {
      clearTimeout(killer);
      signal?.removeEventListener('abort', stop);
    };
    child.on('error', (error) => {
      done();
      reject(error);
    });
    child.on('close', (code) => {
      done();
      if (signal?.aborted) reject(signal.reason as Error);
      else if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new Error(`git ${args[0]} failed (${code ?? 'killed'}): ${stderr.trim().slice(0, 500)}`));
    });
  });
}
