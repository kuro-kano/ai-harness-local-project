import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { ConfigError, loadConfig, scrubEnv } from './config.ts';
import { RunnerConnection } from './connection.ts';
import { execProcess, resolveClaudeExecutable, sdkVersion } from './claude-cli.ts';
import { registerHandlers } from './handlers.ts';

const removed = scrubEnv(process.env);

let config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

// The Claude Code binary reads CLAUDE_CONFIG_DIR from the environment it inherits.
process.env.CLAUDE_CONFIG_DIR = config.claudeConfigDir;

const log = pino({
  level: config.logLevel,
  redact: { paths: ['secret', '*.secret', 'token', '*.token'], censor: '[redacted]' },
  ...(config.env === 'development'
    ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss' } } }
    : {}),
});
if (removed.length > 0) log.warn({ removed }, 'removed variables the runner must not hold');

const runnerVersion = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;
let executable: string | undefined;

const connection = new RunnerConnection({
  url: config.appUrl,
  secret: config.secret,
  log,
  hello: () => ({ liveSessionIds: [], runnerVersion, sdkVersion: sdkVersion(), workspacesDir: config.workspacesDir }),
  register: (peer) =>
    registerHandlers(peer, {
      config,
      exec: execProcess,
      claudeExecutable: () => (executable ??= resolveClaudeExecutable(config.claudeExecutable)),
      env: process.env,
    }),
});

connection.start();
log.info({ app: config.appUrl, workspaces: config.workspacesDir, sdkVersion: sdkVersion() }, 'Harness runner started');

const stop = async (signal: string) => {
  log.info({ signal }, 'runner stopping');
  await connection.stop();
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
