import { describe, expect, it } from 'vitest';
import { HARNESS_TOOLS, HarnessCallParams, HarnessToolName, PLAN_MODE_CARDS, WorkerKey, harnessToolId } from '../src/index.ts';

const inputs = (role: keyof typeof HARNESS_TOOLS) => Object.fromEntries(Object.entries(HARNESS_TOOLS[role]).map(([name, { input }]) => [name, Object.keys(input.shape)]));

describe('harness tools', () => {
  it('main and workers have the tools of DESIGN.md with these inputs; nobody can ask for auto-accept', () => {
    expect(inputs('main')).toEqual({ spawn_worker: ['key', 'brief', 'agent'], message_worker: ['key', 'text'], list_workers: [] });
    expect(inputs('worker')).toEqual({ report_progress: ['text'], submit_report: ['status', 'summary', 'artifacts', 'open_issues'], ask_parent: ['question'] });
    // Each tool belongs to one role.
    expect([...Object.keys(HARNESS_TOOLS.main), ...Object.keys(HARNESS_TOOLS.worker)].sort()).toEqual([...HarnessToolName.options].sort());
  });

  it('only the tools that set other sessions to work keep a card in plan mode', () => {
    expect(PLAN_MODE_CARDS.map(harnessToolId)).toEqual(['mcp__harness__spawn_worker', 'mcp__harness__message_worker']);
  });

  it('a worker key has nothing that could end the tag it stands in', () => {
    for (const key of ['w1', 'api-tests', 'A_2']) expect(WorkerKey.safeParse(key).success, key).toBe(true);
    for (const key of ['', 'a b', 'w1"', 'w<1>', 'w1\n', 'ก']) expect(WorkerKey.safeParse(key).success, key).toBe(false);
  });

  it('a call names itself and a tool of the harness', () => {
    const call = { id: 's1', toolUseId: 'toolu_1', tool: 'list_workers', args: {} };
    expect(HarnessCallParams.parse(call)).toEqual(call);
    expect(HarnessCallParams.safeParse({ ...call, toolUseId: '' }).success).toBe(false);
    expect(HarnessCallParams.safeParse({ ...call, tool: 'Bash' }).success).toBe(false);
  });
});
