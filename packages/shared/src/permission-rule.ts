import { z } from 'zod';

/**
 * Permission rules as the SDK writes them in allowedTools: `WebSearch`, `Bash(npm test *)`,
 * `Edit(./**)`. Checked against SDK 0.3.337.
 */

/**
 * The SDK joins rules with commas and Claude Code splits them again at commas and spaces outside
 * parentheses, where the first ")" already closes and "\)" counts as ")". So
 * `Bash(echo "), Write, (")` arrives as three rules, and one of them allows Write everywhere.
 */
export function splitsApart(rule: string): boolean {
  let inside = false;
  for (const char of rule) {
    if (char === '(') inside = true;
    else if (char === ')') inside = false;
    else if (!inside && (char === ',' || /\s/.test(char))) return true;
  }
  return false;
}

export const PermissionRule = z
  .string()
  .min(1)
  .refine((rule) => !splitsApart(rule), 'a comma or space after a ")" would turn this into several rules');
export type PermissionRule = z.infer<typeof PermissionRule>;

const FILE_TOOLS = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'NotebookEdit'];

/**
 * Whether an allow rule opens the files of every session: a file tool without a path, or with an
 * absolute path (`//…`) that starts at the root of the disk or in /sessions.
 */
function opensEverySession(rule: string): boolean {
  const { toolName, ruleContent } = parseRule(rule);
  return FILE_TOOLS.includes(toolName) && (!ruleContent?.trim() || /^\/{2,}($|sessions(\/|$)|[^/]*[*?[{])/.test(ruleContent));
}

/** An entry of `allow` in an AGENT.md. Claude Code lets these calls through without asking app. */
export const AllowRule = PermissionRule.refine(
  (rule) => !opensEverySession(rule),
  'a file tool needs a path, such as "Edit(./**)": this rule would open the files of every workspace and session',
);

/** An entry of `tools`. To Claude Code `default`, in any case, means every built-in tool it has. */
export const ToolName = PermissionRule.refine((name) => name.toLowerCase() !== 'default', '"default" would turn on every built-in tool');

export type RuleValue = { toolName: string; ruleContent?: string };

export function formatRule({ toolName, ruleContent }: RuleValue): string {
  if (!ruleContent) return toolName;
  return `${toolName}(${ruleContent.replace(/[\\()]/g, '\\$&')})`;
}

export function parseRule(rule: string): RuleValue {
  const open = rule.indexOf('(');
  if (open < 0 || !rule.endsWith(')')) return { toolName: rule };
  return { toolName: rule.slice(0, open), ruleContent: rule.slice(open + 1, -1).replace(/\\([\\()])/g, '$1') };
}
