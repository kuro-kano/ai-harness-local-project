import { describe, expect, it } from 'vitest';
import { PLAN_TITLE_MAX, REQUEST_TITLE_MAX, clipPlanTitle, clipText, titleFromRequest, validatePlan } from '../src/index.ts';
import type { Plan } from '../src/index.ts';

describe('titleFromRequest', () => {
  it('is the first line, cut at 80 characters', () => {
    expect(REQUEST_TITLE_MAX).toBe(80);
    expect(titleFromRequest(`${'a'.repeat(90)}\nsecond line`)).toBe('a'.repeat(80));
    expect(titleFromRequest('Fix the login bug\r\nIt fails on Safari.')).toBe('Fix the login bug');
    expect(titleFromRequest('  short  ')).toBe('short');
  });

  it('skips blank lines before the first words', () => {
    expect(titleFromRequest('\n\n  \n  Write a README\nwith install steps')).toBe('Write a README');
  });

  it('counts characters, not UTF-16 units, and keeps Thai marks with their letters', () => {
    expect(titleFromRequest('ก'.repeat(90))).toBe('ก'.repeat(80));
    expect(titleFromRequest('😀'.repeat(85))).toBe('😀'.repeat(80));
    // ที่ is three code points: cut at 80, the 27th would be split after its vowel.
    const thai = 'ที่'.repeat(30);
    expect(titleFromRequest(thai)).toBe('ที่'.repeat(26));
    expect([...titleFromRequest(thai)].length).toBeLessThanOrEqual(80);
  });

  it('drops the space a cut ends on', () => {
    expect(titleFromRequest(`${'a'.repeat(79)} b`)).toBe('a'.repeat(79));
  });
});

describe('clipText', () => {
  it('leaves a text that fits as it is', () => {
    expect(clipText('ok ', 3)).toBe('ok ');
    expect(clipText('', 5)).toBe('');
  });
});

describe('clipPlanTitle', () => {
  const plan: Plan = {
    title: 'x'.repeat(70),
    summary_th: '',
    mode: 'single',
    main: { agent: 'coder', model: 'claude-sonnet-5-5', effort: 'high', budget_usd: 1, prompt: 'Do it.' },
    workers: [],
    questions: [],
    assumptions: [],
  };
  const ctx = { agents: [{ name: 'coder', role: 'both' as const, model: 'claude-sonnet-5-5' }], modelIds: ['claude-sonnet-5-5'], modelProblems: [], maxWorkers: 0, taskBudgetCapUsd: 5 };

  it('cuts a title over 60 characters, so it is not a validation error', () => {
    expect(validatePlan(plan, ctx)).toEqual(['title is longer than 60 characters']);
    const clipped = clipPlanTitle(plan);
    expect(clipped.title).toBe('x'.repeat(PLAN_TITLE_MAX));
    expect(validatePlan(clipped, ctx)).toEqual([]);
    expect(plan.title).toHaveLength(70);
  });

  it('returns the same plan when the title fits', () => {
    const fits = { ...plan, title: 'Short' };
    expect(clipPlanTitle(fits)).toBe(fits);
  });
});
