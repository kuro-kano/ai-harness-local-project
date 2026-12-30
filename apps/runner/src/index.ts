import { readFileSync } from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { unwritableFolders } from '@harness/shared/folders';
import { pino } from 'pino';
import { AppChannel } from './app-channel.ts';
import { ConfigError, loadConfig, scrubEnv } from './config.ts';
import { RunnerConnection } from './connection.ts';
import { execProcess, resolveClaudeExecutable, sdkVersion } from './claude-cli.ts';
import { registerHandlers } from './handlers.ts';
import { checkLimits } from './limits.ts';
import { checkModel, listModels } from './models.ts';
import { takeSecrets } from './secrets.ts';
import { SessionService } from './sessions.ts';
import { SnapshotService } from './snapshots.ts';

const removed = scrubEnv(process.env);
// Before anything else can start a process.
const secrets = takeSecrets(process.env);

let config;
try {
  config = loadConfig({ ...process.env, ...secrets });
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

// Docker Desktop can start the container before WSL shares the bind-mounted folders, which are then
// empty and root-owned. Exiting lets Docker start it again until they are there (DESIGN.md "Windows").
const unwritable = await unwritableFolders([config.workspacesDir, config.claudeConfigDir]);
if (unwritable.length > 0) {
  for (const problem of unwritable) console.error(problem);
  process.exit(1);
}

// For `claude auth status`, which inherits this. Each session gets a folder of its own below it.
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
const claudeExecutable = () => (executable ??= resolveClaudeExecutable(config.claudeExecutable));

const channel = new AppChannel({ log });
const sessions = new SessionService({
  query,
  channel,
  workspacesDir: config.workspacesDir,
  sessionsDir: config.claudeConfigDir,
  claudeExecutable,
  env: process.env,
  oauthToken: config.oauthToken,
  log,
});

// Not one per connection: its queue has to outlive a reconnect.
const snapshots = new SnapshotService({ workspacesDir: config.workspacesDir, sessionsDir: config.claudeConfigDir, env: process.env, log });

const modelsDeps = () => ({ query, env: process.env, executable: claudeExecutable(), oauthToken: config.oauthToken });

const connection = new RunnerConnection({
  url: config.appUrl,
  secret: config.secret,
  log,
  hello: () => ({
    liveSessionIds: [...new Set([...sessions.liveIds, ...channel.unreportedEndedIds])],
    runnerVersion,
    sdkVersion: sdkVersion(),
    workspacesDir: config.workspacesDir,
    sessionsDir: config.claudeConfigDir,
  }),
  onReady: (peer) => channel.attach(peer, sessions.turns),
  onClosed: () => channel.detach(),
  register: (peer) =>
    registerHandlers(peer, {
      config,
      exec: execProcess,
      claudeExecutable,
      env: process.env,
      checkLimits: (request) => checkLimits({ query, env: process.env, executable: claudeExecutable(), oauthToken: config.oauthToken }, request),
      listModels: () => listModels(modelsDeps()),
      checkModel: (request) => checkModel(modelsDeps(), request),
      sessions,
      snapshots,
    }),
});

connection.start();
log.info({ app: config.appUrl, workspaces: config.workspacesDir, sdkVersion: sdkVersion() }, 'Harness runner started');

const stop = async (signal: string) => {
  log.info({ signal }, 'runner stopping');
  // The channel goes first: app then finds these sessions missing from the next hello and
  // marks them interrupted, instead of hearing that they were closed on purpose.
  await connection.stop();
  await sessions.closeAll();
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
