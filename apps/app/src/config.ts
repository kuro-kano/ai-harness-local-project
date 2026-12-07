import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

/** Repository root, used for defaults outside Docker (the Dockerfile sets every path). */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  HARNESS_PASSWORD: z.string().min(1, 'HARNESS_PASSWORD is empty: set it in .env'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters (openssl rand -hex 32)'),
  RUNNER_SECRET: z.string().min(32, 'RUNNER_SECRET must be at least 32 characters (openssl rand -hex 32)'),
  ANTHROPIC_API_KEY: optionalSecret,
  OLLAMA_URL: z.url().default('http://127.0.0.1:11434'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  INTERNAL_HOST: z.string().min(1).default('127.0.0.1'),
  INTERNAL_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  GATEWAY_URL: z.url().optional(),
  DATA_DIR: z.string().min(1).default(path.join(REPO_ROOT, 'data')),
  CONFIG_DIR: z.string().min(1).default(path.join(REPO_ROOT, 'config')),
  AGENTS_DIR: z.string().min(1).default(path.join(REPO_ROOT, 'agents')),
  WEB_DIST_DIR: z.string().min(1).default(path.join(REPO_ROOT, 'apps', 'web', 'dist')),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type AppConfig = {
  env: 'development' | 'production' | 'test';
  password: string;
  sessionSecret: string;
  runnerSecret: string;
  anthropicApiKey: string | undefined;
  /**
   * Where the real API key may be sent. Not read from the environment, so a stray
   * variable can never redirect the key; tests pass a local fake server here.
   */
  anthropicApiUrl: string;
  ollamaUrl: string;
  host: string;
  port: number;
  internalHost: string;
  internalPort: number;
  /** Where sessions in the runner reach the Model Gateway. */
  gatewayUrl: string;
  dataDir: string;
  configDir: string;
  agentsDir: string;
  webDistDir: string;
  logLevel: string;
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid environment:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    password: e.HARNESS_PASSWORD,
    sessionSecret: e.SESSION_SECRET,
    runnerSecret: e.RUNNER_SECRET,
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    anthropicApiUrl: 'https://api.anthropic.com',
    ollamaUrl: e.OLLAMA_URL.replace(/\/+$/, ''),
    host: e.HOST,
    port: e.PORT,
    internalHost: e.INTERNAL_HOST,
    internalPort: e.INTERNAL_PORT,
    gatewayUrl: (e.GATEWAY_URL ?? `http://127.0.0.1:${e.INTERNAL_PORT}`).replace(/\/+$/, ''),
    dataDir: e.DATA_DIR,
    configDir: e.CONFIG_DIR,
    agentsDir: e.AGENTS_DIR,
    webDistDir: e.WEB_DIST_DIR,
    logLevel: e.LOG_LEVEL,
  };
}
