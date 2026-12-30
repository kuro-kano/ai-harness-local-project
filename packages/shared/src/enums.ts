import { z } from 'zod';

/** Every enum in DESIGN.md "Core concepts" and "Data model & interfaces". */

export const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type Effort = z.infer<typeof Effort>;

/** The Planner only runs at xhigh or high. */
export const PlannerEffort = z.enum(['xhigh', 'high']);
export type PlannerEffort = z.infer<typeof PlannerEffort>;

export const TaskStatus = z.enum(['planning', 'running', 'waiting', 'idle', 'done', 'cancelled']);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const SessionRole = z.enum(['main', 'worker']);
export type SessionRole = z.infer<typeof SessionRole>;

/** `mock` is the gateway's test provider; real sessions are anthropic or ollama. */
export const Provider = z.enum(['anthropic', 'ollama', 'mock']);
export type Provider = z.infer<typeof Provider>;

export const SessionStatus = z.enum([
  'queued',
  'running',
  'waiting',
  'idle',
  'limited',
  'done',
  'error',
  'interrupted',
]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const PlanStatus = z.enum(['proposed', 'approved', 'superseded', 'cancelled']);
export type PlanStatus = z.infer<typeof PlanStatus>;

/** `tasks.planner_status`: how the latest draft went. Null when the Planner was skipped. */
export const PlannerStatus = z.enum(['drafting', 'ready', 'stopped', 'failed']);
export type PlannerStatus = z.infer<typeof PlannerStatus>;

export const PlannerTurnRole = z.enum(['user', 'assistant']);
export type PlannerTurnRole = z.infer<typeof PlannerTurnRole>;

export const MailboxType = z.enum(['brief', 'instruction', 'report', 'question', 'answer', 'held', 'approval_result']);
export type MailboxType = z.infer<typeof MailboxType>;

export const ApprovalKind = z.enum(['tool', 'question', 'plan_delta', 'budget']);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

export const PermissionDecision = z.enum(['allow', 'deny']);
export type PermissionDecision = z.infer<typeof PermissionDecision>;

/**
 * The plan windows we keep. The SDK also names overage windows, which are ignored, except for how much of
 * Fable's share of the plan is used: that is `fable_share` here, whichever field it came in.
 */
export const PlanLimitWindow = z.enum(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'fable_share']);
export type PlanLimitWindow = z.infer<typeof PlanLimitWindow>;

/** `status` of the SDK's rate_limit_event (SDKRateLimitInfo). */
export const PlanLimitStatus = z.enum(['allowed', 'allowed_warning', 'rejected']);
export type PlanLimitStatus = z.infer<typeof PlanLimitStatus>;

export const AuthMode = z.enum(['subscription', 'api_key']);
export type AuthMode = z.infer<typeof AuthMode>;

/**
 * How a session reaches its model: `plan` = Claude Code with the plan login (subscription
 * mode), `gateway` = the Model Gateway with a session token (Ollama, and Claude in api_key mode).
 */
export const SessionAuth = z.enum(['plan', 'gateway']);
export type SessionAuth = z.infer<typeof SessionAuth>;

/** Who metered a usage row. The daily cap sums only `gateway` rows. */
export const UsageSource = z.enum(['gateway', 'sdk']);
export type UsageSource = z.infer<typeof UsageSource>;

export const AgentRole = z.enum(['main', 'worker', 'both']);
export type AgentRole = z.infer<typeof AgentRole>;

/** The permission modes AGENT.md may use (a subset of the SDK's PermissionMode). */
export const PermissionMode = z.enum(['default', 'acceptEdits', 'dontAsk']);
export type PermissionMode = z.infer<typeof PermissionMode>;

/**
 * The mode a session runs in: its agent's, or the SDK's `auto` while the user has auto-accept on
 * (DESIGN.md "อนุมัติอัตโนมัติ"). `auto` is never an agent's own, and `bypassPermissions` is nobody's.
 */
export const SessionPermissionMode = z.enum([...PermissionMode.options, 'auto']);
export type SessionPermissionMode = z.infer<typeof SessionPermissionMode>;

export const SystemPromptKind = z.enum(['custom', 'claude_code']);
export type SystemPromptKind = z.infer<typeof SystemPromptKind>;

export const ThemePreference = z.enum(['system', 'dark', 'light']);
export type ThemePreference = z.infer<typeof ThemePreference>;
