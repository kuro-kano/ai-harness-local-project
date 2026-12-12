import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { OTHER_SESSIONS_REFUSAL, inOtherSession, namedPaths, reachesOtherSessions } from '@harness/shared/session-files';

/** More links than this in one path is a loop. */
const MAX_LINKS = 40;

const deny = (permissionDecisionReason: string): HookJSONOutput => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason },
});

/**
 * A PreToolUse hook that refuses calls into the folders of other sessions (DESIGN.md "โฟลเดอร์ของ
 * session"). It sees every call, also those Claude Code allows without asking: in `auto` mode Read,
 * Glob and Grep open any file, and a deny rule cannot say "every session's folder but mine". Unlike
 * app it sees the files, so it follows symlinks. It decides nothing else: `{}` leaves the call to
 * the rules and the mode. P5 adds the rest (only `/workspaces`, and a log).
 */
export function otherSessionsGuard(id: string, sessionsDir: string, home: string | undefined): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const { tool_name: toolName, cwd } = input;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    try {
      if (reachesOtherSessions({ id, toolName, input: toolInput }, cwd, sessionsDir)) return deny(OTHER_SESSIONS_REFUSAL);
      const root = await realOf(sessionsDir);
      for (const named of namedPaths(toolName, toolInput, cwd, home)) {
        if (inOtherSession(toolName, named, id, sessionsDir) || inOtherSession(toolName, await realOf(named), id, root)) return deny(OTHER_SESSIONS_REFUSAL);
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
