import { z } from 'zod';
import { AgentFrontmatter, AgentName } from './agent.ts';
import {
  AuthMode,
  Effort,
  PlanLimitWindow,
  PlanStatus,
  PlannerEffort,
  Provider,
  SessionPermissionMode,
  SessionRole,
  SessionStatus,
  TaskStatus,
} from './enums.ts';
import { familyOf } from './models.ts';
import { Plan, PlanValidationContext, Report, WorkerKey } from './plan.ts';
import { PlannerError, PlannerState } from './planner.ts';
import { WorkspaceScanResult } from './rpc/methods.ts';
import { SettingsSchema } from './settings.ts';
import { ListedSnapshot, RestoreNotice, RestorePaths, RestoreResult, SnapshotChanges, SnapshotId } from './snapshots.ts';
import { WorkspaceName } from './workspace.ts';

/** Request and response bodies of the browser ↔ app REST API. Times are epoch milliseconds. */

export const ApiError = z.object({
  /** `details`: a list that goes with the code, such as the errors of a plan with `plan_invalid`. */
  error: z.object({ code: z.string(), message: z.string(), details: z.array(z.string()).optional() }),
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

/** GET /api/workspaces/:name/scan: what the runner found. */
export const WorkspaceScanResponse = WorkspaceScanResult;
export type WorkspaceScanResponse = z.infer<typeof WorkspaceScanResponse>;

/** A session, for the undo screen. */
export const SnapshotSession = z.object({ id: z.string(), role: SessionRole, key: z.string().nullable(), taskId: z.string(), taskTitle: z.string() });
export type SnapshotSession = z.infer<typeof SnapshotSession>;

/** What main says to a worker: its first message, more work, or the answer to its question. */
export const FromMain = z.enum(['brief', 'instruction', 'answer']);
export type FromMain = z.infer<typeof FromMain>;

/** What a message to main holds from its workers, one for each block in its text. `status`: how a worker reported. */
export const FromWorker = z.discriminatedUnion('type', [
  z.object({ type: z.literal('report'), key: z.string(), status: Report.shape.status }),
  z.object({ type: z.literal('question'), key: z.string() }),
]);
export type FromWorker = z.infer<typeof FromWorker>;

/** What a turn began with, as in HarnessMessageEvent. */
export const SnapshotMessage = z.object({
  origin: z.enum(['user', 'harness', 'plan', 'main', 'worker']),
  /** On one line, and only its start. */
  text: z.string(),
  planVersion: z.number().int().positive().optional(),
  type: FromMain.optional(),
  from: z.array(FromWorker).optional(),
});
export type SnapshotMessage = z.infer<typeof SnapshotMessage>;

/**
 * Turns that begin with the same files share a snapshot. `takenAt`, `sessionId`, `session` and
 * `message` are then about the last of them, the one right before the files changed.
 */
export const SnapshotDto = ListedSnapshot.extend({
  /** Whose turn came after it. Null for one that a restore took (`sessionId` is null too), and for a session that is gone. */
  session: SnapshotSession.nullable(),
  /** What that turn began with. Null without a session. */
  message: SnapshotMessage.nullable(),
  /** The restore that came after it: when the snapshot was taken that it went to, and how many files it changed. Null also when that was not recorded. */
  restore: z.object({ to: z.number().int(), files: z.number().int().positive() }).nullable(),
});
export type SnapshotDto = z.infer<typeof SnapshotDto>;

/** GET /api/workspaces/:name/snapshots: newest first. `busy`: who is writing there now, so that nothing can be restored. */
export const SnapshotsResponse = z.object({ snapshots: z.array(SnapshotDto), busy: z.array(SnapshotSession) });
export type SnapshotsResponse = z.infer<typeof SnapshotsResponse>;

/** GET /api/workspaces/:name/snapshots/:id: what changed since. */
export const SnapshotChangesResponse = SnapshotChanges;
export type SnapshotChangesResponse = z.infer<typeof SnapshotChangesResponse>;

/** POST /api/workspaces/:name/snapshots/:id/restore. 409 while a session that can write is at work there. */
export const RestoreRequest = z.strictObject({ paths: RestorePaths });
export type RestoreRequest = z.infer<typeof RestoreRequest>;
export const RestoreResponse = RestoreResult.pick({ restored: true, failed: true, savedAs: true });
export type RestoreResponse = z.infer<typeof RestoreResponse>;

// --- approvals ----------------------------------------------------------

const approvalBase = {
  id: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  createdAt: z.number(),
};

export const ToolApprovalRequest = z.object({
  toolUseId: z.string(),
  toolName: z.string(),
  input: z.record(z.string(), z.unknown()),
  title: z.string().nullable(),
  description: z.string().nullable(),
  decisionReason: z.string().nullable(),
  blockedPath: z.string().nullable(),
  /** The rules "always for this agent" would store, or null when it is not offered. */
  alwaysRules: z.array(z.string()).nullable(),
  defaultToNo: z.boolean(),
});
export type ToolApprovalRequest = z.infer<typeof ToolApprovalRequest>;

/** One question of the SDK's AskUserQuestion tool. */
export const UserQuestion = z.object({
  question: z.string(),
  header: z.string(),
  multiSelect: z.boolean().default(false),
  options: z.array(z.object({ label: z.string(), description: z.string().default(''), preview: z.string().optional() })),
});
export type UserQuestion = z.infer<typeof UserQuestion>;

export const QuestionApprovalRequest = z.object({ toolUseId: z.string(), questions: z.array(UserQuestion).min(1) });
export type QuestionApprovalRequest = z.infer<typeof QuestionApprovalRequest>;

export const BudgetScope = z.enum(['session', 'task', 'day']);
export type BudgetScope = z.infer<typeof BudgetScope>;

/** Every cap that is exceeded. With `day` among them the card has no "add" button. */
export const BudgetApprovalRequest = z.object({
  exceeded: z.array(z.object({ scope: BudgetScope, capUsd: z.number(), usedUsd: z.number() })).min(1),
});
export type BudgetApprovalRequest = z.infer<typeof BudgetApprovalRequest>;

/** The daily cap is a setting every task shares, so it is raised in Settings, not on a card. */
export function canAddBudget(request: BudgetApprovalRequest): boolean {
  return request.exceeded.every((e) => e.scope !== 'day');
}

/** Amount the budget card offers first. */
export const BUDGET_ADD_DEFAULT_USD = 1;

/** What the user is asked to decide anyway, with the numbers that it is about. */
export const PlanDeltaWarning = z.discriminatedUnion('kind', [
  /**
   * The task would have more workers than `workers.max_per_plan`: those of the plan, those started outside
   * it, and those whose cards still wait, of which there are `waiting` besides this one.
   */
  z.object({ kind: z.literal('max_workers'), max: z.number().int().nonnegative(), count: z.number().int().positive(), waiting: z.number().int().nonnegative().default(0) }),
  /**
   * What the task has spent, the budgets of the other cards that still wait (`waitingUsd`) and this worker's
   * budget are more than the task's cap, which still stops sessions.
   */
  z.object({ kind: z.literal('task_budget'), capUsd: z.number(), usedUsd: z.number(), waitingUsd: z.number().nonnegative().default(0), budgetUsd: z.number() }),
]);
export type PlanDeltaWarning = z.infer<typeof PlanDeltaWarning>;

/**
 * A worker that only the user can start (DESIGN.md "Plan delta card"): one outside the plan, or one that
 * the plan marks "รอฉันกด". The model and the effort are where the card's picker starts: what it shows when
 * the user answers is in the answer. No tool call waits for it: spawn_worker has answered pending_approval.
 */
export const PlanDeltaRequest = z.object({
  /** The call of spawn_worker that asked. */
  toolUseId: z.string().nullable(),
  key: WorkerKey,
  agent: AgentName,
  model: z.string(),
  /** As the plan or AGENT.md has it, also when the model does not support it. Null when AGENT.md has none, as on Ollama. */
  effort: Effort.nullable(),
  budgetUsd: z.number().positive(),
  /** Shown as plain text, never as Markdown, which hides comments and the targets of links. */
  brief: z.string(),
  /** A worker of the plan that the user starts ("รอฉันกด"). */
  planned: z.boolean(),
  /** Where the switch starts: off outside the plan, as on the Plan card for a planned worker. */
  autoAccept: z.boolean(),
  /** The workers whose reports it still waits for, when the card was last brought up to date. */
  waitsFor: z.array(WorkerKey),
  warnings: z.array(PlanDeltaWarning),
});
export type PlanDeltaRequest = z.infer<typeof PlanDeltaRequest>;

/** A card that waits for the user. */
export const PendingApproval = z.discriminatedUnion('kind', [
  z.object({ ...approvalBase, kind: z.literal('tool'), request: ToolApprovalRequest }),
  z.object({ ...approvalBase, kind: z.literal('question'), request: QuestionApprovalRequest }),
  z.object({ ...approvalBase, kind: z.literal('budget'), request: BudgetApprovalRequest }),
  z.object({ ...approvalBase, kind: z.literal('plan_delta'), request: PlanDeltaRequest }),
]);
export type PendingApproval = z.infer<typeof PendingApproval>;

/** A model as it is stored: a family, a full ID or `ollama:<name>`. The server checks it against the list of models. */
const ModelId = z.string().min(1).max(200);

/** Body of POST /api/approvals/:id. `kind` must match the card. */
export const ApprovalDecision = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tool'),
    decision: z.enum(['allow_once', 'allow_always', 'deny']),
    /** With deny: what to tell the agent. */
    message: z.string().trim().min(1).max(4000).optional(),
  }),
  z.strictObject({
    kind: z.literal('question'),
    /** Question text to the chosen labels or typed text; more than one only for multi-select. */
    answers: z.record(z.string(), z.array(z.string().trim().min(1).max(4000)).min(1)),
  }),
  z.discriminatedUnion('decision', [
    z.strictObject({ kind: z.literal('budget'), decision: z.literal('add'), amountUsd: z.number().positive().max(1000) }),
    z.strictObject({ kind: z.literal('budget'), decision: z.literal('stop') }),
  ]),
  z.discriminatedUnion('decision', [
    /**
     * What the card showed: the picked model, its effort (null for a model without one) and the switch, which
     * only the user can turn on. Exactly this starts.
     */
    z.strictObject({ kind: z.literal('plan_delta'), decision: z.literal('approve'), model: ModelId, effort: Effort.nullable(), autoAccept: z.boolean() }),
    /** `message`: why, for main. */
    z.strictObject({ kind: z.literal('plan_delta'), decision: z.literal('refuse'), message: z.string().trim().min(1).max(4000).optional() }),
  ]),
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

// --- agents -------------------------------------------------------------

/** Errors make an agent unusable for new sessions; warnings are shown but do not block saving. */
export const AgentIssue = z.object({
  severity: z.enum(['error', 'warning']),
  message: z.string(),
  /** 1-based line in AGENT.md, or null when the problem has no single place. */
  line: z.number().int().positive().nullable(),
});
export type AgentIssue = z.infer<typeof AgentIssue>;

export const AgentState = z.enum(['valid', 'warning', 'error']);
export type AgentState = z.infer<typeof AgentState>;

export function agentState(issues: readonly AgentIssue[]): AgentState {
  if (issues.some((i) => i.severity === 'error')) return 'error';
  return issues.length > 0 ? 'warning' : 'valid';
}

export const AgentDto = z.object({
  /** Folder name; a broken file may not have a readable one inside. */
  name: z.string(),
  state: AgentState,
  issues: z.array(AgentIssue),
  /** Null when the front matter cannot be read. */
  frontmatter: AgentFrontmatter.nullable(),
});
export type AgentDto = z.infer<typeof AgentDto>;

export const AgentsResponse = z.object({ agents: z.array(AgentDto) });
export type AgentsResponse = z.infer<typeof AgentsResponse>;

/** GET and PUT /api/agents/:name */
export const AgentDetail = AgentDto.extend({ content: z.string() });
export type AgentDetail = z.infer<typeof AgentDetail>;

const AgentContent = z.string().max(200_000);

export const SaveAgentRequest = z.strictObject({ content: AgentContent });
export type SaveAgentRequest = z.infer<typeof SaveAgentRequest>;

/** `name` is the folder the content is meant for, because `name` in the file must match it. */
export const ValidateAgentRequest = z.strictObject({ name: AgentName, content: AgentContent });
export type ValidateAgentRequest = z.infer<typeof ValidateAgentRequest>;

/** `readable`: whether the front matter is YAML that can be read at all. The picker on the Agents page needs that. */
export const ValidateAgentResponse = z.object({ state: AgentState, issues: z.array(AgentIssue), readable: z.boolean() });
export type ValidateAgentResponse = z.infer<typeof ValidateAgentResponse>;

// --- tasks and sessions -------------------------------------------------

const MessageText = z.string().trim().min(1).max(100_000);

/**
 * POST /api/tasks. Without `skipPlanner` the Planner drafts a plan first. With it the task starts
 * at once on `agent`. What is picked here applies to this task only: Settings and AGENT.md stay as they are.
 */
export const CreateTaskRequest = z
  .strictObject({
    request: MessageText,
    workspaceId: z.string().min(1),
    /** Omitted: `budget.task_usd` from Settings. */
    budgetUsd: z.number().positive().max(1000).optional(),
    skipPlanner: z.boolean().optional(),
    /** Omitted: `planner.model` from Settings. */
    plannerModel: ModelId.optional(),
    /** Omitted: `planner.effort` from Settings. */
    plannerEffort: PlannerEffort.optional(),
    /** Only with `skipPlanner`, as `model` and `effort`, which come from its AGENT.md when they are omitted. */
    agent: AgentName.optional(),
    model: ModelId.optional(),
    effort: Effort.optional(),
  })
  .superRefine((body, ctx) => {
    const skip = body.skipPlanner === true;
    if (skip && body.agent === undefined) {
      ctx.addIssue({ code: 'custom', path: ['agent'], message: 'agent is required with skipPlanner' });
    }
    for (const field of ['agent', 'model', 'effort'] as const) {
      if (!skip && body[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message: `${field} is only used with skipPlanner; the Planner picks it` });
    }
    if (skip && body.plannerModel !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['plannerModel'], message: 'plannerModel is not used with skipPlanner' });
    }
  });
export type CreateTaskRequest = z.infer<typeof CreateTaskRequest>;

/** `sessionId` is the main session on the skip path, null while the Planner drafts. */
export const CreateTaskResponse = z.object({ taskId: z.string(), sessionId: z.string().nullable() });
export type CreateTaskResponse = z.infer<typeof CreateTaskResponse>;

/** Question text to the chosen labels or typed text; more than one only for multi-select. */
export const PlanAnswers = z.record(z.string(), z.array(z.string().trim().min(1).max(4000)).min(1));
export type PlanAnswers = z.infer<typeof PlanAnswers>;

/** POST /api/plans/:id/revise: feedback, answers or both. The card's edits go with them from `plans.edited_json`. */
export const RevisePlanRequest = z
  .strictObject({ feedback: MessageText.optional(), answers: PlanAnswers.optional() })
  .refine((body) => body.feedback !== undefined || Object.keys(body.answers ?? {}).length > 0, {
    message: 'feedback or answers is required',
  });
export type RevisePlanRequest = z.infer<typeof RevisePlanRequest>;

/**
 * POST /api/tasks/:id/planner/revise: a message to the Planner when no plan waits, after a first
 * draft that stopped or failed (also "out of turns without a plan"). With a plan, revise the plan.
 */
export const RevisePlannerRequest = z.strictObject({ feedback: MessageText });
export type RevisePlannerRequest = z.infer<typeof RevisePlannerRequest>;

/** POST /api/plans/:id/approve: no fields. The plan approved is `plans.edited_json`, or the plan when there is none. */
export const ApprovePlanRequest = z.strictObject({});
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequest>;

/**
 * PUT /api/plans/:id/edits: the plan as the card shows it, the whole of it, sent debounced while
 * the user edits (DESIGN.md "Plan card"). Null, or a plan equal to the Planner's, clears the edits.
 * `autoAccept` names the sessions (`main`, `w1`) that start with auto-accept on. It is the user's
 * own and no part of the plan, so it is no edit; left out, none does.
 */
export const SavePlanEditsRequest = z.strictObject({ edited: Plan.nullable(), autoAccept: z.array(z.string()).default([]) });
export type SavePlanEditsRequest = z.infer<typeof SavePlanEditsRequest>;

/** What is stored now (null: no edits) and the checks of the plan that Confirm would approve. */
export const SavePlanEditsResponse = z.object({ edited: Plan.nullable(), autoAccept: z.array(z.string()), warnings: z.array(z.string()) });
export type SavePlanEditsResponse = z.infer<typeof SavePlanEditsResponse>;

export const ApprovePlanResponse = z.object({ sessionId: z.string() });
export type ApprovePlanResponse = z.infer<typeof ApprovePlanResponse>;

/** PUT /api/sessions/:id/auto-accept. 409 for an Ollama session, and when Claude Code refuses. */
export const SetAutoAcceptRequest = z.strictObject({ enabled: z.boolean() });
export type SetAutoAcceptRequest = z.infer<typeof SetAutoAcceptRequest>;

/**
 * PUT /api/sessions/:id/model: another Claude model for a session on one. During a turn it waits for the next, and
 * the model that runs takes it back. 409 for Ollama on either side, and when Claude Code refuses.
 */
export const SetModelRequest = z.strictObject({ model: ModelId });
export type SetModelRequest = z.infer<typeof SetModelRequest>;

/** Not one that begins with a command that `refusedCommand` names: 400. */
export const SendMessageRequest = z.strictObject({ text: MessageText });
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

/** GET /api/sessions/:id/events?after=<seq>: events with a higher seq, oldest first. */
export const SessionEventsQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0) });
export type SessionEventsQuery = z.infer<typeof SessionEventsQuery>;

export const SessionEventDto = z.object({
  seq: z.number().int(),
  type: z.string(),
  payload: z.unknown(),
  createdAt: z.number(),
});
export type SessionEventDto = z.infer<typeof SessionEventDto>;

/** Events app writes itself, next to the SDK's messages (whose types have no dot). */
export const HARNESS_EVENT = {
  /** Text sent to the session: by the user, or by the harness (resume, budget raised). */
  message: 'harness.message',
  /** Why the session went to `error`. */
  error: 'harness.error',
  /** A call whose card closed without an answer. */
  notRun: 'harness.not_run',
  /** The session went to `limited`. */
  limited: 'harness.limited',
  /** Auto-accept was turned on or off. */
  autoAccept: 'harness.auto_accept',
  /** The session runs on another model from here on. */
  model: 'harness.model',
  /** A turn began without a snapshot of the workspace. */
  snapshotFailed: 'harness.snapshot_failed',
  /** In main's transcript: the task came to rest, and this text of main is the result of its round (DESIGN.md "ผลของงาน"). */
  result: 'harness.result',
  /** In main's transcript: a worker's report_progress. It never goes to main (DESIGN.md "Report และคำถามของ worker"). */
  progress: 'harness.progress',
} as const;
/**
 * What became of a Plan delta card, for the one line that main's transcript shows of app's message about it.
 * `withdrawn`: Stop task or Done took it back, which main hears with the next message that it gets anyway.
 */
export const PlanDeltaResult = z.object({
  key: WorkerKey,
  agent: AgentName,
  outcome: z.enum(['approved', 'refused', 'withdrawn']),
  /** A worker of the plan that the user starts ("รอฉันกด"): the line uses the words of the card's buttons. Left out by decisions from before it. */
  planned: z.boolean().optional(),
  /** What the user wrote with a refusal. */
  reason: z.string().optional(),
  /** With a refusal: the workers that wait for this one, which do not start now (DESIGN.md "Plan delta card", decision 4). */
  held: z.array(WorkerKey).optional(),
});
export type PlanDeltaResult = z.infer<typeof PlanDeltaResult>;

const MessageBody = z.object({
  text: z.string(),
  /** The notice that went to the session in front of the text (DESIGN.md "ย้อนไฟล์ (undo)"). */
  restored: RestoreNotice.optional(),
  /** The snapshot of the workspace that its turn began with. None for a message that joined a turn, or of a session that cannot write. */
  snapshot: SnapshotId.optional(),
  /** As far as app knows, the session does not have it yet: it waits in the queue or for the next turn, or it is on its way. */
  unsent: z.literal(true).optional(),
});
/**
 * `plan`: the approved prompt of plan v`planVersion`, main's first message. `main`: what main said to
 * this worker. Both count like the user's, so Resume after a failed start sends them again. `worker`:
 * reports and questions of workers, in the blocks that main reads; the only ones sent as `synthetic`.
 */
/**
 * Of what the user (or the approved plan) says to main: whether it began a round, because the task was at
 * rest (DESIGN.md "ผลของงาน"). Left out by messages from before rounds, and by those to a worker.
 */
const Round = { beginsRound: z.boolean().optional() };
export const HarnessMessageEvent = z.discriminatedUnion('origin', [
  MessageBody.extend({ origin: z.literal('user'), ...Round }),
  MessageBody.extend({ origin: z.literal('harness'), approval: PlanDeltaResult.optional() }),
  MessageBody.extend({ origin: z.literal('plan'), planVersion: z.number().int().positive(), ...Round }),
  MessageBody.extend({ origin: z.literal('main'), type: FromMain }),
  MessageBody.extend({ origin: z.literal('worker'), from: z.array(FromWorker).min(1) }),
]);
export type HarnessMessageEvent = z.infer<typeof HarnessMessageEvent>;
export const HarnessNotRunEvent = z.object({ toolUseId: z.string(), toolName: z.string() });
export type HarnessNotRunEvent = z.infer<typeof HarnessNotRunEvent>;

/** What a worker said with report_progress (`key`), as main's transcript shows it. Plain text: the worker wrote it. */
export const HarnessProgressEvent = z.object({ key: WorkerKey, text: z.string() });
export type HarnessProgressEvent = z.infer<typeof HarnessProgressEvent>;

/** `seq`: the assistant event of main whose text is the result. It stays the result until a message reaches main in the same round. */
export const HarnessResultEvent = z.object({ seq: z.number().int().positive() });
export type HarnessResultEvent = z.infer<typeof HarnessResultEvent>;

/** `refused`: why Claude Code would not run in `auto`, so the harness turned it off. Null when the user changed it. */
export const HarnessAutoAcceptEvent = z.object({ enabled: z.boolean(), refused: z.string().nullable() });
export type HarnessAutoAcceptEvent = z.infer<typeof HarnessAutoAcceptEvent>;

/**
 * The user's switch to another model, once it has taken effect (DESIGN.md "เลือก model ได้อิสระ", decision 57). Full
 * IDs. The effort is null for a model without one. `autoAcceptOff`: the switch also turned auto-accept off, and why.
 */
export const HarnessModelEvent = z.object({
  from: z.string(),
  to: z.string(),
  effort: z.object({ from: Effort.nullable(), to: Effort.nullable() }),
  autoAcceptOff: z.enum(['no_auto_mode']).nullable(),
});
export type HarnessModelEvent = z.infer<typeof HarnessModelEvent>;

/** Why there is no snapshot: it took too long, or `message` says what went wrong. */
export const HarnessSnapshotFailedEvent = z.object({ reason: z.enum(['timeout', 'failed']), message: z.string() });
export type HarnessSnapshotFailedEvent = z.infer<typeof HarnessSnapshotFailedEvent>;

/** The plan limit a session has hit; the payload of `harness.limited`. */
export const SessionLimit = z.object({
  /** Null when the SDK names a window we do not keep. */
  window: PlanLimitWindow.nullable(),
  /** Milliseconds. Null when the SDK gives no time; then the session waits for the user. */
  resetsAt: z.number().nullable(),
  /** The plan was used up and the last message ran on paid extra usage, so the harness stopped the turn. */
  extraUsage: z.boolean(),
});
export type SessionLimit = z.infer<typeof SessionLimit>;

/** The windows that count one family of models only. Every other one is the plan's, for all models. */
const LIMIT_FAMILY: Partial<Record<PlanLimitWindow, string>> = { seven_day_opus: 'opus', seven_day_sonnet: 'sonnet', fable_share: 'fable' };

/** Whether a limit stops this model too: it is one of the whole plan, or of the model's own family. A window that nobody knows counts as the plan's. */
export function limitStops({ window }: Pick<SessionLimit, 'window'>, model: string): boolean {
  const family = window && LIMIT_FAMILY[window];
  return !family || family === familyOf(model);
}

export const SessionErrorCode = z.enum([
  /** The runner refused or failed to open the session. */
  'start_failed',
  /** The login or API key was refused. */
  'auth_failed',
  /** Claude auth changed to subscription while the session used the gateway. */
  'auth_mode_changed',
  'max_turns',
  'api_error',
  'execution_error',
  /** Claude Code ended in the middle of a turn. */
  'session_crashed',
  /** Claude Code never said that the turn is over. The session keeps its write lock until the user stops it. */
  'turn_unclear',
  /** It runs on Fable, whose switch is off, so app did not start its next turn. */
  'fable_off',
  /** Claude Code did not take the model that the user had picked for this turn, so the turn did not start. */
  'model_refused',
]);
export type SessionErrorCode = z.infer<typeof SessionErrorCode>;
export const SessionError = z.object({ code: SessionErrorCode, message: z.string() });
export type SessionError = z.infer<typeof SessionError>;

export const SessionEventsResponse = z.object({
  events: z.array(SessionEventDto),
  /** True when the answer was cut; ask again with `after` = the last seq. */
  hasMore: z.boolean(),
});
export type SessionEventsResponse = z.infer<typeof SessionEventsResponse>;

/**
 * What the rail says about a task beyond its status and its Planner's (DESIGN.md "บรรทัดของ task ใน rail"): the
 * first that applies. Data, like `NodeState`: app works it out whenever it is read, and stores nothing.
 */
export const TaskLine = z.discriminatedUnion('kind', [
  /** The oldest card that waits for the user: of the session `key`, or the one that starts the worker `key`. `more`: how many others wait. */
  z.object({ kind: z.literal('needs'), key: WorkerKey, card: z.enum(['tool', 'question', 'budget', 'approve', 'start']), more: z.number().int().nonnegative() }),
  /** Main ended in an error. `goesOn`: something else in the task is still at work. */
  z.object({ kind: z.literal('error'), goesOn: z.boolean() }),
  /** A session waits for the plan's usage limit, main before the workers. Null: the reset time is not known. */
  z.object({ kind: z.literal('limit'), key: WorkerKey, resetsAt: z.number().nullable(), goesOn: z.boolean() }),
  /** This many sessions work. 0: something is on its way to one, or a turn is ending. */
  z.object({ kind: z.literal('working'), count: z.number().int().nonnegative() }),
  /** Nothing works yet, and a session waits in the queue for something that comes by itself. */
  z.object({ kind: z.literal('queued') }),
  /** Nothing goes on, and these were stopped: main alone, or workers. */
  z.object({ kind: z.literal('interrupted'), keys: z.array(WorkerKey).min(1) }),
  /** Nothing goes on, and these workers have not started: what they wait for reported `blocked`, or has not started itself. */
  z.object({ kind: z.literal('held'), keys: z.array(WorkerKey).min(1) }),
  /** Nothing goes on: the user can go on. */
  z.object({ kind: z.literal('idle') }),
  /** The task's status says it all: planning, done, cancelled. */
  z.object({ kind: z.literal('status') }),
]);
export type TaskLine = z.infer<typeof TaskLine>;

export const TaskListItem = z.object({
  id: z.string(),
  title: z.string(),
  status: TaskStatus,
  createdAt: z.number(),
  workspaceName: z.string().nullable(),
  /** The lamp of a planning task follows its Planner. */
  plannerState: PlannerState,
  line: TaskLine,
  /** The last event of its sessions, else when its Planner finished, else when it was created (ms). Says when a task that is over finished. */
  finishedAt: z.number(),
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
  /** The model that runs, or ran last: usage and limits go by it. */
  model: z.string(),
  /** What the user picked during a turn: the next one begins on it, whoever begins that. */
  nextModel: z.string().nullable(),
  effort: z.string().nullable(),
  /**
   * How many tokens another model would have to read again: what the last request held. Null when nobody knows:
   * before the first request, and from a compaction or `/clear` to the next one.
   */
  contextTokens: z.number().int().nonnegative().nullable(),
  status: SessionStatus,
  /** The user lets Claude Code decide on tool calls instead of being asked. Never for Ollama. */
  autoAccept: z.boolean(),
  /** What the session runs in: `auto` with auto-accept, else its agent's. Null before its first start. */
  permissionMode: SessionPermissionMode.nullable(),
  budgetUsd: z.number(),
  costUsd: z.number(),
  createdAt: z.number(),
  /** Why the session is in `error`. `code` picks the Thai copy; `message` is the English detail. */
  lastError: SessionError.nullable(),
  /** Set while the session is `limited`. */
  limit: SessionLimit.nullable(),
});
export type SessionDto = z.infer<typeof SessionDto>;

/** A worker's Plan delta card. `planned`: a worker of the plan set to "รอฉันกด", which the card starts. */
export const NodeCard = z.object({ key: WorkerKey, planned: z.boolean() });
export type NodeCard = z.infer<typeof NodeCard>;

/**
 * What a node of the session line says (DESIGN.md "Session line"): what the session does, else why it waits,
 * the first reason that applies. Data, which the web puts into words. App works it out whenever it is read
 * and tells the browser when it changes; nothing of it is stored.
 */
export const NodeState = z.discriminatedUnion('kind', [
  /** In a turn, or beginning one. The web says what it does, from its transcript ("Session กำลังทำอะไร"). */
  z.object({ kind: z.literal('working') }),
  /** A card of the session's own waits for the user. */
  z.object({ kind: z.literal('approval'), card: z.enum(['tool', 'question', 'budget']) }),
  /** Main: the Plan delta cards that wait for the user, oldest first. Main is idle meanwhile, the task `waiting`. */
  z.object({ kind: z.literal('cards'), cards: z.array(NodeCard).min(1) }),
  /** A worker without a session: its Plan delta card waits for the user. */
  z.object({ kind: z.literal('card'), planned: z.boolean() }),
  /** A worker without a session: the user refused its card. */
  z.object({ kind: z.literal('refused'), planned: z.boolean() }),
  /** A new worker in the queue, held: workers it waits for reported `blocked`, or the user did not start them. */
  z.object({ kind: z.literal('held'), blocked: z.array(WorkerKey), refused: z.array(WorkerKey) }),
  /** In the queue for the reports of these workers. */
  z.object({ kind: z.literal('depends_on'), keys: z.array(WorkerKey).min(1) }),
  /** The plan's usage limit: a new worker in the queue, or a session that is `limited`. Null: the reset time is not known. */
  z.object({ kind: z.literal('limit'), resetsAt: z.number().nullable() }),
  /** In the queue for the write lock: a session of this task has it (`key`, "main" for main), else another task or a restore. */
  z.object({ kind: z.literal('lock'), key: WorkerKey.nullable() }),
  /** In the queue for anything else (DESIGN.md "Worker, คิว และ write lock", the queue table). */
  z.object({ kind: z.literal('queued'), hold: z.enum(['runner', 'own_turn', 'ollama', 'slot', 'fable_off']) }),
  /** In the plan, or its card was withdrawn, and main has not asked for it (again). */
  z.object({ kind: z.literal('not_started') }),
  /** A worker that asked main something and has no answer yet. */
  z.object({ kind: z.literal('asked') }),
  /** A worker that reported, with how. */
  z.object({ kind: z.literal('reported'), status: Report.shape.status }),
  /** Main: waits for the reports of these workers. Held workers are not among them: nothing runs for them. */
  z.object({ kind: z.literal('waits_for'), keys: z.array(WorkerKey).min(1) }),
  /** Nothing beyond the session's status: idle, done, error or interrupted. */
  z.object({ kind: z.literal('status') }),
]);
export type NodeState = z.infer<typeof NodeState>;

export const SessionNode = z.object({
  /** "main", or the worker's key. */
  key: WorkerKey,
  /** Null for a worker that has no session yet: there is no transcript to open. */
  sessionId: z.string().nullable(),
  /** The agent that runs it, or would: the session's, else the plan's, else its newest card's. */
  agent: z.string(),
  state: NodeState,
});
export type SessionNode = z.infer<typeof SessionNode>;

/**
 * The latest draft that ended (DESIGN.md "Planner"): with a plan, stopped or failed. With a plan
 * waiting (state `waiting`), `stopped` or `failed` is a revision that did not finish, which the plan
 * card shows as a note.
 */
export const LastDraft = z.object({
  outcome: z.enum(['plan', 'stopped', 'failed']),
  /** Only with `failed`; null there too when the stored error does not parse. */
  error: PlannerError.nullable(),
  /** Milliseconds. Null when not recorded: drafts that stopped or failed before migration 0004. */
  finishedAt: z.number().nullable(),
});
export type LastDraft = z.infer<typeof LastDraft>;

export const PlannerDto = z.object({
  state: PlannerState,
  /** Null when the Planner was skipped. */
  model: z.string().nullable(),
  /** What it drafts with: the chosen effort, or what its model supports instead. Null for a model without effort. */
  effort: Effort.nullable(),
  /** When the latest message to the Planner was sent. Null before the first. */
  startedAt: z.number().nullable(),
  /** How the latest draft ended. Null while one drafts, and when the Planner was skipped. */
  lastDraft: LastDraft.nullable(),
  /** Usage of the task without a session: the Planner's drafts. */
  costUsd: z.number(),
});
export type PlannerDto = z.infer<typeof PlannerDto>;

export const PlanVersionDto = z.object({
  id: z.string(),
  version: z.number().int(),
  status: PlanStatus,
  createdAt: z.number(),
  plan: Plan,
  /**
   * The card's edits (`plans.edited_json`), stored as the user edits; null when nothing differs from
   * `plan`. Of an approved plan: what was approved. Of a superseded one: what went with its revise.
   */
  edited: Plan.nullable(),
  /** Keys of the sessions that start with auto-accept on (`plans.auto_accept_json`). */
  autoAccept: z.array(z.string()),
  /** validatePlan of `edited ?? plan` (what Confirm checks) against the agents, models and cap of now. Only for the proposed plan; empty for others. */
  warnings: z.array(z.string()),
  /**
   * The models that the user had picked on the card of the plan before this one, by row: whether this version `kept`
   * it or has another model there (DESIGN.md "เลือก model ได้อิสระ", decision 45). Only for the proposed plan.
   */
  picks: z.array(z.object({ key: z.string(), model: z.string(), kept: z.boolean() })),
  /** What was sent that led to this version: the request for the first draft, then the revise message. */
  message: z.string().nullable(),
  /** From the usage rows of its draft. Null without a draft (the skip path). */
  costUsd: z.number().nullable(),
  durationMs: z.number().nullable(),
  /** cache read ÷ (input + cache read + cache write), null without tokens. */
  cacheHitRate: z.number().nullable(),
});
export type PlanVersionDto = z.infer<typeof PlanVersionDto>;

export const TaskDetail = z.object({
  task: z.object({
    id: z.string(),
    title: z.string(),
    request: z.string(),
    status: TaskStatus,
    budgetCapUsd: z.number(),
    createdAt: z.number(),
    workspace: z.object({ id: z.string(), name: z.string() }).nullable(),
  }),
  sessions: z.array(SessionDto),
  /**
   * The session line after the Planner: main, every worker of the approved plan (also those that have not
   * started), then the workers outside it in the order their cards opened. Empty before main exists.
   */
  nodes: z.array(SessionNode),
  /** Oldest first. */
  pendingApprovals: z.array(PendingApproval),
  planner: PlannerDto,
  /** Every version, newest first. */
  plans: z.array(PlanVersionDto),
  /** What the Plan card checks its inline edits against, with validatePlan. */
  planValidation: PlanValidationContext,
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
  /** A real session failed to authenticate; cleared by the next successful one. */
  'session_auth_failed',
  /** A session has tools that are not on its list; cleared by the agent's next session without them. */
  'unexpected_tools',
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
    ollamaModels: z.array(z.object({ id: z.string(), label: z.string() })),
  }),
});
export type SettingsResponse = z.infer<typeof SettingsResponse>;
