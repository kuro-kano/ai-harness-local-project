import path from 'node:path';
import type { PermissionRequestParams } from './rpc/methods.ts';

/**
 * Which tool calls reach the files of another session (DESIGN.md "โฟลเดอร์ของ session"). app uses it
 * for calls that ask for permission, the runner for every call. Node only: imported as
 * `@harness/shared/session-files`, never from the package's main entry, which the browser loads too.
 */

/** The folder beside those of the sessions that holds the snapshots of every workspace (DESIGN.md "ย้อนไฟล์ (undo)"). */
export const SNAPSHOTS_FOLDER = 'snapshots';

const SEARCHES = ['Glob', 'Grep'];
const FILE_TOOLS = ['Read', 'Write', 'Edit', 'NotebookEdit', ...SEARCHES];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

type Call = Pick<PermissionRequestParams, 'id' | 'toolName' | 'input' | 'blockedPath'>;

/**
 * Whether a call reaches the files of another session, or a search starts in a folder above them.
 * The session's own folder is not refused. By the paths alone, because app cannot see the files:
 * Claude Code reports where a symlink leads, and the path a Bash command opens when it can tell, as
 * blockedPath. A program run by Bash can still open them (DESIGN.md "ข้อจำกัดที่รู้แล้ว").
 */
export function reachesOtherSessions({ id, toolName, input, blockedPath }: Call, cwd: string, sessionsDir: string): boolean {
  const paths = [...namedPaths(toolName, input, cwd), ...(blockedPath ? [path.posix.resolve(cwd, blockedPath)] : [])];
  if (paths.some((p) => inOtherSession(toolName, p, id, sessionsDir))) return true;
  return typeof input.command === 'string' && namesOtherSession(input.command, id, path.posix.resolve(sessionsDir));
}

/** Whether one absolute path is in the folder of another session, or a search from it covers one. */
export function inOtherSession(toolName: string, p: string, id: string, sessionsDir: string): boolean {
  const root = path.posix.resolve(sessionsDir);
  return (within(p, root) && !within(p, path.posix.join(root, id))) || (SEARCHES.includes(toolName) && within(root, p));
}

/** Whether an absolute path is a folder or something in it. */
export const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

/**
 * The absolute paths a file tool's input names; none for other tools. Read as Claude Code reads them:
 * without the spaces around a path, with `~` as `home` where that is known, and a search without a
 * path in the current folder.
 */
export function namedPaths(toolName: string, input: Record<string, unknown>, cwd: string, home?: string): string[] {
  if (!FILE_TOOLS.includes(toolName)) return [];
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? [value.trim()] : []);
  const expand = (p: string) => (home !== undefined && (p === '~' || p.startsWith('~/')) ? path.posix.join(home, p.slice(1)) : p);
  const named = [input.file_path, input.notebook_path, input.path].flatMap(text).map((p) => path.posix.resolve(cwd, expand(p)));
  if (SEARCHES.includes(toolName) && named.length === 0) named.push(path.posix.resolve(cwd));
  if (toolName !== 'Glob') return named;
  // The folder a pattern starts in: `/sessions/**/*.jsonl` searches /sessions.
  const folders = text(input.pattern).map((pattern) => expand(pattern).replace(/[*?[{].*$/s, '').replace(/[^/]*$/, ''));
  return [...named, ...folders.map((folder) => path.posix.resolve(named[0] ?? cwd, folder))];
}

/**
 * `cd <folder> && cat *` comes without a blockedPath. Only with an id, or with the folder of the
 * snapshots: "/sessions" alone is also a common URL path. A Planner's folder is `planner-<task id>`
 * (DESIGN.md "Planner").
 */
function namesOtherSession(command: string, id: string, root: string): boolean {
  const folder = new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/((?:planner-)?${UUID}|${SNAPSHOTS_FOLDER}(?![\\w-]))`, 'gi');
  return [...command.matchAll(folder)].some((match) => match[1]!.toLowerCase() !== id.toLowerCase());
}
