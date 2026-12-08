import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import type { AuthStatusResult } from '@harness/shared';
import { spawnWithToken } from './claude-process.ts';

export type ExecResult = { stdout: string; stderr: string; exitCode: number | null };
export type ExecFn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; /** Only for Claude Code. */ oauthToken?: string },
) => Promise<ExecResult>;

/** Runs a program and resolves with its output whatever the exit code; rejects only if it cannot run. */
export const execProcess: ExecFn = (file, args, { env, timeoutMs, oauthToken }) =>
  new Promise((resolve, reject) => {
    const options = { env, timeout: timeoutMs };
    const child = oauthToken ? spawnWithToken(oauthToken, file, args, options) : spawn(file, [...args], { ...options, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdin.on('error', () => {}).end();
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
    // ENOENT, EACCES, ...: the binary could not be started at all.
    child.on('error', reject);
    child.on('close', (code) => {
      if (child.killed) reject(new Error(`${path.basename(file)} timed out after ${timeoutMs} ms`));
      else resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });

function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

/**
 * The Agent SDK ships Claude Code as a native binary in a per-platform package
 * (@anthropic-ai/claude-agent-sdk-<platform>-<arch>[-musl]). The health check runs that
 * same binary so it sees exactly what sessions will use.
 */
export function resolveClaudeExecutable(override?: string): string {
  if (override) return override;
  const require = createRequire(import.meta.url);
  const sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk');
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${isMusl() ? '-musl' : ''}`;
  const pkgJson = createRequire(sdkEntry).resolve(`${pkg}/package.json`);
  return path.join(path.dirname(pkgJson), process.platform === 'win32' ? 'claude.exe' : 'claude');
}

/** Version of the installed Agent SDK (its package.json is not exported, so read it beside the entry). */
export function sdkVersion(): string {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@anthropic-ai/claude-agent-sdk');
  const pkg = JSON.parse(readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')) as { version?: string };
  return pkg.version ?? 'unknown';
}

const AuthStatusOutput = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string(),
  apiProvider: z.string().optional(),
  apiKeySource: z.string().optional(),
});

/** Pulls the JSON object out of the CLI's stdout (tolerates log lines around it). */
export function parseAuthStatus(stdout: string): AuthStatusResult | null {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let json: unknown;
  try {
    json = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  const parsed = AuthStatusOutput.safeParse(json);
  if (!parsed.success) return null;
  return {
    loggedIn: parsed.data.loggedIn,
    authMethod: parsed.data.authMethod,
    apiProvider: parsed.data.apiProvider ?? null,
    apiKeySource: parsed.data.apiKeySource ?? null,
  };
}

/**
 * `claude auth status --json`. It exits 1 when nobody is logged in but still prints
 * JSON. It does not validate the token: any plan token reports oauth_token.
 */
export async function claudeAuthStatus(deps: {
  exec: ExecFn;
  executable: string;
  env: NodeJS.ProcessEnv;
  oauthToken?: string;
  timeoutMs?: number;
}): Promise<AuthStatusResult> {
  const result = await deps.exec(deps.executable, ['auth', 'status', '--json'], {
    env: deps.env,
    timeoutMs: deps.timeoutMs ?? 15_000,
    oauthToken: deps.oauthToken,
  });
  const status = parseAuthStatus(result.stdout);
  if (!status) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 300);
    throw new Error(`claude auth status gave unexpected output (exit ${result.exitCode}): ${detail}`);
  }
  return status;
}
