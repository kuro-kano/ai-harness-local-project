import path from 'node:path';
import type { PermissionRequestParams } from '@harness/shared';

const SEARCHES = ['Glob', 'Grep'];
const FILE_TOOLS = ['Read', 'Write', 'Edit', 'NotebookEdit', ...SEARCHES];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

type Call = Pick<PermissionRequestParams, 'id' | 'toolName' | 'input' | 'blockedPath'>;

/**
 * Whether a call that asks for permission reaches the files of another session, or a search
 * starts in a folder above them. The session's own folder is not refused.
 * By the paths alone, because app cannot see the files: Claude Code reports where a symlink leads,
 * and the path a Bash command opens when it can tell, as blockedPath. A program run by Bash can
 * still open them (DESIGN.md "ข้อจำกัดที่รู้แล้ว").
 */
export function reachesOtherSessions({ id, toolName, input, blockedPath }: Call, cwd: string, sessionsDir: string): boolean {
  const root = path.posix.resolve(sessionsDir);
  const own = path.posix.join(root, id);
  const paths = [...(FILE_TOOLS.includes(toolName) ? namedPaths(toolName, input, cwd) : []), ...(blockedPath ? [path.posix.resolve(cwd, blockedPath)] : [])];
  if (paths.some((p) => (within(p, root) && !within(p, own)) || (SEARCHES.includes(toolName) && within(root, p)))) return true;
  return typeof input.command === 'string' && namesOtherSession(input.command, id, root);
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

function namedPaths(toolName: string, input: Record<string, unknown>, cwd: string): string[] {
  const text = (value: unknown) => (typeof value === 'string' && value ? [value] : []);
  const named = [input.file_path, input.notebook_path, input.path].flatMap(text).map((p) => path.posix.resolve(cwd, p));
  if (toolName !== 'Glob') return named;
  // The folder a pattern starts in: `/sessions/**/*.jsonl` searches /sessions.
  const folders = text(input.pattern).map((pattern) => pattern.replace(/[*?[{].*$/s, '').replace(/[^/]*$/, ''));
  return [...named, ...folders.map((folder) => path.posix.resolve(named[0] ?? cwd, folder))];
}

/**
 * `cd <folder> && cat *` comes without a blockedPath. Only with an id: "/sessions" alone is also a
 * common URL path. A Planner's folder is `planner-<task id>` (DESIGN.md "Planner").
 */
function namesOtherSession(command: string, id: string, root: string): boolean {
  const folder = new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/((?:planner-)?${UUID})`, 'gi');
  return [...command.matchAll(folder)].some((match) => match[1]!.toLowerCase() !== id.toLowerCase());
}
