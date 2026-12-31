import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ModelDto, ModelsResponse } from '@harness/shared';
import type { AgentEditorProps } from '@/components/agent-editor.tsx';
import { changedSpan, readAgentModel, writeAgentModel } from '@/lib/agent-text.ts';
import { effortChoice, modelOptions, modelProblem, versionOf } from '@/lib/models.ts';
import { taskDetail } from './events.ts';
import { planning, setUpPlanning, version } from './planning.ts';
import { modelDto, modelsResponse, renderApp, settingsResponse, signedInApi } from './utils.tsx';

/** The picker for a model and its effort (DESIGN.md "เลือก model ได้อิสระ", decisions 4, 23, 24, 28 and 31). */

vi.mock('@/components/agent-editor.tsx', () => ({
  default: ({ value, label, onChange }: AgentEditorProps) => <textarea aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />,
}));
setUpPlanning();

const OPUS = modelDto({ id: 'opus', model: 'claude-opus-9', label: 'Opus 9', price: { input: 4, output: 20 } });
const PINNED = modelDto({ id: 'claude-opus-8', model: 'claude-opus-8', label: 'Opus 8', source: 'user', efforts: ['low', 'high'] });
const FABLE = modelDto({ id: 'fable', model: 'claude-fable-9', label: 'Fable 9', unavailable: 'fable_off' });
const QWEN = modelDto({ id: 'ollama:qwen3:8b', label: 'qwen3:8b', provider: 'ollama', source: 'ollama', efforts: [], price: null });
const list = (...models: ModelDto[]): ModelsResponse => ({ models, labels: { opus: 'Opus 9', 'claude-opus-9': 'Opus 9' }, readAt: 1, error: null });
const ALL = list(OPUS, FABLE, PINNED, QWEN);

describe('the options', () => {
  const rows = (...args: Parameters<typeof modelOptions>) => modelOptions(...args).map((o) => [o.value, o.text, o.disabled]);

  it('one per version, with version, price and why it cannot be used', () => {
    expect(rows(ALL, { value: 'claude-opus-9' })).toEqual([
      ['claude-opus-9', 'Opus 9 · $4 / $20', false],
      ['claude-fable-9', 'Fable 9 · $2 / $10 · ปิดอยู่ เพราะอาจใช้ paid credit', true],
      ['claude-opus-8', 'Opus 8 · $2 / $10', false],
      ['ollama:qwen3:8b', 'qwen3:8b · ฟรี', false],
    ]);
    expect(rows(ALL, { value: 'claude-opus-9', planner: true }).map(([value]) => value)).not.toContain('ollama:qwen3:8b');
  });

  it('a stored name keeps its own, so that showing it and coming back to it is no edit', () => {
    expect(rows(ALL, { value: 'opus' })[0]).toEqual(['opus', 'Opus 9 · $4 / $20', false]);
    // Another one is chosen now, and the way back is the name that was stored.
    expect(rows(ALL, { value: 'claude-opus-8', original: 'opus' })[0]).toEqual(['opus', 'Opus 9 · $4 / $20', false]);
    expect(rows(ALL, { value: 'claude-opus-8', original: 'fable' })[1]).toEqual(['fable', 'Fable 9 · $2 / $10 · ปิดอยู่ เพราะอาจใช้ paid credit', false]);
  });

  it('what no row stands for stays the chosen one, and nothing else is chosen in its place', () => {
    expect(rows(ALL, { value: 'claude-opus-7' }).at(-1)).toEqual(['claude-opus-7', 'claude-opus-7', false]);
    expect(rows(undefined, { value: 'opus' })).toEqual([['opus', 'opus', false]]);
    expect(rows(ALL, { value: '' }).at(-1)).toEqual(['', 'เลือก model', true]);
    expect(rows(list(), { value: 'opus', kinds: true })).toEqual([['opus', 'Opus 9 · ตามรุ่นใหม่สุด', false]]);
    expect(rows(ALL, { value: 'claude-opus-7', kinds: true }).at(-1)).toEqual(['claude-opus-7', 'claude-opus-7 · ตรึงรุ่นนี้', false]);
  });

  it('with kinds a family and its version are two choices, and an ID or an Ollama model is one', () => {
    expect(rows(ALL, { value: 'opus', kinds: true }).map(([value, text]) => `${value}: ${text}`)).toEqual([
      'opus: Opus 9 · ตามรุ่นใหม่สุด · $4 / $20',
      'fable: Fable 9 · ตามรุ่นใหม่สุด · $2 / $10 · ปิดอยู่ เพราะอาจใช้ paid credit',
      'claude-opus-9: Opus 9 · ตรึงรุ่นนี้ · $4 / $20',
      'claude-fable-9: Fable 9 · ตรึงรุ่นนี้ · $2 / $10 · ปิดอยู่ เพราะอาจใช้ paid credit',
      'claude-opus-8: Opus 8 · ตรึงรุ่นนี้ · $2 / $10',
      'ollama:qwen3:8b: qwen3:8b · ฟรี',
    ]);
  });
});

it('says why a stored model cannot start, and nothing while nobody can know', () => {
  expect(['opus', 'claude-opus-8', 'fable', 'claude-opus-7', 'ollama:gone', ''].map((id) => modelProblem(ALL, id))).toEqual([null, null, 'ปิดอยู่ เพราะอาจใช้ paid credit', 'ไม่มีในรายการ model', 'ไม่มีในรายการ model', null]);
  expect(modelProblem(undefined, 'claude-opus-7')).toBeNull();
  // Claude Code has never answered.
  expect([modelProblem({ ...list(), readAt: null }, 'opus'), modelProblem({ ...list(), readAt: null }, 'ollama:gone')]).toEqual([null, 'ไม่มีในรายการ model']);
  // An AGENT.md may name any Claude ID, but no family that Claude Code does not offer.
  expect(['claude-opus-7', 'saga', 'fable'].map((id) => modelProblem(ALL, id, { unlisted: true }))).toEqual([null, 'ไม่มีในรายการ model', 'ปิดอยู่ เพราะอาจใช้ paid credit']);
});

it('the version that starts is the one that is shown', () => {
  expect(['opus', 'claude-opus-9', 'claude-opus-8', 'claude-opus-7'].map((id) => versionOf(ALL, id))).toEqual(['claude-opus-9', 'claude-opus-9', 'claude-opus-8', 'claude-opus-7']);
  expect(versionOf(undefined, 'opus')).toBe('opus');
});

it('an effort becomes the nearest lower level that the model has', () => {
  const planner = ['xhigh', 'high'] as const;
  expect(effortChoice(ALL, 'opus', 'max')).toEqual({ shown: 'max', options: ['low', 'medium', 'high', 'xhigh', 'max'] });
  expect(effortChoice(ALL, 'claude-opus-8', 'medium')).toEqual({ shown: 'low', options: ['low', 'high'] });
  expect(effortChoice(ALL, 'claude-opus-8', 'xhigh', planner)).toEqual({ shown: 'high', options: ['high'] });
  expect(effortChoice(list({ ...PINNED, efforts: ['low'] }), 'claude-opus-8', 'xhigh', planner)).toEqual({ shown: 'low', options: ['low'] });
  expect(effortChoice(ALL, 'ollama:qwen3:8b', 'high')).toEqual({ shown: null, options: [] });
  // Nobody knows yet what it supports.
  expect(effortChoice(ALL, 'claude-opus-7', 'max')).toMatchObject({ shown: 'max' });
  expect(effortChoice(ALL, 'opus', null)).toMatchObject({ shown: null, options: { length: 5 } });
});

describe('the model: and effort: lines of an AGENT.md', () => {
  const md = (...lines: string[]) => ['---', 'name: x', ...lines, 'tools: [Read]', '---', 'model: this is text', ''].join('\n');

  it.each([
    ['plain', 'model: opus', 'model: claude-opus-8'],
    ['a comment keeps its column', 'model: opus            # why', 'model: claude-opus-8   # why'],
    ['a comment moves only when there is no room', 'model: opus # why', 'model: claude-opus-8 # why'],
    ['double quotes', 'model:  "opus"', 'model:  "claude-opus-8"'],
    ['single quotes and spaces at the end', "model : 'opus'  ", "model : 'claude-opus-8'  "],
    ['no value', 'model:', 'model: claude-opus-8'],
    ['no value but a comment', 'model:      # why', 'model: claude-opus-8 # why'],
    ['a tab', 'model:\topus', 'model:\tclaude-opus-8'],
  ])('%s', (_, before, after) => {
    const text = md('# first', before, 'effort: low # keep', 'role: both');
    expect(writeAgentModel(text, { model: 'claude-opus-8' })).toBe(md('# first', after, 'effort: low # keep', 'role: both'));
    // And the other way round: the value is where the picker reads it.
    expect(readAgentModel(writeAgentModel(text, { model: 'claude-opus-8' }))).toEqual({ model: 'claude-opus-8', effort: 'low' });
  });

  it('keeps CRLF and a BOM, also in a line that is added', () => {
    const text = '\uFEFF' + md('model: ollama:qwen3:8b').replaceAll('\n', '\r\n');
    const after = writeAgentModel(text, { model: 'opus' });
    expect(after).toBe('\uFEFF' + md('model: opus', 'effort: medium').replaceAll('\n', '\r\n'));
    expect(writeAgentModel(after, { effort: 'max' })).toBe('\uFEFF' + md('model: opus', 'effort: max').replaceAll('\n', '\r\n'));
    expect(writeAgentModel(after, { model: 'ollama:qwen3:8b' })).toBe(text);
  });

  it('a Claude model never changes an effort that is there; Ollama takes it away; an effort is added where there is none', () => {
    expect(writeAgentModel(md('effort: max # deep', 'model: opus'), { model: 'haiku' })).toBe(md('effort: max # deep', 'model: haiku'));
    expect(writeAgentModel(md('effort: max # deep', 'model: opus'), { model: 'ollama:a' })).toBe(md('model: ollama:a'));
    expect(writeAgentModel(md('model: opus', 'effort:'), { model: 'haiku' })).toBe(md('model: haiku', 'effort: medium'));
    expect(writeAgentModel(md('model: opus'), { effort: 'high' })).toBe(md('model: opus', 'effort: high'));
    expect(readAgentModel(md('model: opus', 'effort: much'))).toEqual({ model: 'opus', effort: 'much' });
  });

  it.each([
    ['no front matter', 'model: opus\n', 'ไม่มี front matter'],
    ['no end of it', '---\nmodel: opus\n', 'ไม่มี front matter'],
    ['no line', md('mcp:', '  model: opus'), 'ไม่มีบรรทัด model:'],
    ['two lines', md('model: opus', 'model: haiku'), 'มีบรรทัด model: มากกว่าหนึ่งบรรทัด'],
    ['a list', md('model: [opus]'), 'ค่าของ model:'],
    ['a value on the next line', md('model:', '  opus'), 'ค่าของ model:'],
    ['a quote that does not end', md('model: "opus'), 'ค่าของ model:'],
    ['a complex effort', md('model: opus', 'effort: |', '  low'), 'ค่าของ effort:'],
  ])('with %s nothing is written, and the reason is there', (_, text, reason) => {
    expect(readAgentModel(text)).toEqual({ problem: expect.stringContaining(reason) });
    expect(writeAgentModel(text, { model: 'haiku' })).toBe(text);
    expect(writeAgentModel(text, { effort: 'low' })).toBe(text);
  });

  it('gives the editor just what differs', () => {
    const span = (before: string, after: string) => {
      const { from, to, text } = changedSpan(before, after);
      expect(before.slice(0, from) + text + before.slice(to)).toBe(after);
      return [from, to, text];
    };
    expect(span('model: opus\n', 'model: haiku\n')).toEqual([7, 11, 'haiku']);
    expect(span('a\nb\n', 'a\nx\nb\n')).toEqual([2, 2, 'x\n']);
    expect(span('aaa', 'aa')).toEqual([2, 3, '']);
    expect(span('', 'x')).toEqual([0, 0, 'x']);
    expect(span('same', 'same')).toEqual([4, 4, '']);
  });
});

describe('a model that nobody has heard of', () => {
  // As app builds it from an answer of Claude Code: a family without a name in the code, a new version, no price.
  const SAGA = modelDto({ id: 'saga', model: 'claude-saga-1', label: 'claude-saga-1', efforts: ['low', 'high'], price: null });
  const models = { ...modelsResponse(), models: [...modelsResponse().models, SAGA] };
  const writer = { name: 'assistant', state: 'valid', issues: [], frontmatter: { name: 'assistant', description: 'Helps.', role: 'both', model: 'sonnet', effort: 'low', system_prompt: 'custom', tools: [], allow: [], deny: [], permission_mode: 'default', mcp: [], budget_usd: 1 } };
  const worker = { key: 'w1', agent: 'writer', model: 'claude-sonnet-5-5', effort: 'low' as const, budget_usd: 0.1, brief: 'Write.', depends_on: [], run: 'auto' as const };
  const delta = (id: string, planned: boolean) => ({
    id, taskId: 't1', sessionId: 's1', createdAt: 0, kind: 'plan_delta' as const,
    request: { toolUseId: null, key: planned ? 'w2' : 'w3', agent: 'writer', model: 'sonnet', effort: 'low' as const, budgetUsd: 0.4, brief: 'Write.', planned, autoAccept: false, waitsFor: [], warnings: [] },
  });
  const open = (path: string, extra: Parameters<typeof signedInApi>[0] = {}) => {
    const calls = signedInApi({
      'GET /models': models,
      'GET /agents': { agents: [writer] },
      'GET /agents/assistant': { ...writer, content: '---\nname: assistant\nmodel: sonnet\neffort: low\n---\nHelp.\n' },
      'POST /agents/validate': { state: 'valid', issues: [], readable: true },
      'GET /workspaces': { workspaces: [{ id: 'w1', name: 'demo', summary: null, updatedAt: 0 }] },
      'GET /sessions/s1/events': { events: [], hasMore: false },
      ...extra,
    });
    renderApp(path);
    return () => calls.filter((c) => c.method !== 'GET' && c.path !== '/agents/validate');
  };

  it.each([
    ['New task, for the Planner', '/new', {}, ['Planner model'], 1],
    ['New task without the Planner', '/new', { 'GET /settings': settingsResponse({ 'planner.skip_by_default': true }) }, ['Model'], 1],
    ['every row of the Plan card', '/tasks/t1', { 'GET /tasks/t1': planning({ state: 'waiting', startedAt: null }, [version({ plan: { ...version().plan, mode: 'orchestrated', workers: [worker] } })]) }, ['Model ของ main', 'Model ของ w1'], 1],
    ['both kinds of the Plan delta card', '/tasks/t1', { 'GET /tasks/t1': taskDetail({ status: 'idle' }, { pendingApprovals: [delta('a1', false), delta('a2', true)] }) }, ['Model', 'Model'], 1],
    ['the Agents page, as a family and as a version', '/agents/assistant', {}, ['Model'], 2],
    ["the Planner's default in Settings, as a family and as a version", '/settings', {}, ['Model'], 2],
  ] as const)('is in %s, and opening the page saves nothing', async (_, path, extra, names, times) => {
    const writes = open(path, extra);
    const pickers = await waitFor(() => {
      const found = [...new Set(names)].flatMap((name) => screen.getAllByRole('combobox', { name }));
      expect(found).toHaveLength(names.length);
      return found;
    });
    for (const picker of pickers) await waitFor(() => expect(within(picker).getAllByRole('option', { name: /^claude-saga-1 · .*ไม่รู้ราคา$/ })).toHaveLength(times));
    expect(writes()).toEqual([]);
  });
});
