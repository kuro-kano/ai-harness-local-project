import { appendFile, lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { WorkspaceName } from '@harness/shared';
import type { WorkspaceCreateResult } from '@harness/shared';
import type { ExecFn } from './claude-cli.ts';

const HARNESS_IGNORE = '.harness/';

/** Folder of a workspace, guaranteed to be a direct child of the root. */
export function workspacePath(root: string, name: string): string {
  const parsed = WorkspaceName.safeParse(name);
  if (!parsed.success) throw new Error(`Invalid workspace name: ${JSON.stringify(name)}`);
  const resolvedRoot = path.resolve(root);
  const dir = path.resolve(resolvedRoot, parsed.data);
  if (path.dirname(dir) !== resolvedRoot) throw new Error(`Workspace path escapes the root: ${name}`);
  return dir;
}

/**
 * workspace.create: makes workspaces/<name> (or adopts an existing folder), runs
 * `git init` when it is not a repository yet, and makes sure .gitignore lists .harness/
 * (uploads and harness files never end up in the user's commits).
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
  let current = '';
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('.gitignore is not a regular file');
    current = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lines = current.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === '.harness' || l === '.harness/' || l === '/.harness' || l === '/.harness/')) return;
  const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
  await appendFile(file, `${prefix}${HARNESS_IGNORE}\n`, 'utf8');
}
