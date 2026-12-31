import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { seedAgents } from './agents/seed.ts';
import { loadPlannerPrompt } from './planner/prompt.ts';
import { PlannerService } from './planner/service.ts';
import { routeTraffic } from './planner/traffic.ts';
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
import { LimitRefreshService } from './services/limit-refresh.ts';
import { MailboxService } from './services/mailbox.ts';
import { McpService } from './services/mcp.ts';
import { ModelCatalog } from './services/model-catalog.ts';
import { ModelsService } from './services/models.ts';
import { OllamaClient } from './services/ollama.ts';
import { PermissionRulesService } from './services/permission-rules.ts';
import { PlanLimitsService } from './services/plan-limits.ts';
import { RestoresService } from './services/restores.ts';
import { RunnerHub } from './services/runner-hub.ts';
import { SessionEventsService } from './services/session-events.ts';
import { SessionStatusService } from './services/session-status.ts';
import { SettingsService } from './services/settings.ts';
import { TasksService } from './services/tasks.ts';
import { UndoService } from './services/undo.ts';
import { UsageService } from './services/usage.ts';
import { WorkspacesService } from './services/workspaces.ts';
import { Calls } from './sessions/calls.ts';
import { SessionManager } from './sessions/manager.ts';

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
  limitResumeDelayMs?: number;
  queueCheckMs?: number;
};

/** Settings that name a model. */
const MODEL_SETTINGS = ['planner.model', 'ollama.job_model', 'ollama.worker_model'] as const;

/** Opens the database (migrations run here), seeds defaults and builds both servers. */
export async function createHarness(config: AppConfig, options: HarnessOptions): Promise<Harness> {
  const { log } = options;
  const { db, sqlite } = openDatabase(path.join(config.dataDir, 'harness.db'));
  const seeded = seedSettings(db);
  if (seeded > 0) log.info({ seeded }, 'seeded default settings');

  const models = new ModelsService(path.join(config.configDir, 'models.yaml'));
  if (models.ensureSeeded()) log.info({ file: models.file }, 'wrote default models.yaml');
  models.load();
  try {
    const added = models.addMissing(options.now?.() ?? new Date());
    if (added.length > 0) log.info({ added, file: models.file }, 'added the models that models.yaml had not');
  } catch (error) {
    // Prices only: app works without them.
    log.warn({ err: error, file: models.file }, 'could not add the missing models to models.yaml');
  }

  const ollama = new OllamaClient(config.ollamaUrl, { fetch: options.fetch });
  const catalog = new ModelCatalog({ db, file: models, ollama, fableIncluded: () => settings.get('models.fable_included'), log: log.child({ service: 'models' }), now: options.now });
  const settings: SettingsService = new SettingsService(db, models, catalog, ollama, log.child({ service: 'settings' }));

  const mcp = new McpService(path.join(config.configDir, 'mcp.json'));
  const localModel = settings.get('ollama.worker_model') ?? settings.get('ollama.job_model') ?? models.byProvider('ollama')[0]?.id ?? null;
  const seededAgents = seedAgents(config.agentsDir, localModel);
  if (seededAgents.length > 0) log.info({ agents: seededAgents }, 'wrote the default agents');
  const agents = new AgentsService({ dir: config.agentsDir, models: catalog, mcp, log: log.child({ service: 'agents' }), onReload: () => catalog.usesChanged() });
  agents.watch();
  const plannerPrompt = loadPlannerPrompt();

  const runner = new RunnerHub(log.child({ service: 'runner-hub' }), { heartbeatMs: options.runnerHeartbeatMs });
  const events = new EventsHub();
  catalog.bind({
    runner,
    events,
    used: () => [
      ...MODEL_SETTINGS.flatMap((setting) => {
        const model = settings.get(setting);
        return model === null ? [] : [{ model, setting }];
      }),
      ...agents.list().flatMap(({ name, frontmatter }) => (frontmatter ? [{ model: frontmatter.model, agent: name }] : [])),
    ],
    apiCheck: () => (settings.get('claude.auth_mode') === 'api_key' ? (id) => health.hasModel(id) : null),
  });
  const usage = new UsageService({ db, settings, models, events, log: log.child({ service: 'usage' }), now: options.now });
  const planLimits = new PlanLimitsService({ db, settings, events, log: log.child({ service: 'plan-limits' }), now: options.now });
  const approvals = new ApprovalsService({ db, events, log: log.child({ service: 'approvals' }), now: options.now });
  const status = new SessionStatusService(db, events);
  const sessionEvents = new SessionEventsService(db, events);
  const rules = new PermissionRulesService(db);
  const health = new HealthService({ config, settings, runner, ollama, fetch: options.fetch });
  const workspaces = new WorkspacesService(db, runner);
  const budget = new BudgetService({ db, settings, usage, approvals, status, events });
  const restores = new RestoresService(db);
  const sessions = new SessionManager({
    config,
    db,
    log: log.child({ service: 'sessions' }),
    settings,
    models: catalog,
    mcp,
    agents,
    workspaces,
    runner,
    hub: events,
    events: sessionEvents,
    status,
    approvals,
    calls: new Calls({ db, approvals, events: sessionEvents, rules }),
    rules,
    budget,
    health,
    usage,
    planLimits,
    restores,
    mailbox: new MailboxService(db),
    limitResumeDelayMs: options.limitResumeDelayMs,
    queueCheckMs: options.queueCheckMs,
  });
  const undo = new UndoService({ db, runner, sessions, restores });
  const tasks = new TasksService({ db, approvals, events: sessionEvents, agents, models: catalog, settings, lines: sessions });
  const planner = new PlannerService({
    config,
    db,
    log: log.child({ service: 'planner' }),
    settings,
    models: catalog,
    agents,
    workspaces,
    runner,
    hub: events,
    tasks,
    budget,
    health,
    usage,
    planLimits,
    sessions,
    prompt: plannerPrompt,
  });
  settings.onChange((patch) => {
    if (MODEL_SETTINGS.some((setting) => patch[setting] !== undefined)) catalog.usesChanged();
    if (patch['models.fable_included'] === undefined) return;
    catalog.fableChanged();
    sessions.checkQueue();
  });
  runner.serve(routeTraffic(planner, sessions));
  const limitRefresh = new LimitRefreshService({ settings, models: catalog, runner, planLimits, usage, health, log: log.child({ service: 'limit-refresh' }) });
  const ctx: AppContext = {
    config,
    log,
    db,
    models,
    catalog,
    mcp,
    agents,
    settings,
    runner,
    events,
    ollama,
    health,
    workspaces,
    tasks,
    plannerPrompt,
    usage,
    planLimits,
    limitRefresh,
    approvals,
    budget,
    sessions,
    undo,
    planner,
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
      sessions.close();
      ctx.events.closeAll();
      runner.close();
      await publicServer.close();
      await internalServer.close();
      sqlite.close();
    },
  };
}
