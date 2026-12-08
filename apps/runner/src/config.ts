import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  APP_INTERNAL_URL: z.url().default('ws://127.0.0.1:3001/internal'),
  RUNNER_SECRET: z.string().min(32, 'RUNNER_SECRET must be at least 32 characters (openssl rand -hex 32)'),
  WORKSPACES_DIR: z.string().min(1).default(path.join(REPO_ROOT, 'workspaces')),
  CLAUDE_CONFIG_DIR: z.string().min(1).optional(),
  /** Path to the claude binary; defaults to the one bundled with the Agent SDK. */
  CLAUDE_CODE_EXECUTABLE: z.string().min(1).optional(),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type RunnerConfig = {
  env: 'development' | 'production' | 'test';
  appUrl: string;
  secret: string;
  /** The plan token of subscription mode. */
  oauthToken: string | undefined;
  workspacesDir: string;
  claudeConfigDir: string;
  claudeExecutable: string | undefined;
  logLevel: string;
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** `env` includes the secrets, which takeSecrets() has removed from process.env. */
export function loadConfig(env: NodeJS.ProcessEnv): RunnerConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid environment:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    appUrl: e.APP_INTERNAL_URL,
    secret: e.RUNNER_SECRET,
    oauthToken: e.CLAUDE_CODE_OAUTH_TOKEN,
    workspacesDir: path.resolve(e.WORKSPACES_DIR),
    // compose.yaml sets /sessions; outside Docker keep transcripts in the repo's sessions/
    // instead of the user's own ~/.claude.
    claudeConfigDir: path.resolve(e.CLAUDE_CONFIG_DIR ?? path.join(REPO_ROOT, 'sessions')),
    claudeExecutable: e.CLAUDE_CODE_EXECUTABLE,
    logLevel: e.LOG_LEVEL,
  };
}

/**
 * Variables the runner process must not carry (DESIGN.md: no ANTHROPIC_API_KEY in the
 * runner, or Claude Code uses the key instead of the plan). Gateway sessions get their
 * own ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN per session from app.
 */
export const FORBIDDEN_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'] as const;

export function scrubEnv(env: NodeJS.ProcessEnv): string[] {
  const removed: string[] = [];
  for (const key of FORBIDDEN_ENV) {
    if (key in env) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}
