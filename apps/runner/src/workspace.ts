import { createHash } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RPC_ERROR, RpcError, WorkspaceName } from '@harness/shared';
import type { WorkspaceCreateResult, WorkspaceScanResult } from '@harness/shared';
import type { ExecFn } from './claude-cli.ts';
import { GIT_SETTINGS, gitEnv } from './git-env.ts';
import { readStart } from './read-start.ts';

const HARNESS_IGNORE = '.harness/';
/** Only in a .gitignore that the harness makes: one that is there is the project's own. */
const NEW_IGNORE = `${HARNESS_IGNORE}\nnode_modules/\n`;

/** Folder of a workspace, guaranteed to be a direct child of the root. */
export function workspacePath(root: string, name: string): string {
  const parsed = WorkspaceName.safeParse(name);
  if (!parsed.success) throw new Error(`Invalid workspace name: ${JSON.stringify(name)}`);
  const resolvedRoot = path.resolve(root);
  const dir = path.resolve(resolvedRoot, parsed.data);
  if (path.dirname(dir) !== resolvedRoot) throw new Error(`Workspace path escapes the root: ${name}`);
  return dir;
}

/** Throws INVALID_PARAMS unless `cwd` is a real folder directly under the workspaces root. */
export async function assertWorkspaceDir(root: string, cwd: string): Promise<void> {
  const name = path.basename(cwd);
  const valid = WorkspaceName.safeParse(name).success && workspacePath(root, name) === cwd;
  // lstat: a symlink could point anywhere.
  const info = valid ? await lstat(cwd).catch(() => null) : null;
  if (!info?.isDirectory()) throw new RpcError(RPC_ERROR.INVALID_PARAMS, `cwd is not a workspace folder: ${JSON.stringify(cwd)}`);
}

/**
 * Left out at every depth, whatever .gitignore says and git lists, of the file list and of the
 * snapshots: git's own data, the harness's, and what a command installs or builds again. Not `dist`,
 * `build`, `target` and `vendor`, which can hold files that somebody wrote.
 */
export const SKIPPED_FOLDERS = [
  '.git',
  '.harness',
  'node_modules',
  '.pnpm-store',
  '.venv',
  'venv',
  '__pycache__',
  '.tox',
  '.next',
  '.nuxt',
  '.turbo',
  '.gradle',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
] as const;
const SKIPPED: ReadonlySet<string> = new Set(SKIPPED_FOLDERS);
/** Whether a relative path is one of those folders, or in one. */
export const isSkipped = (file: string) => file.split('/').some((part) => SKIPPED.has(part));

const SCAN_MAX_FILES = 2000;
const CLAUDE_MD_MAX_BYTES = 64 * 1024;

export type ScanDeps = { exec: ExecFn; env: NodeJS.ProcessEnv };

/**
 * workspace.scan: the file list and the root CLAUDE.md. The list is what git shows of the
 * workspace: tracked files that still exist, and untracked files that .gitignore (at any depth),
 * .git/info/exclude and the global excludes do not ignore. A folder that is not a repository is
 * walked instead. Symlinks are listed but never followed. The hash covers every path, also those
 * beyond the limit, and no content.
 */
export async function scanWorkspace(root: string, name: string, deps: ScanDeps): Promise<WorkspaceScanResult> {
  const dir = workspacePath(root, name);
  await assertWorkspaceDir(root, dir);
  const files = ((await gitFiles(dir, deps)) ?? (await walkFiles(dir))).filter((file) => !isSkipped(file));
  // Code unit order: the hash must not depend on the locale.
  files.sort();
  // Not a regular file (a symlink could lead out of the workspace): no CLAUDE.md.
  const claudeMd = await readStart(path.join(dir, 'CLAUDE.md'), CLAUDE_MD_MAX_BYTES);
  return {
    name,
    files: files.slice(0, SCAN_MAX_FILES),
    truncated: files.length > SCAN_MAX_FILES,
    treeHash: createHash('sha256').update(files.join('\0')).digest('hex'),
    claudeMd: claudeMd?.text ?? null,
    claudeMdTruncated: claudeMd?.truncated ?? false,
  };
}

/**
 * The files git shows in the workspace, or null when git cannot tell (no real `.git` folder, git
 * refuses the repository, no git): then the caller walks the folder, so a refusal never makes the
 * list empty.
 *
 * The workspace's own `.git/config` is read (an explicit GIT_DIR skips git's ownership check;
 * measured with git 2.39.5 and 2.53), so nothing from it may run a program or lead elsewhere:
 * - only a real `.git` folder: a `gitdir:` file or a symlink could name another repository;
 * - GIT_DIR and GIT_WORK_TREE are that folder and the workspace, whatever core.worktree says
 *   (`-c core.worktree` does not override the repository's value, the environment does);
 * - the settings and the environment of git-env.ts: no fsmonitor, which `ls-files` would run, and no
 *   fetch of a folder that a partial clone with a sparse index does not have, which would run the
 *   program that its remote names;
 * - no system or global config, and nothing written to the index.
 *
 * HOME and XDG_CONFIG_HOME stay the runner's, because the user's ignore file is found through them.
 */
async function gitFiles(dir: string, { exec, env }: ScanDeps): Promise<string[] | null> {
  const gitDir = path.join(dir, '.git');
  if (!(await lstat(gitDir).catch(() => null))?.isDirectory()) return null;
  const git = (args: readonly string[]) =>
    exec('git', ['-c', `safe.directory=${dir}`, ...GIT_SETTINGS, '-C', dir, 'ls-files', '-z', ...args], {
      env: {
        ...gitEnv({ gitDir, workTree: dir, searchPath: env.PATH, home: env.HOME }),
        ...(env.XDG_CONFIG_HOME !== undefined && { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME }),
        GIT_OPTIONAL_LOCKS: '0',
      },
      timeoutMs: 15_000,
    });
  try {
    const [listed, deleted] = await Promise.all([git(['--cached', '--others', '--exclude-standard']), git(['--deleted'])]);
    if (listed.exitCode !== 0 || deleted.exitCode !== 0) return null;
    const paths = (out: string) => out.split('\0').filter(Boolean);
    const gone = new Set(paths(deleted.stdout));
    // A file with a merge conflict is in the index more than once.
    return [...new Set(paths(listed.stdout))].filter((file) => !gone.has(file));
  } catch {
    return null;
  }
}

/** Every file under the folder, for a workspace that is not a git repository. */
async function walkFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(dir, relative), { withFileTypes: true }).catch((error: unknown) => {
      // A folder that an agent just removed, or that the runner may not read, does not fail the scan.
      if (relative === '') throw error;
      return [];
    });
    for (const entry of entries) {
      if (SKIPPED.has(entry.name)) continue;
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await walk(child);
      else files.push(child);
    }
  };
  await walk('');
  return files;
}

/**
 * workspace.create: makes workspaces/<name> (or adopts an existing folder), runs
 * `git init` when it is not a repository yet, and makes sure .gitignore lists .harness/
 * (uploads and harness files never end up in the user's commits). One that it makes itself lists
 * node_modules/ too.
 */
export async function createWorkspace(
  root: string,
  name: string,
  deps: { exec: ExecFn; env: NodeJS.ProcessEnv },
): Promise<WorkspaceCreateResult> {
  const dir = workspacePath(root, name);
  await mkdir(path.resolve(root), { recursive: true });

  const created = await mkdir(dir).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      return false;
    },
  );
  if (!created) {
    // lstat: a symlink could point anywhere, so it is not adopted.
    const info = await lstat(dir);
    if (!info.isDirectory()) throw new Error(`${name} exists and is not a folder`);
  }

  let gitInitialized = false;
  const hasGit = await lstat(path.join(dir, '.git')).then(
    () => true,
    () => false,
  );
  if (!hasGit) {
    const result = await deps.exec('git', ['init', '--quiet', dir], { env: deps.env, timeoutMs: 15_000 });
    if (result.exitCode !== 0) throw new Error(`git init failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
    gitInitialized = true;
  }

  await ensureGitignore(path.join(dir, '.gitignore'));
  return { name, path: dir, created, gitInitialized };
}

export async function ensureGitignore(file: string): Promise<void> {
  let current: string;
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('.gitignore is not a regular file');
    current = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await writeFile(file, NEW_IGNORE, { flag: 'wx' });
    return;
  }
  const lines = current.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === '.harness' || l === '.harness/' || l === '/.harness' || l === '/.harness/')) return;
  const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
  await appendFile(file, `${prefix}${HARNESS_IGNORE}\n`, 'utf8');
}
