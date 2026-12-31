import { describe, expect, it } from 'vitest';
import {
  ApprovalDecision,
  ApprovePlanRequest,
  CreateTaskRequest,
  HarnessMessageEvent,
  PendingApproval,
  RevisePlanRequest,
  SavePlanEditsRequest,
  SessionEventsQuery,
  ValidateAgentRequest,
  agentState,
  appApi,
  canAddBudget,
  runnerApi,
} from '../src/index.ts';

describe('CreateTaskRequest', () => {
  const body = { request: '  create hello.txt  ', workspaceId: 'w1' };

  it('trims the request and leaves the budget, the effort and skipping to Settings and the Planner', () => {
    expect(CreateTaskRequest.parse(body)).toEqual({ ...body, request: 'create hello.txt' });
    expect(CreateTaskRequest.parse({ ...body, plannerEffort: 'high', budgetUsd: 2 })).toMatchObject({ plannerEffort: 'high', budgetUsd: 2 });
  });

  it('takes an agent with skipPlanner, and only then', () => {
    expect(CreateTaskRequest.parse({ ...body, skipPlanner: true, agent: 'coder' })).toMatchObject({ skipPlanner: true, agent: 'coder' });
    expect(CreateTaskRequest.safeParse({ ...body, skipPlanner: true }).error?.issues).toMatchObject([{ path: ['agent'], message: 'agent is required with skipPlanner' }]);
    expect(CreateTaskRequest.safeParse({ ...body, agent: 'coder' }).success).toBe(false);
    expect(CreateTaskRequest.safeParse({ ...body, skipPlanner: false, agent: 'coder' }).success).toBe(false);
  });

  it("takes the Planner's model without skipPlanner, and the model and effort of the agent only with it", () => {
    const planned = { plannerModel: 'claude-opus-5-5', plannerEffort: 'high' };
    const skipped = { skipPlanner: true, agent: 'coder', model: 'claude-opus-5-5', effort: 'max' };
    expect(CreateTaskRequest.parse({ ...body, ...planned })).toMatchObject(planned);
    expect(CreateTaskRequest.parse({ ...body, ...skipped })).toMatchObject(skipped);
    const refused = (patch: object) => CreateTaskRequest.safeParse({ ...body, ...patch }).error?.issues.map((i) => i.path.join());
    expect(refused({ model: 'claude-opus-5-5', effort: 'low' })).toEqual(['model', 'effort']);
    expect(refused({ ...skipped, plannerModel: 'claude-opus-5-5' })).toEqual(['plannerModel']);
  });

  it.each([{ request: '   ' }, { skipPlanner: true, agent: '../coder' }, { budgetUsd: 0 }, { plannerEffort: 'max' }, { plannerModel: '' }, { plannerModel: 'x'.repeat(201) }])('rejects %j', (patch) => {
    expect(CreateTaskRequest.safeParse({ ...body, ...patch }).success).toBe(false);
  });
});

describe('plan requests', () => {
  const plan = {
    title: 'Add a README',
    summary_th: 'เขียน README',
    mode: 'single',
    main: { agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 1, prompt: 'Write it.' },
    workers: [],
    questions: [],
    assumptions: [],
  };

  it('revises with feedback or answers; the edits are stored, never in the body', () => {
    expect(RevisePlanRequest.parse({ feedback: ' shorter ' })).toEqual({ feedback: 'shorter' });
    expect(RevisePlanRequest.parse({ answers: { 'Which?': ['A'] } })).toEqual({ answers: { 'Which?': ['A'] } });
  });

  it.each([{}, { edited: plan }, { answers: {} }, { answers: { 'Which?': [] } }, { feedback: '  ' }, { feedback: 'x', edited: plan }])('refuses the revision %j', (body) => {
    expect(RevisePlanRequest.safeParse(body).success).toBe(false);
  });

  it('approves with an empty body: the edits are stored', () => {
    expect(ApprovePlanRequest.parse({})).toEqual({});
    expect(ApprovePlanRequest.safeParse({ edited: plan }).success).toBe(false);
  });

  it('saves the whole plan as edited, or null', () => {
    expect(SavePlanEditsRequest.parse({ edited: plan, autoAccept: ['main'] })).toEqual({ edited: plan, autoAccept: ['main'] });
    // Left out, no session starts with auto-accept on.
    expect(SavePlanEditsRequest.parse({ edited: null })).toEqual({ edited: null, autoAccept: [] });
    for (const body of [{}, { edited: { ...plan, extra: 1 } }, { edited: { ...plan, title: undefined } }, { edited: plan, feedback: 'x' }, { edited: plan, autoAccept: true }]) {
      expect(SavePlanEditsRequest.safeParse(body).success).toBe(false);
    }
  });
});

describe('harness.message', () => {
  it('has the plan version when the message is the approved prompt', () => {
    expect(HarnessMessageEvent.parse({ origin: 'plan', text: 'Do it.', planVersion: 2 })).toEqual({ origin: 'plan', text: 'Do it.', planVersion: 2 });
    expect(HarnessMessageEvent.safeParse({ origin: 'plan', text: 'Do it.' }).success).toBe(false);
    expect(HarnessMessageEvent.parse({ origin: 'user', text: 'hi' })).toEqual({ origin: 'user', text: 'hi' });
    expect(HarnessMessageEvent.safeParse({ origin: 'agent', text: 'hi' }).success).toBe(false);
    for (const type of ['brief', 'instruction', 'answer'] as const) expect(HarnessMessageEvent.safeParse({ origin: 'main', type, text: 'hi' }).success).toBe(true);
    const from = [{ type: 'report', key: 'w1', status: 'done' }, { type: 'question', key: 'w2' }];
    expect(HarnessMessageEvent.parse({ origin: 'worker', from, text: 'hi' })).toEqual({ origin: 'worker', from, text: 'hi' });
    for (const wrong of [{ origin: 'main' }, { origin: 'main', type: 'report' }, { origin: 'worker' }, { origin: 'worker', from: [] }]) expect(HarnessMessageEvent.safeParse({ ...wrong, text: 'hi' }).success).toBe(false);
    const restored = { from: ['before turn 4'], files: [{ path: 'a.ts', change: 'deleted' }], total: 1 };
    for (const origin of ['user', 'harness'] as const) expect(HarnessMessageEvent.parse({ origin, text: 'hi', restored })).toEqual({ origin, text: 'hi', restored });
    expect(HarnessMessageEvent.safeParse({ origin: 'user', text: 'hi', restored: { ...restored, files: [] } }).success).toBe(false);
  });
});

describe('approvals', () => {
  it('accepts the decisions of each kind', () => {
    for (const decision of [
      { kind: 'tool', decision: 'allow_once' },
      { kind: 'tool', decision: 'allow_always' },
      { kind: 'tool', decision: 'deny', message: 'use pnpm' },
      { kind: 'question', answers: { 'Which database?': ['SQLite'], 'Which checks?': ['lint', 'test'] } },
      { kind: 'budget', decision: 'add', amountUsd: 1 },
      { kind: 'budget', decision: 'stop' },
      { kind: 'plan_delta', decision: 'approve', model: 'claude-opus-5-5', effort: 'high', autoAccept: true },
      { kind: 'plan_delta', decision: 'approve', model: 'ollama:qwen3:8b', effort: null, autoAccept: false },
      { kind: 'plan_delta', decision: 'refuse' },
    ]) {
      expect(ApprovalDecision.parse(decision)).toEqual(decision);
    }
  });

  it.each([
    { kind: 'tool', decision: 'add', amountUsd: 1 },
    { kind: 'question', answers: { 'Which database?': [] } },
    { kind: 'budget', decision: 'add' },
    { kind: 'budget', decision: 'add', amountUsd: -1 },
    { kind: 'budget', decision: 'stop', amountUsd: 1 },
    // What starts is what the card shows, so the answer has to say it.
    { kind: 'plan_delta', decision: 'approve', autoAccept: false },
    { kind: 'plan_delta', decision: 'approve', model: 'claude-opus-5-5', autoAccept: false },
    { kind: 'plan_delta', decision: 'approve', model: '', effort: 'high', autoAccept: false },
    { kind: 'plan_delta', decision: 'refuse', model: 'claude-opus-5-5' },
  ])('rejects %j', (decision) => {
    expect(ApprovalDecision.safeParse(decision).success).toBe(false);
  });

  it('offers "add" on a budget card only while the daily cap is not exceeded', () => {
    const session = { scope: 'session', capUsd: 0.05, usedUsd: 0.07 } as const;
    const day = { scope: 'day', capUsd: 5, usedUsd: 5.01 } as const;
    expect(canAddBudget({ exceeded: [session] })).toBe(true);
    expect(canAddBudget({ exceeded: [day] })).toBe(false);
    expect(canAddBudget({ exceeded: [session, day] })).toBe(false);
  });

  it('ties the request of a card to its kind', () => {
    const base = { id: 'a1', taskId: 't1', sessionId: 's1', createdAt: 1 };
    const budget = { exceeded: [{ scope: 'task', capUsd: 2, usedUsd: 2.1 }] };
    expect(PendingApproval.safeParse({ ...base, kind: 'budget', request: budget }).success).toBe(true);
    expect(PendingApproval.safeParse({ ...base, kind: 'tool', request: budget }).success).toBe(false);
  });
});

describe('agents', () => {
  it('lets errors win over warnings', () => {
    const warning = { severity: 'warning', message: 'model is not in models.yaml', line: 5 } as const;
    const error = { severity: 'error', message: 'invalid YAML', line: null } as const;
    expect(agentState([])).toBe('valid');
    expect(agentState([warning])).toBe('warning');
    expect(agentState([warning, error])).toBe('error');
  });

  it('keeps agent names inside agents/', () => {
    expect(ValidateAgentRequest.safeParse({ name: 'coder', content: '' }).success).toBe(true);
    expect(ValidateAgentRequest.safeParse({ name: '../../data', content: '' }).success).toBe(false);
  });
});

describe('SessionEventsQuery', () => {
  it('reads `after` from the query string', () => {
    expect(SessionEventsQuery.parse({})).toEqual({ after: 0 });
    expect(SessionEventsQuery.parse({ after: '41' })).toEqual({ after: 41 });
    expect(SessionEventsQuery.safeParse({ after: '-1' }).success).toBe(false);
  });
});

describe('runner channel', () => {
  it('requires toolUseId, so a request sent twice matches one card', () => {
    const { params } = appApi.requests['permission.request'];
    const request = { id: 's1', toolName: 'Bash', input: { command: 'npm init -y' } };
    expect(params.safeParse(request).success).toBe(false);
    expect(params.safeParse({ ...request, toolUseId: 'toolu_1', title: 'Run npm init' }).success).toBe(true);
  });

  it('says why a session ended, also when there was no result', () => {
    const { params } = appApi.notifications['session.ended'];
    expect(params.safeParse({ id: 's1', subtype: 'success', reason: 'idle_timeout', error: null }).success).toBe(true);
    expect(params.safeParse({ id: 's1', subtype: null, reason: 'error', error: 'spawn failed' }).success).toBe(true);
    expect(params.safeParse({ id: 's1', subtype: 'success', reason: 'bored', error: null }).success).toBe(false);
  });

  it('returns CLAUDE.md with the scan', () => {
    const { result } = runnerApi.requests['workspace.scan'];
    const scan = { name: 'demo', files: ['a.ts'], truncated: false, treeHash: 'x' };
    expect(result.safeParse(scan).success).toBe(false);
    expect(result.safeParse({ ...scan, claudeMd: null, claudeMdTruncated: false }).success).toBe(true);
  });
});
