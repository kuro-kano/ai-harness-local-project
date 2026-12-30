import { z } from 'zod';
import { Effort, PermissionMode, SessionAuth, SessionPermissionMode, SessionRole } from './enums.ts';
import { PermissionRule, ToolName } from './permission-rule.ts';

/**
 * What app sends with session.start: every query() option the runner needs, already
 * decided by app (DESIGN.md "runner ↔ app"). Names follow the Agent SDK's `Options`
 * (checked against @anthropic-ai/claude-agent-sdk 0.3.358).
 */

/**
 * Built-in tools that start agents, schedule work, talk to other sessions or write to the
 * claude.ai account outside the harness. Every session denies them: app puts them in
 * disallowedTools and the runner adds them again.
 */
export const ALWAYS_DENIED_TOOLS = [
  'Agent',
  'Workflow',
  'RemoteTrigger',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'SendMessage',
  'ListAgents',
  'DesignSync',
] as const;

/**
 * Other processes' environments. Denied like the tools above. A Read rule also covers Glob, Grep,
 * Write and Edit, but not what a program run by Bash opens (DESIGN.md "ข้อจำกัดที่รู้แล้ว").
 */
export const ALWAYS_DENIED_PATHS = ['Read(//proc/**)'] as const;

export const ALWAYS_DENIED = [...ALWAYS_DENIED_TOOLS, ...ALWAYS_DENIED_PATHS] as const;

/**
 * What `tools: claude_code` in an AGENT.md stands for: the claude_code preset of SDK 0.3.358
 * without ALWAYS_DENIED_TOOLS. A list and not the preset itself, because Anthropic can add tools
 * to the preset from its server. The contract test fails when the two differ: decide for each new
 * tool whether it belongs here or above.
 */
export const CLAUDE_CODE_TOOLS = [
  'AskUserQuestion',
  'Bash',
  'Edit',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Monitor',
  'NotebookEdit',
  'Read',
  'ReportFindings',
  'Skill',
  'TaskStop',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Write',
] as const;

/**
 * Whether a session with these tools can change files: it gets a snapshot of the workspace before a
 * turn (DESIGN.md "ย้อนไฟล์ (undo)").
 */
export const canWrite = (tools: readonly string[]) => ['Write', 'Edit', 'NotebookEdit', 'Bash'].some((tool) => tools.includes(tool));

export const SystemPromptConfig = z.union([
  z.string(),
  z.strictObject({
    type: z.literal('preset'),
    preset: z.literal('claude_code'),
    append: z.string().optional(),
  }),
]);
export type SystemPromptConfig = z.infer<typeof SystemPromptConfig>;

const StdioServer = z.strictObject({
  type: z.literal('stdio').optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  alwaysLoad: z.boolean().optional(),
});
const RemoteServer = z.strictObject({
  type: z.enum(['http', 'sse']),
  url: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
  alwaysLoad: z.boolean().optional(),
});
export const McpServerConfig = z.union([StdioServer, RemoteServer]);
export type McpServerConfig = z.infer<typeof McpServerConfig>;

/**
 * Structured output, for the Planner. The SDK hands it to Claude Code as `--json-schema`, which
 * offers the model a StructuredOutput tool with this schema unchanged and checks the answer
 * against it (DESIGN.md "ความต่างของ SDK"). Claude Code refuses to start with a `$schema` it does
 * not know, such as Zod's draft 2020-12, so the schema carries none.
 */
export const OutputFormat = z.strictObject({
  type: z.literal('json_schema'),
  schema: z.record(z.string(), z.unknown()).refine((schema) => !('$schema' in schema), 'leave out $schema: Claude Code refuses drafts it does not know'),
});
export type OutputFormat = z.infer<typeof OutputFormat>;

export const SessionConfig = z.strictObject({
  /** Harness session id (sessions.id). Also the name of the session's folder, so it must stay one path segment. */
  sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'letters, digits, "-" and "_"'),
  /** sdk_session_id to resume, when reopening a session. */
  resume: z.string().min(1).optional(),
  auth: SessionAuth,
  model: z.string().min(1),
  /** Omitted for ollama sessions. */
  effort: Effort.optional(),
  /**
   * How much of its thinking the session sends back. The 5.5 models send empty text unless asked for
   * summaries; what is billed is the same (DESIGN.md "ความต่างของ SDK" row 23).
   */
  thinking: z.strictObject({ type: z.literal('adaptive'), display: z.enum(['summarized', 'omitted']) }).optional(),
  /** Always by name, never the SDK's preset. */
  tools: z.array(ToolName),
  // Checked on both ends of the runner channel: a rule that would split apart never starts a session.
  allowedTools: z.array(PermissionRule),
  disallowedTools: z.array(PermissionRule),
  permissionMode: SessionPermissionMode,
  maxTurns: z.number().int().positive().optional(),
  /** Absolute path, built from `workspacesDir` in runner.hello. */
  cwd: z.string().min(1),
  systemPrompt: SystemPromptConfig,
  mcpServers: z.record(z.string(), McpServerConfig),
  /** Which harness tools the session gets (harness-tools.ts). None for the Planner and for sessions from before Phase 3. */
  harness: SessionRole.optional(),
  /**
   * Variables app sets for this session (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN,
   * CLAUDE_CODE_AUTO_COMPACT_WINDOW, ...). The SDK's `env` replaces the subprocess
   * environment, so the runner starts from `{ ...process.env, ...env }` and then removes
   * what a session with this `auth` must not see.
   */
  env: z.record(z.string(), z.string()),
  /** The runner closes the input after this long without work; the session can be resumed. */
  idleTimeoutMs: z.number().int().positive(),
  /** Only the Planner: its turn ends with `result.structured_output`. */
  outputFormat: OutputFormat.optional(),
});
export type SessionConfig = z.infer<typeof SessionConfig>;

/**
 * sessions.config_json: the config a session started with, so a resume keeps its options
 * after an AGENT.md edit. It never holds secrets: no env, and MCP servers by name only,
 * because their definitions in config/mcp.json can carry tokens. `auth` records the last
 * start; a resume always works it out again from the current setting. `thinking` is worked out
 * on every start too. `permissionMode` is always
 * the agent's: auto-accept is a column of its own, so turning it off goes back to this one.
 */
export const SessionConfigSnapshot = SessionConfig.omit({ resume: true, env: true, mcpServers: true, thinking: true }).extend({
  mcp: z.array(z.string().min(1)),
  permissionMode: PermissionMode,
});
export type SessionConfigSnapshot = z.infer<typeof SessionConfigSnapshot>;
