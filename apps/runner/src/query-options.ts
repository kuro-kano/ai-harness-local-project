import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { ALWAYS_DENIED_TOOLS, RPC_ERROR, RpcError } from '@harness/shared';
import type { SessionConfig } from '@harness/shared';

/**
 * Removed from every session (DESIGN.md "runner ↔ app"): an API key would win over the plan,
 * RUNNER_SECRET with APP_INTERNAL_URL would let the agent's shell take the runner's place,
 * and the scrub variable needs bubblewrap and changes the permission mode.
 */
const NEVER = ['ANTHROPIC_API_KEY', 'RUNNER_SECRET', 'APP_INTERNAL_URL', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB'];
const GATEWAY_VARS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'];
const PLAN_VARS = ['CLAUDE_CODE_OAUTH_TOKEN'];

/** The SDK's `env` replaces the subprocess environment, so this is all a session gets. */
export function sessionEnv(config: Pick<SessionConfig, 'auth' | 'env'>, processEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...processEnv, ...config.env };
  if (config.auth === 'gateway') {
    // From app's config only: a value of the runner's own must not stand in for a missing one.
    const missing = GATEWAY_VARS.filter((name) => !config.env[name]);
    if (missing.length > 0) {
      throw new RpcError(RPC_ERROR.INVALID_PARAMS, `A gateway session needs ${missing.join(' and ')}`);
    }
  }
  for (const name of [...NEVER, ...(config.auth === 'gateway' ? PLAN_VARS : GATEWAY_VARS)]) delete env[name];
  return env;
}

/** query() options from the config app sent. app decides them; the runner only adds safety rules. */
export function buildQueryOptions(
  config: SessionConfig,
  runner: { env: NodeJS.ProcessEnv; executable: string },
): Options {
  return {
    model: config.model,
    ...(config.effort && { effort: config.effort }),
    tools: config.tools,
    allowedTools: config.allowedTools,
    disallowedTools: [...new Set([...config.disallowedTools, ...ALWAYS_DENIED_TOOLS])],
    // Always passed: without it this SDK may start in `auto`.
    permissionMode: config.permissionMode,
    ...(config.maxTurns && { maxTurns: config.maxTurns }),
    cwd: config.cwd,
    systemPrompt: config.systemPrompt,
    mcpServers: config.mcpServers,
    ...(config.resume && { resume: config.resume }),
    env: sessionEnv(config, runner.env),
    // Nothing that comes with a repository or an account is loaded: no settings, hooks or MCP servers.
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: true,
    pathToClaudeCodeExecutable: runner.executable,
  };
}
