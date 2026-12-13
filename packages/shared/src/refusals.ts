/**
 * What the agent gets when the harness itself refuses a call: the runner's hook, or app when Claude
 * Code asks (DESIGN.md "โฟลเดอร์ของ session"). The web shows these as refused, not as errors.
 */
export const OTHER_SESSIONS_REFUSAL = 'The files of other sessions are off limits. Use a path that does not include them.';

/** For a path outside the session's workspace. It names the workspace, so that the agent knows where it may work. */
export const OUTSIDE_REFUSAL = "File tools only reach this session's workspace";
export const outsideRefusal = (workspace: string) => `${OUTSIDE_REFUSAL}, ${workspace}. Use a path inside it.`;

/** For a path that cannot be followed to a file. The reason comes after it. */
export const UNCHECKED_REFUSAL = 'The path could not be checked';

/**
 * Claude Code's words before the reason of a PreToolUse hook that denies a call. They say "error",
 * but a hook that really fails does not stop the call. The runner's hook is the only one a session has.
 */
const HOOK_DENIED = /^PreToolUse:\S+ hook error: /;

/** The reason in the result of a call that the harness refused; null for any other result. */
export function harnessRefusal(output: string): string | null {
  const reason = output.replace(HOOK_DENIED, '');
  return reason !== output || output === OTHER_SESSIONS_REFUSAL ? reason : null;
}
