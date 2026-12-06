import { z } from 'zod';
import { SessionConfig } from '../session-config.ts';
import { WorkspaceName } from '../workspace.ts';

/**
 * Method contracts of the runner channel (DESIGN.md "runner ↔ app").
 * `runnerApi` is what the runner serves; `appApi` is what app serves.
 */

export type RequestDef = { params: z.ZodType; result: z.ZodType };
export type NotificationDef = { params: z.ZodType };
export type Contract = {
  requests: Record<string, RequestDef>;
  notifications: Record<string, NotificationDef>;
};

/** Path of the runner channel on app's internal port, and how the runner authenticates. */
export const RUNNER_CHANNEL_PATH = '/internal';
export const RUNNER_AUTH_HEADER = 'authorization';

const Ok = z.strictObject({ ok: z.literal(true) });
const SessionRef = z.strictObject({ id: z.string().min(1) });

// --- app → runner ---------------------------------------------------------

/** Parsed `claude auth status --json`. */
export const AuthStatusResult = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string(),
  apiProvider: z.string().nullable(),
  apiKeySource: z.string().nullable(),
});
export type AuthStatusResult = z.infer<typeof AuthStatusResult>;

export const WorkspaceCreateResult = z.object({
  name: WorkspaceName,
  path: z.string(),
  created: z.boolean(),
  gitInitialized: z.boolean(),
});
export type WorkspaceCreateResult = z.infer<typeof WorkspaceCreateResult>;

export const WorkspaceScanResult = z.object({
  name: WorkspaceName,
  files: z.array(z.string()),
  truncated: z.boolean(),
  treeHash: z.string(),
});
export type WorkspaceScanResult = z.infer<typeof WorkspaceScanResult>;

export const runnerApi = {
  requests: {
    'auth.status': { params: z.strictObject({}), result: AuthStatusResult },
    'workspace.create': { params: z.strictObject({ name: WorkspaceName }), result: WorkspaceCreateResult },
    'workspace.scan': { params: z.strictObject({ name: WorkspaceName }), result: WorkspaceScanResult },
    'session.start': { params: z.strictObject({ config: SessionConfig }), result: Ok },
    'session.send': { params: z.strictObject({ id: z.string().min(1), message: z.string() }), result: Ok },
    'session.interrupt': { params: SessionRef, result: Ok },
    'session.close': { params: SessionRef, result: Ok },
  },
  notifications: {},
} as const satisfies Contract;
export type RunnerApi = typeof runnerApi;

// --- runner → app ---------------------------------------------------------

export const RunnerHello = z.strictObject({
  liveSessionIds: z.array(z.string()),
  runnerVersion: z.string(),
  sdkVersion: z.string(),
});
export type RunnerHello = z.infer<typeof RunnerHello>;

/** From the SDK's canUseTool; answered with the SDK's PermissionResult shape. */
export const PermissionRequestParams = z.strictObject({
  id: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  suggestions: z.array(z.unknown()).optional(),
  toolUseId: z.string().optional(),
});
export type PermissionRequestParams = z.infer<typeof PermissionRequestParams>;

export const PermissionResult = z.discriminatedUnion('behavior', [
  z.object({
    behavior: z.literal('allow'),
    updatedInput: z.record(z.string(), z.unknown()).optional(),
    updatedPermissions: z.array(z.unknown()).optional(),
  }),
  z.object({
    behavior: z.literal('deny'),
    message: z.string(),
    interrupt: z.boolean().optional(),
  }),
]);
export type PermissionResult = z.infer<typeof PermissionResult>;

/** From the harness tools (mcp__harness__*). Every tool answers at once. */
export const HarnessCallParams = z.strictObject({
  id: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
export type HarnessCallParams = z.infer<typeof HarnessCallParams>;

export const HarnessCallResult = z.object({
  content: z.string(),
  isError: z.boolean().optional(),
});
export type HarnessCallResult = z.infer<typeof HarnessCallResult>;

export const appApi = {
  requests: {
    'permission.request': { params: PermissionRequestParams, result: PermissionResult },
    'harness.call': { params: HarnessCallParams, result: HarnessCallResult },
  },
  notifications: {
    'runner.hello': { params: RunnerHello },
    'session.event': { params: z.strictObject({ id: z.string().min(1), message: z.unknown() }) },
    'session.ended': { params: z.strictObject({ id: z.string().min(1), subtype: z.string() }) },
  },
} as const satisfies Contract;
export type AppApi = typeof appApi;
