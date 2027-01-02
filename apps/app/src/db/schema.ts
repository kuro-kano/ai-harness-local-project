import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Effort, HarnessCallResult, Plan, PlannerError, SessionConfigSnapshot, WrittenFile } from '@harness/shared';

/**
 * Every table in DESIGN.md "Data model & interfaces". Times are epoch milliseconds.
 * Entity ids are UUIDv7 text (time-ordered); the append-only tables (events, usage)
 * use integer ids. Enum columns are typed text; Zod validates values at the edges.
 */

const now = sql`(cast(unixepoch('subsec') * 1000 as integer))`;

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  summary: text('summary'),
  treeHash: text('tree_hash'),
  updatedAt: integer('updated_at').notNull().default(now),
});

/**
 * The Claude models that sessions can use (DESIGN.md "เลือก model ได้อิสระ", decision 2): what Claude Code
 * answered last (`claude`), IDs that the user added (`user`), and IDs that an agent or a setting names and the
 * answer does not (`used`). Ollama models and prices are not in here: they come from Ollama and models.yaml.
 */
export const models = sqliteTable('models', {
  /** A family (`opus`) for `claude`, else a full ID. */
  id: text('id').primaryKey(),
  source: text('source', { enum: ['claude', 'user', 'used'] }).notNull(),
  /** The full ID. */
  model: text('model').notNull(),
  /** Null while unknown. */
  effortsJson: text('efforts_json', { mode: 'json' }).$type<Effort[]>(),
  autoMode: integer('auto_mode', { mode: 'boolean' }),
  /** Whether the login has it. `claude` rows are always `ok`. */
  state: text('state', { enum: ['ok', 'unchecked', 'missing'] }).notNull(),
  /** In Claude Code's order. */
  position: integer('position').notNull().default(0),
  checkedAt: integer('checked_at'),
});

/**
 * The switches that say which models the Planner may pick by itself, as far as the user turned them (DESIGN.md
 * "เลือก model ได้อิสระ", decision 6). Not in `models`: its `claude` rows are written again at every refresh, and
 * it has no Ollama models.
 */
export const plannerModels = sqliteTable('planner_models', {
  /** A family, a full ID or `ollama:<name>`. */
  id: text('id').primaryKey(),
  allowed: integer('allowed', { mode: 'boolean' }).notNull(),
});

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    /** What the user typed in New task (header, and works without the Planner). */
    request: text('request').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    status: text('status', { enum: ['planning', 'running', 'waiting', 'idle', 'done', 'cancelled'] }).notNull(),
    budgetCapUsd: real('budget_cap_usd').notNull(),
    plannerEffort: text('planner_effort', { enum: ['xhigh', 'high'] }).notNull(),
    /** A copy of `planner.model` taken when the task was created, so revisions keep one model and cache. Null when skipped. */
    plannerModel: text('planner_model'),
    /** The Planner's SDK session, which revisions resume. */
    plannerSdkSessionId: text('planner_sdk_session_id'),
    /** SHA-256 (hex) of the Planner's gateway token while its process is open (DESIGN.md "อายุของ token"). */
    plannerTokenHash: text('planner_token_hash').unique(),
    /** How the latest draft went. Null = the Planner was skipped. */
    plannerStatus: text('planner_status', { enum: ['drafting', 'ready', 'stopped', 'failed'] }),
    /** Why the latest draft failed (PlannerError). */
    plannerErrorJson: text('planner_error_json', { mode: 'json' }).$type<PlannerError>(),
    /** When the latest draft ended (ms): with a plan, stopped or failed. Null while one drafts, and when not recorded. */
    plannerFinishedAt: integer('planner_finished_at'),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [index('tasks_created_at_idx').on(t.createdAt)],
);

export const plans = sqliteTable(
  'plans',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    json: text('json', { mode: 'json' }).$type<Plan>().notNull(),
    editedJson: text('edited_json', { mode: 'json' }).$type<Plan>(),
    /** Keys of the sessions that start with auto-accept on (`main`, `w1`). Null = none. */
    autoAcceptJson: text('auto_accept_json', { mode: 'json' }).$type<string[]>(),
    status: text('status', { enum: ['proposed', 'approved', 'superseded', 'cancelled'] }).notNull(),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('plans_task_version_idx').on(t.taskId, t.version)],
);

export const plannerTurns = sqliteTable(
  'planner_turns',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content: text('content').notNull(),
    planId: text('plan_id').references(() => plans.id),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [index('planner_turns_task_idx').on(t.taskId, t.createdAt)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    parentId: text('parent_id').references((): AnySQLiteColumn => sessions.id),
    role: text('role', { enum: ['main', 'worker'] }).notNull(),
    /** "main" for the main session, the plan's worker key (w1, w2, ...) for workers. */
    key: text('key'),
    agent: text('agent').notNull(),
    provider: text('provider', { enum: ['anthropic', 'ollama', 'mock'] }).notNull(),
    /** The full ID that runs, or ran last. The model and the effort of `config_json` are the same. */
    model: text('model').notNull(),
    /**
     * What the user has picked instead: the next turn begins on it. Also there while Claude Code is being asked to
     * change, so an open process of a session that has one, and is in no turn, may run on either.
     */
    nextModel: text('next_model'),
    effort: text('effort', { enum: ['low', 'medium', 'high', 'xhigh', 'max'] }),
    status: text('status', {
      enum: ['queued', 'running', 'waiting', 'idle', 'limited', 'done', 'error', 'interrupted'],
    }).notNull(),
    sdkSessionId: text('sdk_session_id'),
    /** The user lets Claude Code decide on tool calls (the SDK's `auto` mode). Every start uses it. Never true for Ollama. */
    autoAccept: integer('auto_accept', { mode: 'boolean' }).notNull().default(false),
    budgetUsd: real('budget_usd').notNull(),
    /** SHA-256 (hex) of the gateway session token; the token itself is never stored. */
    tokenHash: text('token_hash').unique(),
    /** The config of the last start, without env, tokens or MCP definitions. Null before the first start. */
    configJson: text('config_json', { mode: 'json' }).$type<SessionConfigSnapshot>(),
    /** The last row of `restores` that it was told of. */
    restoresSeen: integer('restores_seen').notNull().default(0),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [
    index('sessions_task_idx').on(t.taskId),
    uniqueIndex('sessions_task_key_idx').on(t.taskId, t.key),
  ],
);

/** What the user has restored (DESIGN.md "ย้อนไฟล์ (undo)"), to tell the sessions of the workspace. */
export const restores = sqliteTable(
  'restores',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The turn that the snapshot came before. No session: an earlier restore took it. No turn: the session is gone. */
    sessionId: text('session_id'),
    turn: integer('turn'),
    filesJson: text('files_json', { mode: 'json' }).$type<WrittenFile[]>().notNull(),
    /** The snapshot that holds the files as they were before it, and when the one was taken that it went to. Null in rows from before migration 0007. */
    savedAs: text('saved_as'),
    restoredTo: integer('restored_to'),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [index('restores_workspace_idx').on(t.workspaceId, t.id)],
);

export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    payloadJson: text('payload_json', { mode: 'json' }).$type<unknown>().notNull(),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('events_session_seq_idx').on(t.sessionId, t.seq)],
);

export const mailbox = sqliteTable(
  'mailbox',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fromSession: text('from_session').references(() => sessions.id),
    toSession: text('to_session').references(() => sessions.id),
    type: text('type', {
      enum: ['brief', 'instruction', 'report', 'question', 'answer', 'held', 'approval_result', 'withdrawn'],
    }).notNull(),
    bodyJson: text('body_json', { mode: 'json' }).$type<unknown>().notNull(),
    createdAt: integer('created_at').notNull().default(now),
    deliveredAt: integer('delivered_at'),
  },
  (t) => [index('mailbox_to_idx').on(t.toSession, t.deliveredAt)],
);

/**
 * What app answered to each call of a harness tool, stored together with what the call did: the runner
 * sends a call again when the answer was lost with the connection, also after app has restarted.
 */
export const harnessCalls = sqliteTable(
  'harness_calls',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    toolUseId: text('tool_use_id').notNull(),
    answerJson: text('answer_json', { mode: 'json' }).$type<HarnessCallResult>().notNull(),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.toolUseId] })],
);

export const approvals = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['tool', 'question', 'plan_delta', 'budget'] }).notNull(),
    requestJson: text('request_json', { mode: 'json' }).$type<unknown>().notNull(),
    decisionJson: text('decision_json', { mode: 'json' }).$type<unknown>(),
    createdAt: integer('created_at').notNull().default(now),
    decidedAt: integer('decided_at'),
  },
  (t) => [index('approvals_session_idx').on(t.sessionId)],
);

export const permissionRules = sqliteTable(
  'permission_rules',
  {
    id: text('id').primaryKey(),
    agent: text('agent').notNull(),
    rule: text('rule').notNull(),
    decision: text('decision', { enum: ['allow', 'deny'] }).notNull(),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('permission_rules_agent_rule_idx').on(t.agent, t.rule)],
);

export const usage = sqliteTable(
  'usage',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** Null for local jobs that belong to no task (e.g. a workspace summary). */
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    /** Null = the Planner or a local job. */
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    /**
     * Who metered the call: the gateway, or SDK messages (subscription mode). The daily cap
     * sums only `gateway`. The default exists because SQLite needs one to add the column;
     * UsageService always sets it.
     */
    source: text('source', { enum: ['gateway', 'sdk'] }).notNull().default('gateway'),
    /**
     * What made the call, since a null session_id alone does not say (DESIGN.md `usage`): a
     * session, a task's Planner, a local job (P4), or the plan-limit check of the rail. `helper`: a
     * call that Claude Code made beside the conversation of a session, such as the check of a model.
     * The default exists because SQLite needs one to add the column; UsageService always sets it.
     */
    kind: text('kind', { enum: ['session', 'helper', 'planner', 'local_job', 'limits_check'] })
      .notNull()
      .default('session'),
    provider: text('provider', { enum: ['anthropic', 'ollama', 'mock'] }).notNull(),
    model: text('model').notNull(),
    input: integer('input').notNull().default(0),
    cacheWrite5m: integer('cache_write_5m').notNull().default(0),
    cacheWrite1h: integer('cache_write_1h').notNull().default(0),
    cacheRead: integer('cache_read').notNull().default(0),
    output: integer('output').notNull().default(0),
    webSearches: integer('web_searches').notNull().default(0),
    /** Subscription mode: API-equivalent cost from models.yaml. */
    costUsd: real('cost_usd').notNull().default(0),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [
    index('usage_created_at_idx').on(t.createdAt),
    index('usage_task_idx').on(t.taskId),
    index('usage_session_idx').on(t.sessionId),
  ],
);

export const planLimits = sqliteTable('plan_limits', {
  window: text('window', { enum: ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'fable_share'] }).primaryKey(),
  status: text('status').notNull(),
  utilization: real('utilization'),
  resetsAt: integer('resets_at'),
  updatedAt: integer('updated_at').notNull().default(now),
});

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  /** JSON text of one value; see SettingsSchema in @harness/shared. */
  valueJson: text('value_json').notNull(),
});
