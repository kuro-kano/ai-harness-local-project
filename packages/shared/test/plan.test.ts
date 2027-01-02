import { describe, expect, it } from 'vitest';
import { Plan, PlanValidationContext, Report, assumedOption, canRunAs, countWords, findDependencyCycle, planJsonSchema, validatePlan } from '../src/index.ts';
import type { PlanQuestion } from '../src/index.ts';

const basePlan = (): Plan => ({
  title: 'Refactor auth module to JWT',
  summary_th: 'researcher เทียบไลบรารีก่อน จากนั้น coder แก้โค้ด',
  mode: 'orchestrated',
  main: { agent: 'orchestrator', model: 'claude-opus-5-5', effort: 'high', budget_usd: 0.6, prompt: 'Do it.' },
  workers: [
    {
      key: 'w1',
      agent: 'researcher',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      budget_usd: 0.4,
      brief: 'Compare libraries.',
      depends_on: [],
      run: 'auto',
    },
    {
      key: 'w2',
      agent: 'coder',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      budget_usd: 0.6,
      brief: 'Implement.',
      depends_on: ['w1'],
      run: 'auto',
    },
  ],
  questions: [],
  assumptions: ['Redis stays'],
});

const ctx: PlanValidationContext = PlanValidationContext.parse({
  agents: [
    { name: 'orchestrator', role: 'main', model: 'opus' },
    { name: 'researcher', role: 'worker', model: 'sonnet' },
    { name: 'coder', role: 'both', model: 'sonnet' },
  ],
  modelIds: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  modelProblems: [{ id: 'claude-fable-5-2', reason: 'is off, because it can use paid credits' }],
  maxWorkers: 5,
  taskBudgetCapUsd: 2,
});

describe('Plan schema', () => {
  it('accepts a complete plan', () => {
    expect(Plan.parse(basePlan())).toEqual(basePlan());
  });

  it('rejects extra properties on any object (additionalProperties: false)', () => {
    expect(Plan.safeParse({ ...basePlan(), extra: 1 }).success).toBe(false);
    const p = basePlan();
    expect(Plan.safeParse({ ...p, main: { ...p.main, notes: 'x' } }).success).toBe(false);
  });

  it('rejects missing required fields', () => {
    const { assumptions: _omit, ...rest } = basePlan();
    expect(Plan.safeParse(rest).success).toBe(false);
  });

  it('rejects a worker key with anything but letters, digits, "-" and "_"', () => {
    const keyed = (key: string) => ({ ...basePlan(), workers: [{ ...basePlan().workers[0]!, key }] });
    for (const key of ['w1', 'api-tests', 'A_2']) expect(Plan.safeParse(keyed(key)).success, key).toBe(true);
    for (const key of ['', 'a b', 'w.1', 'w1">', 'ก']) expect(Plan.safeParse(keyed(key)).success, key).toBe(false);
  });

  it('rejects an unknown effort', () => {
    const p = basePlan();
    expect(Plan.safeParse({ ...p, main: { ...p.main, effort: 'extreme' } }).success).toBe(false);
  });

  it('requires assumed on every question', () => {
    const { assumed: _omit, ...withoutAssumed } = question();
    expect(Plan.safeParse({ ...basePlan(), questions: [question()] }).success).toBe(true);
    expect(Plan.safeParse({ ...basePlan(), questions: [withoutAssumed] }).success).toBe(false);
  });
});

const question = (assumed = 'Redis'): PlanQuestion => ({
  header: 'Store',
  question: 'Where do sessions live?',
  multi_select: false,
  options: [
    { label: 'Redis', description: 'Keep the cache.' },
    { label: 'SQLite', description: 'One file.' },
  ],
  assumed,
});

describe('assumedOption', () => {
  it('is the option whose label matches exactly', () => {
    expect(assumedOption(question())).toEqual({ label: 'Redis', description: 'Keep the cache.' });
  });

  it.each(['redis', 'Redis ', '', 'Postgres'])('is null for %j, which matches no label exactly', (assumed) => {
    expect(assumedOption(question(assumed))).toBeNull();
  });

  it('is not a validation error', () => {
    expect(validatePlan({ ...basePlan(), questions: [question('Postgres')] }, ctx)).toEqual([]);
  });
});

type Node = Record<string, unknown>;

/** Every schema node below `node`, with its path. */
function nodes(node: Node, at = '#'): [string, Node][] {
  const children: [string, unknown][] = [
    ...Object.entries((node.properties as Node | undefined) ?? {}).map(([key, child]): [string, unknown] => [`${at}/${key}`, child]),
    ...(node.items ? [[`${at}/items`, node.items] as [string, unknown]] : []),
    ...['anyOf', 'oneOf', 'allOf'].flatMap((key) => ((node[key] as unknown[] | undefined) ?? []).map((child, i): [string, unknown] => [`${at}/${key}/${i}`, child])),
    ...['definitions', '$defs'].flatMap((key) => Object.entries((node[key] as Node | undefined) ?? {}).map(([name, child]): [string, unknown] => [`${at}/${key}/${name}`, child])),
  ];
  return [[at, node], ...children.flatMap(([path, child]) => nodes(child as Node, path))];
}

describe('the Planner\'s JSON schema', () => {
  it.each([
    ['5 workers', planJsonSchema(5)],
    ['1 worker', planJsonSchema(1)],
  ])('%s: every object is closed and requires every field, as structured outputs need', (_name, schema) => {
    const objects = nodes(schema).filter(([, node]) => node.type === 'object');
    expect(objects.map(([at]) => at)).toEqual(expect.arrayContaining(['#', '#/main', '#/workers/items', '#/questions/items', '#/questions/items/options/items']));
    for (const [at, node] of objects) {
      expect(node.additionalProperties, at).toBe(false);
      expect([...((node.required as string[] | undefined) ?? [])].sort(), at).toEqual(Object.keys(node.properties as Node).sort());
    }
  });

  it('has no $schema, which Claude Code refuses for drafts it does not know', () => {
    expect(planJsonSchema(5)).not.toHaveProperty('$schema');
  });

  it('has the limit on workers and the form of their keys, which Claude Code checks itself', () => {
    for (const max of [1, 5, 20]) expect((planJsonSchema(max).properties as Node).workers).toMatchObject({ type: 'array', maxItems: max });
    expect(nodes(planJsonSchema(5)).find(([at]) => at === '#/workers/items/key')?.[1]).toMatchObject({ type: 'string', pattern: '^[A-Za-z0-9_-]+$' });
  });

  it('has no field for auto-accept, which only the user turns on', () => {
    expect(JSON.stringify(planJsonSchema(5))).not.toMatch(/auto.?accept|permission/iu);
  });
});

describe('canRunAs', () => {
  it('lets a "both" agent run either session, the others only their own', () => {
    const cases = [
      ['main', 'main', true],
      ['main', 'worker', false],
      ['worker', 'main', false],
      ['worker', 'worker', true],
      ['both', 'main', true],
      ['both', 'worker', true],
    ] as const;
    for (const [agent, session, expected] of cases) expect(canRunAs(agent, session), `${agent} as ${session}`).toBe(expected);
  });
});

describe('validatePlan', () => {
  it('passes a valid plan', () => {
    expect(validatePlan(basePlan(), ctx)).toEqual([]);
  });

  it('checks the title length', () => {
    expect(validatePlan({ ...basePlan(), title: 'x'.repeat(61) }, ctx)).toContain('title is longer than 60 characters');
  });

  it('checks agents and their roles', () => {
    const p = basePlan();
    p.main.agent = 'researcher';
    p.workers[0]!.agent = 'ghost';
    p.workers[1]!.agent = 'orchestrator';
    const errors = validatePlan(p, ctx);
    expect(errors).toContain('main: agent "researcher" cannot run as main');
    expect(errors).toContain('w1: agent "ghost" does not exist');
    expect(errors).toContain('w2: agent "orchestrator" cannot run as a worker');
  });

  it('checks models against the list', () => {
    const p = basePlan();
    p.workers[0]!.model = 'gpt-9';
    expect(validatePlan(p, ctx)).toContain('w1: model "gpt-9" is not in the list of models');
  });

  it('says why a model of the list cannot run, for main and for a worker', () => {
    const p = basePlan();
    p.main.model = 'claude-fable-5-2';
    p.workers[1]!.model = 'claude-fable-5-2';
    expect(validatePlan(p, ctx)).toEqual(['main: model "claude-fable-5-2" is off, because it can use paid credits', 'w2: model "claude-fable-5-2" is off, because it can use paid credits']);
  });

  it('lets no session begin with a command that app never sends', () => {
    const p = basePlan();
    p.main.prompt = '/model haiku';
    p.workers[1]!.brief = '/code-review max src/';
    const errors = validatePlan(p, ctx);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^main: the prompt begins with \/model, /);
    expect(errors[1]).toMatch(/^w2: the brief begins with \/code-review, /);
    p.main.prompt = p.workers[1]!.brief = '/heapdump';
    expect(validatePlan(p, ctx).map((e) => e.slice(0, e.indexOf(',')))).toEqual(['main: the prompt begins with /heapdump', 'w2: the brief begins with /heapdump']);
  });

  it('checks duplicate keys, unknown dependencies and cycles', () => {
    const p = basePlan();
    p.workers[1]!.key = 'w1';
    expect(validatePlan(p, ctx)).toContain('worker key "w1" is used more than once');

    const q = basePlan();
    q.workers[1]!.depends_on = ['w9'];
    expect(validatePlan(q, ctx)).toContain('w2: depends_on "w9" is not a worker key');

    const r = basePlan();
    r.workers[0]!.depends_on = ['w2'];
    expect(validatePlan(r, ctx).some((e) => e.startsWith('depends_on has a cycle'))).toBe(true);
  });

  it('checks the worker count and the total budget', () => {
    expect(validatePlan(basePlan(), { ...ctx, maxWorkers: 1 })).toContain('2 workers exceed the maximum of 1');
    expect(validatePlan(basePlan(), { ...ctx, taskBudgetCapUsd: 1 })).toContain(
      'total budget $1.60 exceeds the task cap $1.00',
    );
  });

  it('checks mode against workers', () => {
    expect(validatePlan({ ...basePlan(), mode: 'single' }, ctx)).toContain('mode is "single" but workers is not empty');
    expect(validatePlan({ ...basePlan(), workers: [] }, ctx)).toContain(
      'mode is "orchestrated" but there are no workers',
    );
  });
});

describe('findDependencyCycle', () => {
  it('finds a cycle and ignores acyclic graphs', () => {
    expect(
      findDependencyCycle([
        { key: 'a', depends_on: ['b'] },
        { key: 'b', depends_on: ['c'] },
        { key: 'c', depends_on: ['a'] },
      ]),
    ).toEqual(['a', 'b', 'c', 'a']);
    expect(
      findDependencyCycle([
        { key: 'a', depends_on: [] },
        { key: 'b', depends_on: ['a'] },
        { key: 'c', depends_on: ['a', 'b'] },
      ]),
    ).toBeNull();
  });
});

describe('Report', () => {
  it('is strict and counts words', () => {
    const report = { status: 'done', summary: 'All good.', artifacts: ['src/a.ts'], open_issues: [] };
    expect(Report.parse(report)).toEqual(report);
    expect(Report.safeParse({ ...report, status: 'ok' }).success).toBe(false);
    expect(countWords('  one two\nthree ')).toBe(3);
    expect(countWords('')).toBe(0);
  });
});
