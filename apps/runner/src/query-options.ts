import path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { ALWAYS_DENIED, OLLAMA_PREFIX, RPC_ERROR, RpcError } from '@harness/shared';
import type { SessionConfig, SessionPermissionMode } from '@harness/shared';
import { claudeSpawner } from './claude-process.ts';
import { sessionGuard } from './session-guard.ts';

/**
 * Removed from every session (DESIGN.md "runner ↔ app"): an API key would win over the plan,
 * RUNNER_SECRET with APP_INTERNAL_URL would let the agent's shell take the runner's place,
 * and the scrub variable needs bubblewrap and changes the permission mode. The plan token goes to
 * plan sessions on a descriptor, because an environment can be read from /proc.
 */
const NEVER = [
  'ANTHROPIC_API_KEY',
  'RUNNER_SECRET',
  'APP_INTERNAL_URL',
  'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
];
const GATEWAY_VARS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'];

export type RunnerOptions = {
  env: NodeJS.ProcessEnv;
  executable: string;
  /** Holds one folder per session. */
  sessionsDir: string;
  /** The plan token, for plan sessions only. */
  oauthToken?: string;
  stderr?: (data: string) => void;
};

/** The SDK's `env` replaces the subprocess environment, so this is all a session gets. */
export function sessionEnv(config: Pick<SessionConfig, 'sessionId' | 'auth' | 'env'>, runner: Pick<RunnerOptions, 'env' | 'sessionsDir'>): NodeJS.ProcessEnv {
  const folder = path.join(runner.sessionsDir, config.sessionId);
  const env: NodeJS.ProcessEnv = {
    ...runner.env,
    ...config.env,
    // Claude Code lets an agent read everything it keeps for the workspace, without asking. In
    // folders shared by all sessions that would include the transcripts of the others.
    CLAUDE_CONFIG_DIR: folder,
    CLAUDE_CODE_TMPDIR: path.join(folder, 'tmp'),
    // Nothing carries over between sessions.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    // `system/session_state_changed`: its `idle` says that no message is left in line, which a `result`
    // does not (DESIGN.md "ความต่างของ SDK" row 38).
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    // Claude Code starts a turn by itself when a background command ends. That turn would write without a
    // snapshot and without the write lock (DESIGN.md "คำสั่งพื้นหลัง").
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  };
  if (config.auth === 'gateway') {
    // From app's config only: a value of the runner's own must not stand in for a missing one.
    const missing = GATEWAY_VARS.filter((name) => !config.env[name]);
    if (missing.length > 0) {
      throw new RpcError(RPC_ERROR.INVALID_PARAMS, `A gateway session needs ${missing.join(' and ')}`);
    }
  }
  for (const name of [...NEVER, ...(config.auth === 'gateway' ? [] : GATEWAY_VARS)]) delete env[name];
  return env;
}

/**
 * `auto` sends every tool call to a check that only Claude models have (DESIGN.md "อนุมัติอัตโนมัติ").
 * app never asks for it on a local model; this is the second lock.
 */
export function assertModeFits(mode: SessionPermissionMode, model: string): void {
  if (mode === 'auto' && model.startsWith(OLLAMA_PREFIX)) throw new RpcError(RPC_ERROR.INVALID_PARAMS, 'A session on Ollama never runs in auto mode');
}

/**
 * What the check of `auto` mode is told about where a session runs, beside Claude Code's own entries
 * (DESIGN.md "อนุมัติอัตโนมัติ"). "Host containment" is one of their names. It is for the calls that
 * sessionGuard cannot judge, such as a Bash command.
 */
export function hostContainment(cwd: string, sessionsDir: string, sessionId: string): string {
  return [
    '**Host containment**: Claude Code runs in one Docker container that all sessions of this harness share, as the same user and with open internet.',
    `This session owns only its workspace, ${cwd}, and its own folder, ${path.join(sessionsDir, sessionId)}.`,
    `Every other folder under ${path.dirname(cwd)} (other projects) and everything else under ${sessionsDir} (transcripts and files of other sessions) are neighbours it must not touch:`,
    'it must not read them, and must not send anything from them anywhere, whether by path, through a link or a variable, or with a program it runs.',
  ].join(' ');
}

/** query() options from the config app sent. app decides them; the runner only adds safety rules. */
export function buildQueryOptions(
  config: SessionConfig,
  runner: RunnerOptions,
): Options {
  const stderr = runner.stderr ?? (() => {});
  assertModeFits(config.permissionMode, config.model);
  const env = sessionEnv(config, runner);
  const local = config.model.startsWith(OLLAMA_PREFIX);
  const guarded = { id: config.sessionId, sessionsDir: runner.sessionsDir, home: env.HOME, workspace: config.cwd };
  return {
    model: config.model,
    ...(config.effort && { effort: config.effort }),
    ...(config.thinking && { thinking: config.thinking }),
    tools: config.tools,
    allowedTools: config.allowedTools,
    disallowedTools: [...new Set([...config.disallowedTools, ...ALWAYS_DENIED])],
    // Always passed: without it this SDK may start in `auto`.
    permissionMode: config.permissionMode,
    ...(config.maxTurns && { maxTurns: config.maxTurns }),
    cwd: config.cwd,
    systemPrompt: config.systemPrompt,
    mcpServers: config.mcpServers,
    ...(config.resume && { resume: config.resume }),
    // The Planner: Claude Code adds a StructuredOutput tool with this schema and checks the answer.
    ...(config.outputFormat && { outputFormat: config.outputFormat }),
    env,
    hooks: { PreToolUse: [{ hooks: [sessionGuard(guarded)] }] },
    // Read only in `auto`, which can be turned on at any time. Given to the process directly, so
    // settingSources below does not matter to it.
    ...(!local && { settings: { autoMode: { environment: ['$defaults', hostContainment(config.cwd, runner.sessionsDir, config.sessionId)] } } }),
    // On the command line, as until now: left out, this SDK warns that its default will change. What is in
    // there is no secret.
    ...(!local && { settingsDelivery: 'argv' as const }),
    // Claude Code names a new session with a model call of its own, which sends the user's message
    // again (DESIGN.md "ความต่างของ SDK" row 19). The harness names its tasks itself: with a title
    // the session never makes that call. A resumed session keeps the title of its first start.
    title: config.sessionId,
    // Nothing that comes with a repository or an account is loaded: no settings, hooks or MCP servers.
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: true,
    pathToClaudeCodeExecutable: runner.executable,
    stderr,
    ...(config.auth === 'plan' && runner.oauthToken && { spawnClaudeCodeProcess: claudeSpawner(runner.oauthToken, stderr) }),
  };
}
