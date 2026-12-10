import { z } from 'zod';
import { AgentRole, Effort, PermissionMode, SystemPromptKind } from './enums.ts';
import type { SessionRole } from './enums.ts';
import { OLLAMA_PREFIX } from './models.ts';
import { AllowRule, PermissionRule, ToolName } from './permission-rule.ts';

export const AGENT_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Also the folder name under agents/, so the pattern keeps paths inside it. */
export const AgentName = z.string().regex(AGENT_NAME_RE, 'lowercase letters, digits and "-", starting with a letter');
export type AgentName = z.infer<typeof AgentName>;

/** Budget of a session whose AGENT.md has no `budget_usd`. The seeded agents state the same amount. */
export const DEFAULT_SESSION_BUDGET_USD = 5;

/**
 * Front-matter of agents/<name>/AGENT.md (DESIGN.md "AGENT.md").
 * `tools` is a list of tool names or `claude_code` for CLAUDE_CODE_TOOLS.
 */
export const AgentFrontmatter = z
  .strictObject({
    name: AgentName,
    description: z.string().min(1),
    role: AgentRole,
    model: z.string().min(1),
    effort: Effort.optional(),
    system_prompt: SystemPromptKind,
    tools: z.union([z.literal('claude_code'), z.array(ToolName)], 'must be claude_code or a list of tool names without "default"'),
    allow: z.array(AllowRule).default([]),
    deny: z.array(PermissionRule).default([]),
    permission_mode: PermissionMode,
    mcp: z.array(z.string().min(1)).default([]),
    max_turns: z.number().int().positive().optional(),
    budget_usd: z.number().positive().default(DEFAULT_SESSION_BUDGET_USD),
  })
  .superRefine((agent, ctx) => {
    const local = agent.model.startsWith(OLLAMA_PREFIX);
    if (local && agent.effort !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['effort'], message: 'effort is not used with ollama models' });
    }
    if (!local && agent.effort === undefined) {
      // Opus 5.5 defaults to medium, so Claude agents always state their effort.
      ctx.addIssue({ code: 'custom', path: ['effort'], message: 'effort is required for Claude models' });
    }
  });
export type AgentFrontmatter = z.infer<typeof AgentFrontmatter>;

/** Whether an agent with this role may run a session of that role. Sessions and plans use this one rule. */
export function canRunAs(agentRole: AgentRole, sessionRole: SessionRole): boolean {
  return agentRole === 'both' || agentRole === sessionRole;
}

/** A loaded agent: front-matter plus the Markdown body (the instructions). */
export type AgentDefinition = AgentFrontmatter & { body: string };
