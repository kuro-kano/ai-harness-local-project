import { describe, expect, it } from 'vitest';
import { PermissionRule, formatRule, parseRule } from '../src/index.ts';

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
});
