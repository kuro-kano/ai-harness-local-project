import path from 'node:path';
import { z } from 'zod';
import { PermissionRule, formatRule, parseRule } from '@harness/shared';
import type { PermissionRequestParams } from '@harness/shared';

const AddAllowRules = z.object({
  type: z.literal('addRules'),
  behavior: z.literal('allow'),
  rules: z.array(z.object({ toolName: z.string().min(1), ruleContent: z.string().optional() })),
});

/** Covers Write and NotebookEdit too; `Write(./**)` does nothing (SDK 0.3.337). */
const EDIT_WORKSPACE = 'Edit(./**)';
const WRITES_FILES = ['Write', 'Edit', 'NotebookEdit'];
/** They ask only outside the workspace, and the SDK then suggests the whole folder, for a Bash command that reads there too. */
const READS_FILES = ['Read', 'Glob', 'Grep'];

type Call = Pick<PermissionRequestParams, 'toolName' | 'input' | 'suggestions' | 'suppressAlwaysAllowRule' | 'blockedPath'>;

/**
 * The rules "always for this agent" would store, or null when it must not be offered (DESIGN.md
 * "การ์ด approval"): the rules the SDK suggests, otherwise the workspace for a file that is
 * written there, the exact Bash command, or the name of a tool that takes no path. The SDK's
 * other suggestions (a mode, more directories) are not rules. `cwd` is the session's workspace.
 */
export function alwaysRules(params: Call, cwd: string): string[] | null {
  if (params.suppressAlwaysAllowRule) return null;
  if (READS_FILES.includes(params.toolName)) return null;
  if (WRITES_FILES.includes(params.toolName) && !writesInside(params, cwd)) return null;
  const suggested = (params.suggestions ?? []).flatMap((s) => {
    const parsed = AddAllowRules.safeParse(s);
    return parsed.success ? parsed.data.rules.map(formatRule) : [];
  });
  const rules = suggested.length > 0 ? [...new Set(suggested)] : fallback(params.toolName, params.input);
  // A rule Claude Code would split apart could allow something else entirely.
  return rules?.every((rule) => PermissionRule.safeParse(rule).success && !opensFiles(rule)) ? rules : null;
}

/** Any read rule, and a write rule without a path: that one covers every file the runner can reach. */
const opensFiles = (rule: string) => READS_FILES.includes(parseRule(rule).toolName) || WRITES_FILES.includes(rule);

function fallback(toolName: string, input: Record<string, unknown>): string[] | null {
  if (WRITES_FILES.includes(toolName)) return [EDIT_WORKSPACE];
  if (toolName !== 'Bash') return [toolName];
  const { command } = input;
  // "*" in a rule matches anything, so such a command has no exact rule.
  if (typeof command !== 'string' || !command.trim() || command.includes('*')) return null;
  return [formatRule({ toolName, ruleContent: command })];
}

/** By the path alone, because app cannot see the files. Claude Code reports where a symlink leads as blockedPath. */
function writesInside({ toolName, input, blockedPath }: Call, cwd: string): boolean {
  const file = toolName === 'NotebookEdit' ? input.notebook_path : input.file_path;
  if (typeof file !== 'string' || !file) return false;
  return [file, ...(blockedPath ? [blockedPath] : [])].every((p) => path.posix.resolve(cwd, p).startsWith(`${path.posix.resolve(cwd)}/`));
}
