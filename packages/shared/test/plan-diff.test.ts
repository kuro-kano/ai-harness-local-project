import { describe, expect, it } from 'vitest';
import { diffLines, diffPlans } from '../src/index.ts';
import type { Plan, PlanWorker } from '../src/index.ts';

const worker = (key: string, patch: Partial<PlanWorker> = {}): PlanWorker => ({
  key,
  agent: 'researcher',
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  budget_usd: 0.5,
  brief: `Brief of ${key}.`,
  depends_on: [],
  run: 'auto',
  ...patch,
});

const plan = (patch: Partial<Plan> = {}): Plan => ({
  title: 'Compare auth libraries',
  summary_th: 'เทียบไลบรารี',
  mode: 'orchestrated',
  main: { agent: 'orchestrator', model: 'claude-opus-5-5', effort: 'high', budget_usd: 1, prompt: 'Line one.\nLine two.' },
  workers: [worker('w1'), worker('w2', { depends_on: ['w1'] })],
  questions: [],
  assumptions: ['Redis stays'],
  ...patch,
});

describe('diffPlans', () => {
  it('finds nothing between equal plans, also when workers come in another order', () => {
    expect(diffPlans(plan(), plan())).toEqual([]);
    const p = plan();
    expect(diffPlans(p, { ...p, workers: [...p.workers].reverse() })).toEqual([]);
  });

  it('names each changed field with its path, in the order of the plan', () => {
    const before = plan();
    const after = plan({
      title: 'Compare JWT libraries',
      main: { ...before.main, model: 'claude-sonnet-5-5', budget_usd: 0.8 },
      workers: [worker('w1', { brief: 'Compare three.', run: 'manual' }), worker('w2', { depends_on: [] })],
      assumptions: ['Redis stays', 'No SSO'],
    });
    expect(diffPlans(before, after)).toEqual([
      { path: 'title', kind: 'changed', before: 'Compare auth libraries', after: 'Compare JWT libraries' },
      { path: 'main.model', kind: 'changed', before: 'claude-opus-5-5', after: 'claude-sonnet-5-5' },
      { path: 'main.budget_usd', kind: 'changed', before: 1, after: 0.8 },
      { path: 'workers.w1.brief', kind: 'changed', before: 'Brief of w1.', after: 'Compare three.' },
      { path: 'workers.w1.run', kind: 'changed', before: 'auto', after: 'manual' },
      { path: 'workers.w2.depends_on', kind: 'changed', before: ['w1'], after: [] },
      { path: 'assumptions', kind: 'changed', before: ['Redis stays'], after: ['Redis stays', 'No SSO'] },
    ]);
  });

  it('shows an added or removed worker as one change', () => {
    const before = plan();
    const after = plan({ workers: [worker('w1'), worker('w3')] });
    expect(diffPlans(before, after)).toEqual([
      { path: 'workers.w3', kind: 'added', before: null, after: worker('w3') },
      { path: 'workers.w2', kind: 'removed', before: worker('w2', { depends_on: ['w1'] }), after: null },
    ]);
  });

  it('compares questions whole', () => {
    const q = { header: 'Store', question: 'Where?', multi_select: false, options: [{ label: 'A', description: '' }], assumed: 'A' };
    expect(diffPlans(plan({ questions: [q] }), plan({ questions: [{ ...q, assumed: 'B' }] })).map((c) => c.path)).toEqual(['questions']);
  });
});

describe('diffLines', () => {
  it('marks what both texts share as context', () => {
    expect(diffLines('a\nb\nc', 'a\nB\nc')).toEqual([
      { type: 'context', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'context', text: 'c' },
    ]);
  });

  it('keeps unchanged lines between two edits as context', () => {
    expect(diffLines('one\nx\ntwo\nthree\ny\nfour', 'one\nX\ntwo\nthree\nY\nfour').map((l) => `${l.type}:${l.text}`)).toEqual([
      'context:one',
      'del:x',
      'add:X',
      'context:two',
      'context:three',
      'del:y',
      'add:Y',
      'context:four',
    ]);
  });

  it('handles empty texts, a final newline and CRLF', () => {
    expect(diffLines('', '')).toEqual([]);
    expect(diffLines('', 'a\n')).toEqual([{ type: 'add', text: 'a' }]);
    expect(diffLines('a\r\nb\r\n', 'a\nb')).toEqual([
      { type: 'context', text: 'a' },
      { type: 'context', text: 'b' },
    ]);
  });

  it('turns any texts into one another', () => {
    const texts = ['', 'a', 'a\nb', 'b\na', 'a\nb\nc\nd', 'x\na\ny\nc\nz', 'a\na\nb\na'];
    for (const before of texts) {
      for (const after of texts) {
        const lines = diffLines(before, after);
        const side = (type: 'add' | 'del') => lines.filter((l) => l.type !== type).map((l) => l.text).join('\n');
        expect(side('add'), `${before} -> ${after}`).toBe(before);
        expect(side('del'), `${before} -> ${after}`).toBe(after);
      }
    }
  });

  it('shows a very long changed middle as removed, then added', () => {
    const before = Array.from({ length: 1500 }, (_, i) => `old ${i}`).join('\n');
    // Every other line is the same, but 1500 × 1500 lines is too large a table.
    const after = Array.from({ length: 1500 }, (_, i) => (i % 2 && i < 1499 ? `old ${i}` : `new ${i}`)).join('\n');
    const lines = diffLines(`head\n${before}\ntail`, `head\n${after}\ntail`);
    expect(lines.map((l) => l.type)).toEqual(['context', ...Array<string>(1500).fill('del'), ...Array<string>(1500).fill('add'), 'context']);
  });
});
