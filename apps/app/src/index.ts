import { ConfigError, loadConfig } from './config.ts';
import { createHarness } from './harness.ts';
import { createLogger } from './logger.ts';

// app never holds the plan token; only the runner does (DESIGN.md "Security & Docker").
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

async function main(): Promise<void> {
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

  const log = createLogger(config);
  const harness = await createHarness(config, { log });
  await harness.listen();
  log.info(
    { public: `http://${config.host}:${config.port}`, internal: `http://${config.internalHost}:${config.internalPort}` },
    'Harness app is listening',
  );

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    await harness.close();
    log.flush();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
