import { describe, expect, it } from 'vitest';
import { AllowRule, PermissionRule, formatRule, parseRule } from '../src/index.ts';

describe('permission rules', () => {
  it.each([
    ['WebSearch', { toolName: 'WebSearch' }],
    ['Edit(./**)', { toolName: 'Edit', ruleContent: './**' }],
    ['Bash(node -e "f\\(1, 2\\)")', { toolName: 'Bash', ruleContent: 'node -e "f(1, 2)"' }],
    ['Bash(echo a\\\\b)', { toolName: 'Bash', ruleContent: 'echo a\\b' }],
  ])('%s can be written and read back', (rule, value) => {
    expect(formatRule(value)).toBe(rule);
    expect(parseRule(rule)).toEqual(value);
    expect(PermissionRule.safeParse(rule).success).toBe(true);
  });

  it.each(['Bash(echo "), Write, (")', 'Bash(echo "\\) Write \\(")', 'Read, Write', 'Bash(a)\n,Write', ''])('refuses %j, which Claude Code would read as several rules', (rule) => {
    expect(PermissionRule.safeParse(rule).success).toBe(false);
  });

  // The contract test shows what these rules open in the real Claude Code.
  it.each(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'NotebookEdit', 'Read()', 'Read( )', 'Read(//**)', 'Read(//*)', 'Edit(///**)', 'Read(//s*/**)', 'Read(//sessions/**)', 'Read(//sessions)'])(
    '%s is not an allow rule: it opens the files of every session',
    (rule) => {
      expect(AllowRule.safeParse(rule).success).toBe(false);
      expect(PermissionRule.safeParse(rule).success).toBe(true);
    },
  );

  it.each(['Edit(./**)', 'Read(docs/**)', 'Read(//workspaces/other/**)', 'Read(//sessions-old/**)', 'Bash(git diff *)', 'WebFetch', 'mcp__harness__*'])('%s is an allow rule', (rule) => {
    expect(AllowRule.safeParse(rule).success).toBe(true);
  });
});
