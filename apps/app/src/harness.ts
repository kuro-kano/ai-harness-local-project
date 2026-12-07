import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { seedAgents } from './agents/seed.ts';
import { AgentsService } from './agents/service.ts';
import type { AppConfig } from './config.ts';
import type { AppContext } from './context.ts';
import { openDatabase } from './db/client.ts';
import { seedSettings } from './db/seed.ts';
import { buildInternalServer } from './servers/internal.ts';
import { buildPublicServer } from './servers/public.ts';
import { ApprovalsService } from './services/approvals.ts';
import { BudgetService } from './services/budget.ts';
import { EventsHub } from './services/events-hub.ts';
import { HealthService } from './services/health.ts';
import { McpService } from './services/mcp.ts';
import { ModelsService } from './services/models.ts';
import { OllamaClient } from './services/ollama.ts';
import { RunnerHub } from './services/runner-hub.ts';
import { SettingsService } from './services/settings.ts';
import { TasksService } from './services/tasks.ts';
import { UsageService } from './services/usage.ts';
import { WorkspacesService } from './services/workspaces.ts';

export type Harness = {
  ctx: AppContext;
  publicServer: FastifyInstance;
  internalServer: FastifyInstance;
  listen(): Promise<void>;
  close(): Promise<void>;
};

export type HarnessOptions = {
  log: Logger;
  /** Overrides for tests (fake fetch, fast heartbeats, a fixed clock for the daily cap). */
  fetch?: typeof fetch;
  now?: () => Date;
  runnerHeartbeatMs?: number;
};

/** Opens the database (migrations run here), seeds defaults and builds both servers. */
export async function createHarness(config: AppConfig, options: HarnessOptions): Promise<Harness> {
  const { log } = options;
  const { db, sqlite } = openDatabase(path.join(config.dataDir, 'harness.db'));
  const seeded = seedSettings(db);
  if (seeded > 0) log.info({ seeded }, 'seeded default settings');

  const models = new ModelsService(path.join(config.configDir, 'models.yaml'));
  if (models.ensureSeeded()) log.info({ file: models.file }, 'wrote default models.yaml');
  models.load();

  const ollama = new OllamaClient(config.ollamaUrl, { fetch: options.fetch });
  const settings = new SettingsService(db, models, ollama, log.child({ service: 'settings' }));

  const mcp = new McpService(path.join(config.configDir, 'mcp.json'));
  const localModel = settings.get('ollama.worker_model') ?? settings.get('ollama.job_model') ?? models.byProvider('ollama')[0]?.id ?? null;
  const seededAgents = seedAgents(config.agentsDir, localModel);
  if (seededAgents.length > 0) log.info({ agents: seededAgents }, 'wrote the default agents');
  const agents = new AgentsService({ dir: config.agentsDir, models, mcp, log: log.child({ service: 'agents' }) });
  agents.watch();

  const runner = new RunnerHub(log.child({ service: 'runner-hub' }), { heartbeatMs: options.runnerHeartbeatMs });
  const events = new EventsHub();
  const usage = new UsageService({ db, settings, models, events, log: log.child({ service: 'usage' }), now: options.now });
  const approvals = new ApprovalsService({ db, events, log: log.child({ service: 'approvals' }), now: options.now });
  const ctx: AppContext = {
    config,
    log,
    db,
    models,
    mcp,
    agents,
    settings,
    runner,
    events,
    ollama,
    health: new HealthService({ config, settings, runner, ollama, fetch: options.fetch }),
    workspaces: new WorkspacesService(db, runner),
    tasks: new TasksService(db, approvals),
    usage,
    approvals,
    budget: new BudgetService({ db, settings, usage, approvals, events }),
    fetch: options.fetch ?? globalThis.fetch,
  };

  const publicServer = await buildPublicServer(ctx);
  const internalServer = await buildInternalServer(ctx);

  return {
    ctx,
    publicServer,
    internalServer,
    async listen() {
      await internalServer.listen({ host: config.internalHost, port: config.internalPort });
      await publicServer.listen({ host: config.host, port: config.port });
    },
    async close() {
      agents.close();
      ctx.events.closeAll();
      runner.close();
      await publicServer.close();
      await internalServer.close();
      sqlite.close();
    },
  };
}
