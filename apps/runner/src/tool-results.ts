import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { RPC_ERROR, RpcError, SAVED_OUTPUT_PATH } from '@harness/shared';
import type { ToolResultFile } from '@harness/shared';
import { readStart } from './read-start.ts';

/** Most of one file that is sent to app (DESIGN.md "ผลลัพธ์ที่ยาวเกิน"). */
export const TOOL_RESULT_MAX_BYTES = 2 * 1024 * 1024;

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SAVED = new RegExp(`^${SAVED_OUTPUT_PATH}$`);

const real = (p: string) => realpath(p).catch(() => null);

/**
 * session.readToolResult: the text of a tool output that Claude Code saved to a file. Only files in
 * the session's own tool-results folders, with a name that Claude Code gives them. Both sides are
 * compared by where they really lead, because the agent can write in its folder: a link there opens
 * nothing outside it. The answer is the same for a path that is not allowed and for one that does
 * not exist.
 */
export async function readToolResult(sessionsDir: string, id: string, file: string): Promise<ToolResultFile> {
  const own = await ownFolder(sessionsDir, id);
  const target = path.isAbsolute(file) ? await real(file) : null;
  const allowed = own !== null && target !== null && target.startsWith(own) && SAVED.test(target.slice(own.length));
  const saved = allowed ? await readStart(target, TOOL_RESULT_MAX_BYTES) : null;
  if (!saved) throw new RpcError(RPC_ERROR.INVALID_PARAMS, 'The session has no such saved tool output.');
  return saved;
}

/** The real path of a session's folder; null when it is not there, or is itself a link to another one. */
async function ownFolder(sessionsDir: string, id: string): Promise<string | null> {
  if (!SESSION_ID.test(id)) return null;
  const [root, own] = await Promise.all([real(sessionsDir), real(path.join(sessionsDir, id))]);
  return root !== null && own === path.join(root, id) ? own : null;
}
