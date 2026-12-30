import type { Logger } from 'pino';
import type { AgentsService } from './agents/service.ts';
import type { AppConfig } from './config.ts';
import type { PlannerService } from './planner/service.ts';
import type { Db } from './db/client.ts';
import type { ApprovalsService } from './services/approvals.ts';
import type { BudgetService } from './services/budget.ts';
import type { EventsHub } from './services/events-hub.ts';
import type { HealthService } from './services/health.ts';
import type { LimitRefreshService } from './services/limit-refresh.ts';
import type { McpService } from './services/mcp.ts';
import type { ModelCatalog } from './services/model-catalog.ts';
import type { ModelsService } from './services/models.ts';
import type { OllamaClient } from './services/ollama.ts';
import type { PlanLimitsService } from './services/plan-limits.ts';
import type { RunnerHub } from './services/runner-hub.ts';
import type { SettingsService } from './services/settings.ts';
import type { TasksService } from './services/tasks.ts';
import type { UndoService } from './services/undo.ts';
import type { UsageService } from './services/usage.ts';
import type { WorkspacesService } from './services/workspaces.ts';
import type { SessionManager } from './sessions/manager.ts';

/** Everything the servers and routes need, built once in createHarness(). */
export type AppContext = {
  config: AppConfig;
  log: Logger;
  db: Db;
  /** config/models.yaml. */
  models: ModelsService;
  /** The list of models. */
  catalog: ModelCatalog;
  mcp: McpService;
  agents: AgentsService;
  settings: SettingsService;
  runner: RunnerHub;
  events: EventsHub;
  ollama: OllamaClient;
  health: HealthService;
  workspaces: WorkspacesService;
  tasks: TasksService;
  /** The Planner's system prompt (assets/prompts/planner.md), read at start-up. */
  plannerPrompt: string;
  usage: UsageService;
  planLimits: PlanLimitsService;
  limitRefresh: LimitRefreshService;
  approvals: ApprovalsService;
  budget: BudgetService;
  sessions: SessionManager;
  undo: UndoService;
  planner: PlannerService;
  /** For calls to model providers; tests pass a fake. */
  fetch: typeof fetch;
};

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Reachable without a session cookie. */
    public?: boolean;
  }
}
