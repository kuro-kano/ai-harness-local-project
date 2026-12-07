import { z } from 'zod';
import { PermissionRule, formatRule } from '@harness/shared';
import type { PermissionRequestParams } from '@harness/shared';

const AddAllowRules = z.object({
  type: z.literal('addRules'),
  behavior: z.literal('allow'),
  rules: z.array(z.object({ toolName: z.string().min(1), ruleContent: z.string().optional() })),
});

/**
 * The rules "always for this agent" would store, or null when it must not be offered (DESIGN.md
 * "การ์ด approval"): the rules the SDK suggests, otherwise the exact Bash command, or the name of
 * any other tool. The SDK's other suggestions (a mode, more directories) are not rules.
 */
export function alwaysRules(params: Pick<PermissionRequestParams, 'toolName' | 'input' | 'suggestions' | 'suppressAlwaysAllowRule'>): string[] | null {
  if (params.suppressAlwaysAllowRule) return null;
  const suggested = (params.suggestions ?? []).flatMap((s) => {
    const parsed = AddAllowRules.safeParse(s);
    return parsed.success ? parsed.data.rules.map(formatRule) : [];
  });
  const rules = suggested.length > 0 ? [...new Set(suggested)] : fallback(params.toolName, params.input);
  // A rule Claude Code would split apart could allow something else entirely.
  return rules?.every((rule) => PermissionRule.safeParse(rule).success) ? rules : null;
}

function fallback(toolName: string, input: Record<string, unknown>): string[] | null {
  if (toolName !== 'Bash') return [toolName];
  const { command } = input;
  // "*" in a rule matches anything, so such a command has no exact rule.
  if (typeof command !== 'string' || !command.trim() || command.includes('*')) return null;
  return [formatRule({ toolName, ruleContent: command })];
}
