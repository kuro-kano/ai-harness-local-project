import { z } from 'zod';
import { Effort, SessionPermissionMode } from '../enums.ts';
import { HarnessToolName } from '../harness-tools.ts';
import { ModelRow } from '../models.ts';
import { SessionConfig } from '../session-config.ts';
import { ListedSnapshot, RestorePaths, RestoreResult, SnapshotChanges, SnapshotId } from '../snapshots.ts';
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
const SnapshotRef = z.strictObject({ workspace: WorkspaceName, id: SnapshotId });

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
  /** Relative paths, sorted. */
  files: z.array(z.string()),
  truncated: z.boolean(),
  treeHash: z.string(),
  /** The root CLAUDE.md, or null. app does not mount workspaces/, so it gets the text here. */
  claudeMd: z.string().nullable(),
  claudeMdTruncated: z.boolean(),
});
export type WorkspaceScanResult = z.infer<typeof WorkspaceScanResult>;

export const ToolResultFile = z.strictObject({
  /** The start of the file: all of it, unless `truncated`. */
  text: z.string(),
  /** Length of the whole file. */
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ToolResultFile = z.infer<typeof ToolResultFile>;

export const runnerApi = {
  requests: {
    'auth.status': { params: z.strictObject({}), result: AuthStatusResult },
    /** One minimal request on the plan. Its SDK messages carry the current plan limits. */
    'limits.check': { params: z.strictObject({ model: z.string().min(1), effort: Effort }), result: z.strictObject({ messages: z.array(z.unknown()) }) },
    /** What Claude Code offers this login (`supportedModels()`), from a query that names no model. Asks no model anything. */
    'models.list': { params: z.strictObject({}), result: z.strictObject({ models: z.array(ModelRow) }) },
    /**
     * What Claude Code knows about one ID: its row, which a made-up ID has too, and with `exists` whether the
     * login has it (`setModel()`, one request of one token). `exists` in the answer is null when that could not be
     * found out, and `reason` says why.
     */
    'models.check': {
      params: z.strictObject({ model: z.string().min(1), exists: z.boolean() }),
      result: z.strictObject({ row: ModelRow.nullable(), exists: z.boolean().nullable(), reason: z.string().nullable() }),
    },
    'workspace.create': { params: z.strictObject({ name: WorkspaceName }), result: WorkspaceCreateResult },
    'workspace.scan': { params: z.strictObject({ name: WorkspaceName }), result: WorkspaceScanResult },
    /**
     * Before a turn that can write. The runner stops after 30 seconds (TIMEOUT), and answers only when
     * nothing reads the workspace any more. The newest one again when nothing has changed since.
     */
    'snapshot.take': { params: z.strictObject({ workspace: WorkspaceName, sessionId: z.string().min(1) }), result: z.strictObject({ id: SnapshotId }) },
    /** Newest first. It looks at the files of the workspace, so it can take as long as a snapshot (TIMEOUT). */
    'snapshot.list': { params: z.strictObject({ workspace: WorkspaceName }), result: z.strictObject({ snapshots: z.array(ListedSnapshot) }) },
    /** What changed since. INVALID_PARAMS for a snapshot that is not there (any more). */
    'snapshot.compare': { params: SnapshotRef, result: SnapshotChanges },
    /** Saves the files as they are, then brings back the ones named. Paths that have not changed are left alone. */
    'snapshot.restore': { params: SnapshotRef.extend({ paths: RestorePaths }), result: RestoreResult },
    'session.start': { params: z.strictObject({ config: SessionConfig }), result: Ok },
    /**
     * `synthetic`: a worker wrote the text, or app wrote it in a worker's name. Claude Code then tells
     * the model that it does not come from the user (DESIGN.md "ความต่างของ SDK" row 37).
     * `ids` name what is in the text. When the connection drops before the answer, app sends it again with
     * the same ids. If the runner took it the first time, it does not pass it on again, and `again` says so.
     */
    'session.send': {
      params: z.strictObject({ id: z.string().min(1), message: z.string(), synthetic: z.literal(true).optional(), ids: z.array(z.string().min(1)).optional() }),
      result: Ok.extend({ again: z.strictObject({ inTurn: z.boolean() }).optional() }),
    },
    'session.interrupt': { params: SessionRef, result: Ok },
    'session.close': { params: SessionRef, result: Ok },
    /** Also during a turn. The result is the mode now in effect, null when Claude Code does not name one. */
    'session.setPermissionMode': {
      params: z.strictObject({ id: z.string().min(1), mode: SessionPermissionMode }),
      result: z.strictObject({ mode: z.string().nullable() }),
    },
    /**
     * Only between turns. Claude Code first asks the API for the model (one request of one token) and holds messages
     * back meanwhile. The effort stays. MODEL_REFUSED with its reason: the session is still on the model it had.
     */
    'session.setModel': { params: z.strictObject({ id: z.string().min(1), model: z.string().min(1) }), result: Ok },
    /** A tool output that Claude Code saved to a file, also of a session that is closed. INVALID_PARAMS for every other path. */
    'session.readToolResult': { params: z.strictObject({ id: z.string().min(1), path: z.string().min(1) }), result: ToolResultFile },
  },
  notifications: {},
} as const satisfies Contract;
export type RunnerApi = typeof runnerApi;

// --- runner → app ---------------------------------------------------------

export const RunnerHello = z.strictObject({
  liveSessionIds: z.array(z.string()),
  runnerVersion: z.string(),
  sdkVersion: z.string(),
  /** Absolute path of the workspaces root as the runner sees it; app builds `cwd` from it. */
  workspacesDir: z.string().min(1),
  /** Absolute path that holds one folder per session (`<sessionsDir>/<session id>`); app refuses calls that reach another one. */
  sessionsDir: z.string().min(1),
});
export type RunnerHello = z.infer<typeof RunnerHello>;

/**
 * Which sessions are in a turn, after every runner.hello and after the events that waited for app, so that
 * it never overtakes one of them. Until then app does not know who has a write lock or a slot
 * (DESIGN.md "Worker, คิว และ write lock").
 */
export const RunnerTurnsParams = z.strictObject({
  inTurn: z.array(z.string()),
  /** Those of them whose end Claude Code has not told (session.turnUnclear). */
  unclear: z.array(z.string()),
});
export type RunnerTurnsParams = z.infer<typeof RunnerTurnsParams>;

/** From the SDK's canUseTool; answered with the SDK's PermissionResult shape. */
export const PermissionRequestParams = z.strictObject({
  id: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  suggestions: z.array(z.unknown()).optional(),
  /** Identifies the call: a request sent again after a reconnect matches the same card. */
  toolUseId: z.string().min(1),
  // Text for the card, when the SDK provides it.
  title: z.string().optional(),
  description: z.string().optional(),
  decisionReason: z.string().optional(),
  blockedPath: z.string().optional(),
  /** The SDK asks hosts not to offer "always" for this call. */
  suppressAlwaysAllowRule: z.boolean().optional(),
  /** The SDK asks hosts not to make approving the default action for this call. */
  defaultToNo: z.boolean().optional(),
});
export type PermissionRequestParams = z.infer<typeof PermissionRequestParams>;

/** The SDK gave up on a call that was waiting for an answer, so its card has no use any more. */
export const PermissionCancelledParams = z.strictObject({ id: z.string().min(1), toolUseId: z.string().min(1) });
export type PermissionCancelledParams = z.infer<typeof PermissionCancelledParams>;

/**
 * Why a session's query() ended: the idle timer, a session.close from app, an exit on its
 * own, or a failure (then `error` says what happened).
 */
export const SessionEndReason = z.enum(['idle_timeout', 'closed', 'exited', 'error']);
export type SessionEndReason = z.infer<typeof SessionEndReason>;

export const SessionEndedParams = z.strictObject({
  id: z.string().min(1),
  /** Subtype of the last SDK result, or null when the session ended before one. */
  subtype: z.string().nullable(),
  reason: SessionEndReason,
  error: z.string().nullable(),
});
export type SessionEndedParams = z.infer<typeof SessionEndedParams>;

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
  /**
   * Identifies the call. The same call comes again after a reconnect, and app must not act on it
   * twice. A call that asked for approval first has the same id in its permission.request.
   */
  toolUseId: z.string().min(1),
  tool: HarnessToolName,
  /** Checked against the tool's input (HARNESS_TOOLS). */
  args: z.record(z.string(), z.unknown()),
});
export type HarnessCallParams = z.infer<typeof HarnessCallParams>;

export const HarnessCallResult = z.object({
  /** What the model reads. */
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
    'runner.turns': { params: RunnerTurnsParams },
    'session.event': { params: z.strictObject({ id: z.string().min(1), message: z.unknown() }) },
    /** Claude Code is done with every message that the session was sent. Comes after the events of the turn. */
    'session.turnOver': { params: SessionRef },
    /**
     * Claude Code has been idle for a while and has not said how a message ended. The turn still counts as
     * running: only session.turnOver or session.ended ends it.
     */
    'session.turnUnclear': { params: SessionRef },
    'session.ended': { params: SessionEndedParams },
    'permission.cancelled': { params: PermissionCancelledParams },
  },
} as const satisfies Contract;
export type AppApi = typeof appApi;
