import { describe, expect, it } from 'vitest';
import { PlannerError, plannerStateOf } from '../src/index.ts';

describe('plannerStateOf', () => {
  it('is skipped without a Planner, whatever the task does', () => {
    expect(plannerStateOf('running', null, false)).toBe('skipped');
    expect(plannerStateOf('done', null, false)).toBe('skipped');
  });

  it('follows the latest draft while planning', () => {
    expect(plannerStateOf('planning', 'drafting', false)).toBe('drafting');
    expect(plannerStateOf('planning', 'ready', true)).toBe('waiting');
    expect(plannerStateOf('planning', 'stopped', false)).toBe('stopped');
    expect(plannerStateOf('planning', 'failed', false)).toBe('failed');
  });

  it('drafts a revision while the earlier plan is still proposed', () => {
    expect(plannerStateOf('planning', 'drafting', true)).toBe('drafting');
  });

  it('keeps a proposed plan waiting after a revision stopped or failed', () => {
    expect(plannerStateOf('planning', 'stopped', true)).toBe('waiting');
    expect(plannerStateOf('planning', 'failed', true)).toBe('waiting');
  });

  it('offers Retry for ready without a proposed plan, which should not happen', () => {
    expect(plannerStateOf('planning', 'ready', false)).toBe('stopped');
  });

  it('is approved once the task runs, and cancelled with the task', () => {
    for (const status of ['running', 'waiting', 'idle', 'done'] as const) expect(plannerStateOf(status, 'ready', false)).toBe('approved');
    expect(plannerStateOf('cancelled', 'drafting', true)).toBe('cancelled');
  });
});

describe('PlannerError', () => {
  it('has a reset time only as data, and known codes', () => {
    expect(PlannerError.parse({ code: 'limited', message: 'plan limit', resetsAt: 1_700_000_000_000 })).toMatchObject({ resetsAt: 1_700_000_000_000 });
    expect(PlannerError.parse({ code: 'no_plan', message: 'no answer', resetsAt: null })).toMatchObject({ code: 'no_plan' });
    expect(PlannerError.safeParse({ code: 'max_turns', message: '', resetsAt: null }).success).toBe(false);
  });

  it('says why no_plan and which cap budget reached; errors stored before the reason read as null', () => {
    expect(PlannerError.parse({ code: 'no_plan', message: 'x', resetsAt: null, reason: 'invalid_twice' })).toMatchObject({ reason: 'invalid_twice' });
    expect(PlannerError.parse({ code: 'no_plan', message: 'x', resetsAt: null })).toEqual({ code: 'no_plan', message: 'x', resetsAt: null, reason: null });
    expect(PlannerError.safeParse({ code: 'no_plan', message: 'x', resetsAt: null, reason: 'tired' }).success).toBe(false);
    expect(PlannerError.parse({ code: 'budget', message: 'x', resetsAt: null, reason: 'daily_cap' })).toMatchObject({ reason: 'daily_cap' });
  });
});
