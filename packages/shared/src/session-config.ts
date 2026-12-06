import { z } from 'zod';
import { Effort, PermissionMode } from './enums.ts';

/**
 * What app sends with session.start: every query() option the runner needs, already
 * decided by app (DESIGN.md "runner ↔ app"). Names follow the Agent SDK's `Options`
 * (checked against @anthropic-ai/claude-agent-sdk 0.3.337).
 */

export const SystemPromptConfig = z.union([
  z.string(),
  z.strictObject({
    type: z.literal('preset'),
    preset: z.literal('claude_code'),
    append: z.string().optional(),
  }),
]);
export type SystemPromptConfig = z.infer<typeof SystemPromptConfig>;

export const ToolsConfig = z.union([
  z.array(z.string()),
  z.strictObject({ type: z.literal('preset'), preset: z.literal('claude_code') }),
]);
export type ToolsConfig = z.infer<typeof ToolsConfig>;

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

export const SessionConfig = z.strictObject({
  /** Harness session id (sessions.id). */
  sessionId: z.string().min(1),
  /** sdk_session_id to resume, when reopening a session. */
  resume: z.string().min(1).optional(),
  model: z.string().min(1),
  /** Omitted for ollama sessions. */
  effort: Effort.optional(),
  tools: ToolsConfig,
  allowedTools: z.array(z.string()),
  disallowedTools: z.array(z.string()),
  permissionMode: PermissionMode,
  maxTurns: z.number().int().positive().optional(),
  cwd: z.string().min(1),
  systemPrompt: SystemPromptConfig,
  mcpServers: z.record(z.string(), McpServerConfig),
  /**
   * Variables app sets for this session (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN,
   * CLAUDE_CODE_AUTO_COMPACT_WINDOW, ...). The SDK's `env` replaces the subprocess
   * environment, so the runner passes `{ ...process.env, ...env }`.
   */
  env: z.record(z.string(), z.string()),
});
export type SessionConfig = z.infer<typeof SessionConfig>;
