import { z } from 'zod';
import {
  AuthMode,
  PlanLimitWindow,
  PlanStatus,
  PlannerEffort,
  Provider,
  SessionRole,
  SessionStatus,
  TaskStatus,
} from './enums.ts';
import { SettingsSchema } from './settings.ts';
import { WorkspaceName } from './workspace.ts';

/** Request and response bodies of the browser ↔ app REST API. Times are epoch milliseconds. */

export const ApiError = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ApiError = z.infer<typeof ApiError>;

// --- auth ---------------------------------------------------------------

export const LoginRequest = z.strictObject({ password: z.string().min(1).max(1024) });
export type LoginRequest = z.infer<typeof LoginRequest>;

export const MeResponse = z.object({ authenticated: z.literal(true), expiresAt: z.number() });
export type MeResponse = z.infer<typeof MeResponse>;

// --- workspaces ---------------------------------------------------------

export const WorkspaceDto = z.object({
  id: z.string(),
  name: z.string(),
  summary: z.string().nullable(),
  updatedAt: z.number(),
});
export type WorkspaceDto = z.infer<typeof WorkspaceDto>;

export const CreateWorkspaceRequest = z.strictObject({ name: WorkspaceName });
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequest>;

export const CreateWorkspaceResponse = z.object({
  workspace: WorkspaceDto,
  /** false when the folder already existed (an existing project moved or cloned in). */
  created: z.boolean(),
  gitInitialized: z.boolean(),
});
export type CreateWorkspaceResponse = z.infer<typeof CreateWorkspaceResponse>;

// --- tasks and sessions -------------------------------------------------

export const TaskListItem = z.object({
  id: z.string(),
  title: z.string(),
  status: TaskStatus,
  createdAt: z.number(),
  workspaceName: z.string().nullable(),
  /** planning with a proposed plan means the plan waits for the user (blue lamp). */
  hasProposedPlan: z.boolean(),
  activeSessions: z.number().int(),
  costUsd: z.number(),
  budgetCapUsd: z.number(),
});
export type TaskListItem = z.infer<typeof TaskListItem>;

export const SessionDto = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  role: SessionRole,
  key: z.string().nullable(),
  agent: z.string(),
  provider: Provider,
  model: z.string(),
  effort: z.string().nullable(),
  status: SessionStatus,
  budgetUsd: z.number(),
  costUsd: z.number(),
  createdAt: z.number(),
});
export type SessionDto = z.infer<typeof SessionDto>;

export const TaskDetail = z.object({
  task: z.object({
    id: z.string(),
    title: z.string(),
    request: z.string(),
    status: TaskStatus,
    budgetCapUsd: z.number(),
    plannerEffort: PlannerEffort,
    createdAt: z.number(),
    workspace: z.object({ id: z.string(), name: z.string() }).nullable(),
  }),
  sessions: z.array(SessionDto),
  plan: z
    .object({ id: z.string(), version: z.number().int(), status: PlanStatus, createdAt: z.number() })
    .nullable(),
  costUsd: z.number(),
});
export type TaskDetail = z.infer<typeof TaskDetail>;

// --- health -------------------------------------------------------------

export const HealthState = z.enum(['ok', 'warn', 'error']);
export type HealthState = z.infer<typeof HealthState>;

export const ClaudeHealthCode = z.enum([
  'token_found',
  'runner_offline',
  'not_logged_in',
  'unexpected_auth_method',
  'cli_failed',
  'api_key_ok',
  'api_key_missing',
  'api_key_rejected',
  'api_unreachable',
]);
export type ClaudeHealthCode = z.infer<typeof ClaudeHealthCode>;

export const OllamaHealthCode = z.enum(['ok', 'too_old', 'unreachable', 'bad_response']);
export type OllamaHealthCode = z.infer<typeof OllamaHealthCode>;

export const HealthResponse = z.object({
  checkedAt: z.number(),
  runner: z.object({
    connected: z.boolean(),
    connectedAt: z.number().nullable(),
    runnerVersion: z.string().nullable(),
    sdkVersion: z.string().nullable(),
  }),
  claude: z.object({
    mode: AuthMode,
    state: HealthState,
    code: ClaudeHealthCode,
    authMethod: z.string().nullable(),
    /** English detail for logs and tooltips; the UI writes its own Thai copy from `code`. */
    detail: z.string(),
  }),
  ollama: z.object({
    state: HealthState,
    code: OllamaHealthCode,
    url: z.string(),
    version: z.string().nullable(),
    minVersion: z.string(),
    detail: z.string(),
  }),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/** First release of Ollama with the Anthropic-compatible API. */
export const OLLAMA_MIN_VERSION = '0.14.0';

// --- ollama -------------------------------------------------------------

export const OllamaModelDto = z.object({
  name: z.string(),
  sizeBytes: z.number().nullable(),
  parameterSize: z.string().nullable(),
  family: z.string().nullable(),
  modifiedAt: z.string().nullable(),
});
export type OllamaModelDto = z.infer<typeof OllamaModelDto>;

export const OllamaModelsResponse = z.object({ models: z.array(OllamaModelDto) });
export type OllamaModelsResponse = z.infer<typeof OllamaModelsResponse>;

// --- usage (rail meters; the full Usage page comes in P4) ----------------

export const UsageSummary = z.object({
  authMode: AuthMode,
  today: z.object({ date: z.string(), costUsd: z.number(), capUsd: z.number() }),
  planLimits: z.array(
    z.object({
      window: PlanLimitWindow,
      status: z.string(),
      utilization: z.number().nullable(),
      resetsAt: z.number().nullable(),
      updatedAt: z.number(),
    }),
  ),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

// --- settings -----------------------------------------------------------

export const SettingsResponse = z.object({
  values: SettingsSchema,
  meta: z.object({
    anthropicApiKeySet: z.boolean(),
    passwordSource: z.literal('env'),
    writersPerWorkspace: z.literal(1),
    plannerModels: z.array(z.object({ id: z.string(), label: z.string() })),
    ollamaModels: z.array(z.object({ id: z.string(), label: z.string() })),
  }),
});
export type SettingsResponse = z.infer<typeof SettingsResponse>;
