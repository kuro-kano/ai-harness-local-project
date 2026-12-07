import { describe, expect, it } from 'vitest';
import {
  ApprovalDecision,
  CreateTaskRequest,
  PendingApproval,
  SessionEventsQuery,
  ValidateAgentRequest,
  agentState,
  appApi,
  canAddBudget,
  runnerApi,
} from '../src/index.ts';

describe('CreateTaskRequest', () => {
  const body = { request: '  create hello.txt  ', workspaceId: 'w1', agent: 'coder' };

  it('trims the request and leaves the budget to Settings when it is omitted', () => {
    expect(CreateTaskRequest.parse(body)).toEqual({ ...body, request: 'create hello.txt' });
  });

  it.each([{ request: '   ' }, { agent: '../coder' }, { budgetUsd: 0 }, { model: 'claude-opus-5-5' }])('rejects %j', (patch) => {
    expect(CreateTaskRequest.safeParse({ ...body, ...patch }).success).toBe(false);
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
