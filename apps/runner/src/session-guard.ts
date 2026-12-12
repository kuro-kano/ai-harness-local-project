import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { OTHER_SESSIONS_REFUSAL, inOtherSession, namedPaths, reachesOtherSessions, within } from '@harness/shared/session-files';

/** More links than this in one path is a loop. */
const MAX_LINKS = 40;

const deny = (permissionDecisionReason: string): HookJSONOutput => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason },
});

type GuardedSession = {
  id: string;
  /** Holds one folder per session. */
  sessionsDir: string;
  home: string | undefined;
  /** The only folder file tools may use, beside the session's own in sessionsDir. Not set: anywhere but other sessions' folders. */
  workspace?: string;
};

/** What a file tool gets for a path outside the session's workspace, so that the agent knows where it may work. */
export const outsideRefusal = (workspace: string) => `File tools only reach this session's workspace, ${workspace}. Use a path inside it.`;

/**
 * A PreToolUse hook that keeps file tools in the session's own folders (DESIGN.md "โฟลเดอร์ของ
 * session"): never the folder of another session and, with a workspace, nothing outside that and the
 * session's own folder, where Claude Code keeps its long tool results and plan files. It sees every
 * call, also those Claude Code allows without asking: in `auto` mode Read, Glob and Grep open any
 * file, and a deny rule cannot say "every folder but mine". Unlike app it sees the files, so it
 * follows symlinks. It decides nothing else: `{}` leaves the call to the rules and the mode. Of Bash
 * it sees only the command. P5 adds the rest (a sandbox, and a log).
 *
 * Not the SDK's `permissions.blockReadsOutsideWorkingDirectories`: that also asks about every Bash
 * command that names a path outside, in `auto` too (DESIGN.md "ความต่างของ SDK" row 30).
 */
export function sessionGuard({ id, sessionsDir, home, workspace }: GuardedSession): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const { tool_name: toolName, cwd } = input;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    try {
      if (reachesOtherSessions({ id, toolName, input: toolInput }, cwd, sessionsDir)) return deny(OTHER_SESSIONS_REFUSAL);
      const root = await realOf(sessionsDir);
      const own = workspace === undefined ? null : [await realOf(workspace), path.join(root, id)];
      for (const named of namedPaths(toolName, toolInput, cwd, home)) {
        const real = await realOf(named);
        if (inOtherSession(toolName, named, id, sessionsDir) || inOtherSession(toolName, real, id, root)) return deny(OTHER_SESSIONS_REFUSAL);
        if (own && !own.some((folder) => within(real, folder))) return deny(outsideRefusal(workspace!));
      }
      return {};
    } catch (error) {
      // Claude Code goes on when a hook fails, so a path that cannot be checked is refused here.
      return deny(`The path could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/** Where a path leads, also when its last parts do not exist yet (a new file, or a link to one). */
export async function realOf(p: string, links = MAX_LINKS): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return p;
    const target = await readlink(p).catch(() => null);
    if (target !== null && links === 0) throw new Error(`too many symbolic links in ${p}`);
    const folder = await realOf(parent, links);
    return target === null ? path.join(folder, path.basename(p)) : realOf(path.resolve(folder, target), links - 1);
  }
}
