import type { SessionDto, SessionEventDto, TaskDetail } from '@harness/shared';

/** Stored events and tasks for the transcript and card tests. */
export const event = (seq: number, type: string, payload: unknown): SessionEventDto => ({ seq, type, payload, createdAt: 1_765_000_000_000 + seq });
export const textBlock = (text: string) => ({ type: 'text', text });
export const thinkingBlock = (thinking: string) => ({ type: 'thinking', thinking, signature: 'c2ln' });
export const toolBlock = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input });
export const assistant = (id: string, block: object, model = 'claude-sonnet-5-5') => ({ type: 'assistant', parent_tool_use_id: null, message: { id, model, content: [block] } });
export const toolResult = (toolUseId: string, content: unknown, isError = false) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }] },
});

/** Calls that answered, as two events each, from `seq` on. `output` is the result as data. The contract test has the shapes. */
export const calls = (seq: number, ...all: [name: string, input: object, output?: unknown][]): SessionEventDto[] =>
  all.flatMap(([name, input, output], i) => {
    const id = `call-${seq + i * 2}`;
    return [
      event(seq + i * 2, 'assistant', assistant(`m-${id}`, toolBlock(id, name, input))),
      event(seq + i * 2 + 1, 'user', { ...toolResult(id, 'ok'), tool_use_result: output }),
    ];
  });
export const created = (id: string, subject: string, activeForm?: string): [string, object, unknown] => ['TaskCreate', { subject, description: 'd', activeForm }, { task: { id, subject, description: 'd' } }];
export const updated = (taskId: string, change: object): [string, object, unknown] => ['TaskUpdate', { taskId, ...change }, { success: true, taskId, updatedFields: Object.keys(change) }];

export const session = (overrides: Partial<SessionDto> = {}): SessionDto => ({
  id: 's1',
  parentId: null,
  role: 'main',
  key: 'main',
  agent: 'coder',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  effort: 'high',
  status: 'running',
  autoAccept: false,
  permissionMode: 'acceptEdits',
  budgetUsd: 1,
  costUsd: 0.25,
  createdAt: 0,
  lastError: null,
  limit: null,
  ...overrides,
});

export const taskDetail = (sessionOverrides: Partial<SessionDto> = {}, overrides: Partial<TaskDetail> = {}): TaskDetail => ({
  task: {
    id: 't1',
    title: 'แก้ README',
    request: 'แก้ README ให้ชัดขึ้น',
    status: 'running',
    budgetCapUsd: 2,
    createdAt: 0,
    workspace: { id: 'w1', name: 'demo' },
  },
  sessions: [session(sessionOverrides)],
  nodes: [],
  pendingApprovals: [],
  planner: { state: 'skipped', model: null, effort: 'xhigh', startedAt: null, lastDraft: null, costUsd: 0 },
  plans: [
    {
      id: 'p1',
      version: 1,
      status: 'approved',
      createdAt: 0,
      plan: {
        title: 'แก้ README',
        summary_th: '',
        mode: 'single',
        main: { agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 2, prompt: 'แก้ README ให้ชัดขึ้น' },
        workers: [],
        questions: [],
        assumptions: [],
      },
      edited: null,
      autoAccept: [],
      warnings: [],
      message: null,
      costUsd: null,
      durationMs: null,
      cacheHitRate: null,
    },
  ],
  planValidation: { agents: [{ name: 'writer', role: 'both' }], modelIds: ['claude-sonnet-5-5'], maxWorkers: 5, taskBudgetCapUsd: 2 },
  costUsd: 0.25,
  ...overrides,
});
