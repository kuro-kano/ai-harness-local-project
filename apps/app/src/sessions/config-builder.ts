import { ALWAYS_DENIED, CLAUDE_CODE_TOOLS, OLLAMA_PREFIX } from '@harness/shared';
import type {
  AgentDefinition,
  AuthMode,
  Effort,
  McpServerConfig,
  PermissionDecision,
  SessionAuth,
  SessionConfig,
  SessionConfigSnapshot,
  SessionPermissionMode,
  SessionRole,
} from '@harness/shared';

/**
 * AGENT.md to SDK options (DESIGN.md "AGENT.md"), in two pure steps:
 * buildSnapshot() once per session, stored in sessions.config_json, and buildSessionConfig() on
 * every start and resume with whatever must be current: auth, env, rules and MCP definitions.
 */

const ASK = 'AskUserQuestion';
export const CLAUDE_MD_MAX_CHARS = 8000;

/** Every session gets this, before the protocol of its role (DESIGN.md "Harness (ทุก session)"). */
export const HARNESS_PROMPT = `## Harness
You run inside Harness, a web app where the user starts each task with an agent. Every agent has its own fixed set of tools. When a request needs a tool you do not have, say which tool is missing and suggest starting the task with an agent that has it; the Agents page shows the tools of each agent. Do not send the user to Claude Code or another app for it.
When a tool's output was too long and was saved to a file, do not quote the file's path to the user: say that the full output is saved and offer to show parts of it.`;

const isOllama = (model: string) => model.startsWith(OLLAMA_PREFIX);
const unique = (items: readonly string[]) => [...new Set(items)];
/** `Bash(git push *)` is a rule for Bash. */
const toolOf = (rule: string) => rule.split('(', 1)[0]!.trim();

/** Ollama always goes through the gateway; Claude only in api_key mode. */
export function sessionAuth(model: string, authMode: AuthMode): SessionAuth {
  return isOllama(model) || authMode === 'api_key' ? 'gateway' : 'plan';
}

export type SnapshotInput = {
  sessionId: string;
  agent: AgentDefinition;
  role: SessionRole;
  authMode: AuthMode;
  cwd: string;
  /** The workspace's CLAUDE.md, at any length. */
  claudeMd: string | null;
  /** The protocol block of the session's role, after HARNESS_PROMPT (sessions/protocol.ts). */
  protocol: string;
  idleTimeoutMs: number;
  /** An approved plan's model and effort, in place of the agent's (DESIGN.md "Planner": Confirm). */
  overrides?: { model: string; effort: Effort };
};

/** What the session may not use: the agent's deny list, what its model or role cannot have, and the always-denied tools. */
function deniedTools(agent: Pick<AgentDefinition, 'model' | 'deny'>, role: SessionRole): string[] {
  // Web search runs at Anthropic, and only the main session talks to the user.
  const unavailable = [...(isOllama(agent.model) ? ['WebSearch'] : []), ...(role === 'worker' ? [ASK] : [])];
  return unique([...agent.deny, ...unavailable, ...ALWAYS_DENIED]);
}

/** The built-in tools a session of this agent and role gets. The Planner's agent catalog lists the same. */
export function sessionTools(agent: Pick<AgentDefinition, 'model' | 'deny' | 'tools'>, role: SessionRole): string[] {
  const denied = deniedTools(agent, role);
  return unique([...(agent.tools === 'claude_code' ? CLAUDE_CODE_TOOLS : agent.tools), ASK]).filter((tool) => !denied.includes(tool));
}

export function buildSnapshot(input: SnapshotInput): SessionConfigSnapshot {
  const { role } = input;
  // What it cannot have depends on the model it runs on (no WebSearch on Ollama).
  const agent = input.overrides ? { ...input.agent, ...input.overrides } : input.agent;
  const local = isOllama(agent.model);
  const denied = deniedTools(agent, role);
  return {
    sessionId: input.sessionId,
    auth: sessionAuth(agent.model, input.authMode),
    model: agent.model,
    ...(!local && agent.effort && { effort: agent.effort }),
    tools: sessionTools(agent, role),
    allowedTools: allowed([...agent.allow, 'mcp__harness__*']),
    disallowedTools: denied,
    permissionMode: agent.permission_mode,
    ...(agent.max_turns && { maxTurns: agent.max_turns }),
    cwd: input.cwd,
    systemPrompt: systemPrompt(input),
    mcp: unique(agent.mcp),
    // Sessions from before P3 have none of this, and so no harness tools.
    harness: role,
    idleTimeoutMs: input.idleTimeoutMs,
  };
}

/**
 * The tools in a `system/init` message that the session should not have: neither on its
 * list nor from one of its MCP servers.
 */
export function unexpectedTools(snapshot: Pick<SessionConfigSnapshot, 'tools' | 'mcp'>, reported: readonly string[]): string[] {
  const servers = [...snapshot.mcp, 'harness'].map((name) => `mcp__${name}__`);
  return reported
    .map((tool) => (tool === 'Task' ? 'Agent' : tool)) // init still uses the old name
    .filter((tool) => !snapshot.tools.includes(tool) && !servers.some((prefix) => tool.startsWith(prefix)));
}

/** Without AskUserQuestion, so a question always reaches its card. */
const allowed = (rules: readonly string[]) => unique(rules).filter((rule) => toolOf(rule) !== ASK);

/** Nothing here may change between turns (no times, no random values): it is the start of the cached prefix. */
function systemPrompt({ agent, claudeMd, protocol }: Pick<SnapshotInput, 'agent' | 'claudeMd' | 'protocol'>): SessionConfig['systemPrompt'] {
  const text = [agent.body, claudeMdSection(claudeMd), HARNESS_PROMPT, protocol.trim()].filter(Boolean).join('\n\n');
  return agent.system_prompt === 'claude_code' ? { type: 'preset', preset: 'claude_code', append: text } : text;
}

function claudeMdSection(claudeMd: string | null): string {
  const text = claudeMd?.trim() ?? '';
  if (!text) return '';
  const heading = '# Workspace instructions (CLAUDE.md)';
  if (text.length <= CLAUDE_MD_MAX_CHARS) return `${heading}\n\n${text}`;
  // Not through the middle of a surrogate pair.
  const cut = text.slice(0, CLAUDE_MD_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return `${heading}\n\n${cut}\n\n[CLAUDE.md is longer than this. Read the file for the rest.]`;
}

export type CurrentValues = {
  authMode: AuthMode;
  /** Needed when sessionAuth() says `gateway`. */
  gateway?: { url: string; token: string };
  /** This agent's rows of permission_rules. */
  rules: readonly { rule: string; decision: PermissionDecision }[];
  /** The definitions of `snapshot.mcp`, from config/mcp.json. */
  mcpServers: Record<string, McpServerConfig>;
  autoCompactWindow: number;
  /** sdk_session_id, when reopening a session. */
  resume?: string;
  /** `sessions.auto_accept`. Left out for the Planner, which asks nothing. */
  autoAccept?: boolean;
};

export function buildSessionConfig(snapshot: SessionConfigSnapshot, current: CurrentValues): SessionConfig {
  const { mcp: _names, ...options } = snapshot;
  const auth = sessionAuth(snapshot.model, current.authMode);
  const rules = (decision: PermissionDecision) => current.rules.filter((r) => r.decision === decision).map((r) => r.rule);
  return {
    ...options,
    auth,
    permissionMode: sessionMode(snapshot, current.autoAccept === true),
    // For the transcript, so not for the Planner, whose messages are not stored. A request setting:
    // tools, system prompt and messages stay as they were, and with them the cached prefix.
    ...(!isOllama(snapshot.model) && !snapshot.outputFormat && { thinking: { type: 'adaptive', display: 'summarized' } as const }),
    allowedTools: allowed([...snapshot.allowedTools, ...rules('allow')]),
    disallowedTools: unique([...snapshot.disallowedTools, ...rules('deny')]),
    mcpServers: current.mcpServers,
    env: sessionEnv(snapshot.model, auth, current),
    ...(current.resume && { resume: current.resume }),
  };
}

/** `auto` while the user has auto-accept on, else the agent's own mode. Never `auto` on Ollama, which has no check of its calls. */
export function sessionMode(snapshot: Pick<SessionConfigSnapshot, 'model' | 'permissionMode'>, autoAccept: boolean): SessionPermissionMode {
  return autoAccept && !isOllama(snapshot.model) ? 'auto' : snapshot.permissionMode;
}

/** What app adds to the runner's environment (DESIGN.md "runner ↔ app"). */
function sessionEnv(model: string, auth: SessionAuth, current: CurrentValues): Record<string, string> {
  const env: Record<string, string> = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(current.autoCompactWindow) };
  if (auth === 'plan') return env;
  if (!current.gateway) throw new Error('A gateway session needs the gateway URL and a session token');
  env.ANTHROPIC_BASE_URL = current.gateway.url;
  env.ANTHROPIC_AUTH_TOKEN = current.gateway.token;
  if (isOllama(model)) {
    // Claude Code's background calls use these instead of a Claude model.
    const name = model.slice(OLLAMA_PREFIX.length);
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = name;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = name;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = name;
    // A local model can be silent for minutes while it reads the prompt. Without this Claude Code
    // gives up after 6 minutes instead of 10 (DESIGN.md "Model Gateway" item 6).
    env.API_FORCE_IDLE_TIMEOUT = '0';
  }
  return env;
}
