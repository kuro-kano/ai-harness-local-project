import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelsResponse, nearestEffort } from '@harness/shared';
import { sessions, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { browser, connectRunner, fakeFetch, login, modelRow, recordBroadcasts, startHarness, waitUntil } from './helpers.ts';
import type { FakeRunnerOptions, TestHarness } from './helpers.ts';

/** The one list of models (DESIGN.md "เลือก model ได้อิสระ"). */

let h: TestHarness;
let cookie: string;
afterEach(() => h.dispose());

const boot = async (options: Parameters<typeof startHarness>[0] = {}) => {
  h = await startHarness(options);
  cookie = await login(h);
};
const connect = async (options: FakeRunnerOptions = {}) => {
  const runner = await connectRunner(h, options);
  await h.ctx.catalog.refresh().catch(() => {});
  await h.ctx.catalog.checkUsed();
  return runner;
};
const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
  const res = await h.publicServer.inject({ method, url: `/api${url}`, headers: { ...browser(), cookie }, ...(payload && { payload }) });
  return { status: res.statusCode, body: res.json() };
};
const list = async () => ModelsResponse.parse((await call('GET', '/models')).body);
const row = async (id: string) => (await list()).models.find((m) => m.id === id);
const agentMd = (name: string, model: string) =>
  `---\nname: ${name}\ndescription: Tests\nrole: both\nmodel: ${model}\n${model.startsWith('ollama:') ? '' : 'effort: low\n'}max_turns: 10\ntools: [Read]\npermission_mode: default\nsystem_prompt: custom\n---\nTest.\n`;
const startTask = async (agent: string) => {
  const workspaceId = newId();
  h.ctx.db.insert(workspaces).values({ id: workspaceId, name: `ws-${workspaceId.slice(-8)}` }).run();
  return call('POST', '/tasks', { request: 'Do it', workspaceId, skipPlanner: true, agent });
};
const stored = () => h.ctx.db.select().from(sessions).all().map((s) => [s.model, s.configJson?.model]);
const FAMILIES = [modelRow('sonnet', 'claude-sonnet-9'), modelRow('haiku', 'claude-haiku-9'), modelRow('fable', 'claude-fable-9'), modelRow('opus', 'claude-opus-9')];

describe('the list', () => {
  it('has the families in the order of the page, without the row `default`, then the IDs in use, with version and price', async () => {
    await boot();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5'));
    await connect({ models: () => [modelRow('default', 'claude-sonnet-5-6'), modelRow('haiku', 'claude-haiku-5-5'), modelRow('sonnet', 'claude-sonnet-5-6'), modelRow('opus', 'claude-opus-5-6')] });
    const { models, labels, error, readAt } = await list();
    expect(models.map((m) => [m.id, m.model, m.label, m.source, m.price?.input])).toEqual([
      ['opus', 'claude-opus-5-6', 'Opus 5.6', 'claude', 4],
      ['sonnet', 'claude-sonnet-5-6', 'Sonnet 5.6', 'claude', 2],
      ['haiku', 'claude-haiku-5-5', 'Haiku 5.5', 'claude', 0.1],
      ['claude-opus-5', 'claude-opus-5', 'Opus 5', 'used', 5],
    ]);
    expect(labels).toMatchObject({ opus: 'Opus 5.6', 'claude-opus-5-6': 'Opus 5.6', 'claude-opus-5-5': 'Opus 5.5' });
    expect(error).toBeNull();
    expect(readAt).toEqual(expect.any(Number));
  });

  it('a model that nobody has heard of appears everywhere without a change of the code, and starts a session', async () => {
    await boot();
    const runner = await connect({ models: () => [...FAMILIES, modelRow('saga', 'claude-saga-1', { efforts: ['low'], autoMode: false })] });
    expect(await row('saga')).toMatchObject({ model: 'claude-saga-1', label: 'claude-saga-1', efforts: ['low'], autoMode: false, checked: true, unavailable: null, price: null });
    expect(h.ctx.catalog.ids()).toContain('saga');
    expect((await call('PUT', '/settings', { 'planner.model': 'saga' })).status).toBe(200);
    h.ctx.agents.save('teller', agentMd('teller', 'saga'));
    expect(h.ctx.agents.get('teller')).toMatchObject({ state: 'valid', issues: [] });
    expect((await startTask('teller')).status).toBe(201);
    expect(runner.calls[0]).toMatchObject({ method: 'session.start', config: { model: 'claude-saga-1' } });
  });

  it('keeps the last answer when Claude Code gives none, also over a restart of app, and says so', async () => {
    await boot();
    let fail = false;
    await connect({
      models: () => {
        if (fail) throw new Error('claude did not start');
        return FAMILIES;
      },
    });
    fail = true;
    expect(await call('POST', '/models/refresh')).toMatchObject({ status: 502, body: { error: { message: expect.stringContaining('claude did not start') } } });
    expect(await row('opus')).toMatchObject({ model: 'claude-opus-9' });
    expect((await list()).error).toContain('claude did not start');

    await h.close();
    h = await startHarness({ root: h.root });
    cookie = await login(h);
    expect(await row('opus')).toMatchObject({ model: 'claude-opus-9' });
    expect(await call('POST', '/models/refresh')).toMatchObject({ status: 503, body: { error: { code: 'runner_offline' } } });
  });

  it('needs a login', async () => {
    await boot();
    for (const [method, url] of [['GET', '/api/models'], ['POST', '/api/models'], ['POST', '/api/models/refresh'], ['PUT', '/api/models/planner']] as const) {
      expect((await h.publicServer.inject({ method, url, headers: browser() })).statusCode).toBe(401);
    }
  });
});

describe('a family and the version behind it', () => {
  it('is settled when the session starts: a resume and a newer answer keep it', async () => {
    await boot();
    let version = 'claude-sonnet-8';
    const runner = await connect({ models: () => [...FAMILIES.slice(1), modelRow('sonnet', version)] });
    const { body } = await startTask('coder');
    expect(stored()).toEqual([['claude-sonnet-8', 'claude-sonnet-8']]);

    version = 'claude-sonnet-9';
    await h.ctx.catalog.refresh();
    const id = h.ctx.db.select().from(sessions).get()!.id;
    runner.live.delete(id);
    runner.peer.notify('session.ended', { id, subtype: null, reason: 'closed', error: null });
    await waitUntil(() => h.ctx.db.select().from(sessions).get()!.status !== 'running');
    expect((await call('POST', `/sessions/${id}/messages`, { text: 'Go on' })).status, JSON.stringify(body)).toBeLessThan(300);
    await waitUntil(() => runner.calls.filter((c) => c.method === 'session.start').length === 2);
    expect(runner.calls.flatMap((c) => (c.method === 'session.start' ? [c.config.model] : []))).toEqual(['claude-sonnet-8', 'claude-sonnet-8']);

    await startTask('coder');
    expect(stored().map(([model]) => model)).toEqual(['claude-sonnet-8', 'claude-sonnet-9']);
  });

  it('is asked for when a session starts before the first answer; without one the start is refused with the reason', async () => {
    await boot();
    let answers = false;
    await connect({
      models: () => {
        if (!answers) throw new Error('not yet');
        return FAMILIES;
      },
    });
    expect(await startTask('coder')).toMatchObject({ status: 503, body: { error: { code: 'models_unknown', message: expect.stringContaining('not yet') } } });
    expect(stored()).toEqual([]);
    answers = true;
    expect((await startTask('coder')).status).toBe(201);
    expect(stored()).toEqual([['claude-sonnet-9', 'claude-sonnet-9']]);
  });

  it('the task keeps the full ID of its Planner', async () => {
    await boot();
    await connect({ models: () => FAMILIES });
    expect(await h.ctx.catalog.forStart('opus')).toBe('claude-opus-9');
    expect(h.ctx.catalog.resolve('haiku')).toBe('claude-haiku-9');
  });
});

describe('an ID that Claude Code does not list', () => {
  it('that the user adds is checked first: the login has it, or the answer says that it does not', async () => {
    await boot();
    const modelCheck = vi.fn(({ model }: { model: string }) =>
      model === 'claude-opus-5-5' ? { row: modelRow(model, model, { efforts: ['low', 'high'], autoMode: false }), exists: true, reason: null } : { row: modelRow(model, model), exists: false, reason: `Model '${model}' not found` },
    );
    await connect({ models: () => FAMILIES, modelCheck });
    expect((await call('POST', '/models', { id: ' claude-opus-5-5 ' })).status).toBe(200);
    expect(await row('claude-opus-5-5')).toMatchObject({ source: 'user', label: 'Opus 5.5', efforts: ['low', 'high'], autoMode: false, checked: true });
    expect(await call('POST', '/models', { id: 'claude-opus-55' })).toMatchObject({ status: 400, body: { error: { code: 'model_not_found', message: 'This login has no model "claude-opus-55".' } } });
    expect(await row('claude-opus-55')).toBeUndefined();
    const asked = modelCheck.mock.calls.length;
    for (const id of ['gpt-9', 'opus', '', 'claude-x y']) expect(await call('POST', '/models', { id })).toMatchObject({ status: 400, body: { error: { code: 'invalid_model' } } });
    expect(modelCheck).toHaveBeenCalledTimes(asked);
  });

  it('that cannot be checked is not added', async () => {
    await boot();
    await connect({ models: () => FAMILIES, modelCheck: () => ({ row: null, exists: null, reason: 'Network error. · model not changed' }) });
    expect(await call('POST', '/models', { id: 'claude-opus-5-5' })).toMatchObject({ status: 502, body: { error: { message: expect.stringContaining('Network error') } } });
    expect(await row('claude-opus-5-5')).toBeUndefined();
  });

  it('that an agent or a setting uses is checked once and never gets a warning', async () => {
    await boot();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5-5'));
    expect(h.ctx.agents.get('old')).toMatchObject({ state: 'valid' });
    const modelCheck = vi.fn(({ model }: { model: string }) => ({ row: modelRow(model, model), exists: true, reason: null }));
    await connect({ models: () => FAMILIES, modelCheck });
    expect(await row('claude-opus-5-5')).toMatchObject({ source: 'used', checked: true });
    await h.ctx.catalog.refresh();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5-5'));
    await h.ctx.catalog.checkUsed();
    expect(modelCheck.mock.calls).toEqual([[{ model: 'claude-opus-5-5', exists: true }]]);
    // A plan may name it now, and so may the setting.
    expect(h.ctx.catalog.ids()).toContain('claude-opus-5-5');
    expect((await startTask('old')).status).toBe(201);
    expect(stored()).toEqual([['claude-opus-5-5', 'claude-opus-5-5']]);
  });

  it('stays usable while it cannot be checked, and is checked after the next answer', async () => {
    await boot();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5-5'));
    let exists: boolean | null = null;
    await connect({ models: () => FAMILIES, modelCheck: ({ model }) => ({ row: modelRow(model, model), exists, reason: exists === null ? 'API error: 429 · model not changed' : null }) });
    expect(await row('claude-opus-5-5')).toMatchObject({ checked: false, efforts: null, autoMode: null, unavailable: null });
    expect(h.ctx.agents.get('old')).toMatchObject({ state: 'valid' });
    exists = false;
    await h.ctx.catalog.refresh();
    await h.ctx.catalog.checkUsed();
    expect(await row('claude-opus-5-5')).toMatchObject({ checked: true, unavailable: 'not_found' });
    expect(h.ctx.agents.get('old')).toMatchObject({ state: 'warning', issues: [{ message: 'model: claude-opus-5-5 does not exist for this login.' }] });
    expect(h.ctx.catalog.ids()).not.toContain('claude-opus-5-5');
    expect(h.ctx.catalog.problems()).toContainEqual({ id: 'claude-opus-5-5', reason: 'does not exist for this login' });
    expect((await startTask('old')).status).toBeGreaterThanOrEqual(400);
    // One that comes back is found by the next refresh.
    exists = true;
    await h.ctx.catalog.refresh();
    await h.ctx.catalog.checkUsed();
    expect(h.ctx.agents.get('old')).toMatchObject({ state: 'valid' });
  });

  it('with an API key app asks the API itself, because the runner has no key', async () => {
    const base = 'http://127.0.0.1:9/v1/models/';
    await boot({
      config: { anthropicApiKey: 'sk-ant-api-test' },
      fetch: fakeFetch({ version: null, models: [], calls: [] }, { [`${base}claude-opus-5-5`]: () => Response.json({}), [`${base}claude-opus-55`]: () => new Response('{}', { status: 404 }), [`${base}claude-opus-5`]: () => new Response('{}', { status: 529 }) }),
    });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    const modelCheck = vi.fn(({ model }: { model: string }) => ({ row: modelRow(model, model), exists: null, reason: null }));
    await connect({ models: () => FAMILIES, modelCheck });
    expect((await call('POST', '/models', { id: 'claude-opus-5-5' })).status).toBe(200);
    expect((await call('POST', '/models', { id: 'claude-opus-55' })).status).toBe(400);
    expect(await call('POST', '/models', { id: 'claude-opus-5' })).toMatchObject({ status: 502, body: { error: { message: expect.stringContaining('HTTP 529') } } });
    expect(modelCheck.mock.calls.every(([request]) => !(request as { exists?: boolean }).exists)).toBe(true);
  });
});

describe('removing an ID', () => {
  it('that the user added works, but not while an agent or a setting names it, and the list says what does', async () => {
    await boot();
    await connect({ models: () => FAMILIES });
    await call('POST', '/models', { id: 'claude-opus-8' });
    expect(await row('claude-opus-8')).toMatchObject({ source: 'user', usedBy: { agents: [], settings: [] } });

    h.ctx.agents.save('teller', agentMd('teller', 'claude-opus-8'));
    await call('PUT', '/settings', { 'planner.model': 'claude-opus-8' });
    expect(await row('claude-opus-8')).toMatchObject({ usedBy: { agents: ['teller'], settings: ['planner.model'] } });
    expect(await call('DELETE', '/models/claude-opus-8')).toMatchObject({ status: 409, body: { error: { code: 'model_in_use', message: expect.stringContaining('planner.model, teller') } } });
    h.ctx.agents.save('teller', agentMd('teller', 'opus'));
    expect((await call('DELETE', '/models/claude-opus-8')).status).toBe(409);
    await call('PUT', '/settings', { 'planner.model': 'opus' });

    expect(h.ctx.catalog.ids()).toContain('claude-opus-8');
    expect((await call('DELETE', '/models/claude-opus-8')).status).toBe(200);
    expect(await row('claude-opus-8')).toBeUndefined();
    // A plan that names it does not pass any more.
    expect(h.ctx.catalog.ids()).not.toContain('claude-opus-8');
  });

  it('works for nothing else: not for a family, nor for an ID that only an agent named', async () => {
    await boot();
    h.ctx.agents.save('teller', agentMd('teller', 'claude-opus-8'));
    await connect({ models: () => FAMILIES });
    for (const id of ['opus', 'claude-opus-9', 'claude-opus-8', 'nothing']) expect(await call('DELETE', `/models/${id}`), id).toMatchObject({ status: 404, body: { error: { code: 'model_not_added' } } });
    // Once no agent names it, it is gone by itself, and a plan that names it does not pass any more either.
    expect(h.ctx.catalog.ids()).toContain('claude-opus-8');
    h.ctx.agents.save('teller', agentMd('teller', 'opus'));
    expect(await row('claude-opus-8')).toBeUndefined();
    expect(h.ctx.catalog.ids()).not.toContain('claude-opus-8');
    expect(h.ctx.catalog.problem('claude-opus-8')).toBe('claude-opus-8 is not in the list of models.');
  });

  it('is told to every page, as is an agent or a setting that names another model: a new ID is listed at once, before its check has answered', async () => {
    await boot();
    let answer!: () => void;
    const checked = new Promise<void>((resolve) => (answer = resolve));
    await connect({ models: () => FAMILIES, modelCheck: async ({ model }) => (await checked, { row: modelRow(model, model), exists: true, reason: null }) });
    // The folder is not watched here: that would tell the same a second time.
    h.ctx.agents.close();
    const seen = recordBroadcasts(h);
    const told = () => seen.splice(0).filter((e) => e.type === 'models.updated').length;

    h.ctx.agents.save('teller', agentMd('teller', 'claude-opus-8'));
    expect(told()).toBe(1);
    await waitUntil(() => h.ctx.catalog.ids().includes('claude-opus-8'));
    expect(told()).toBe(1);
    expect(await row('claude-opus-8')).toMatchObject({ source: 'used', checked: false, unavailable: null });
    answer();
    await h.ctx.catalog.checkUsed();
    expect(told()).toBe(1);
    expect(await row('claude-opus-8')).toMatchObject({ checked: true });

    h.ctx.agents.save('teller', agentMd('teller', 'opus'));
    expect(told()).toBe(1);
    await call('PUT', '/settings', { 'planner.model': 'sonnet' });
    expect(told()).toBe(1);
    await call('PUT', '/settings', { 'ui.theme': 'light' });
    expect(told()).toBe(0);
  });

  it('leaves a session on it alone: it resumes on the same ID', async () => {
    await boot();
    const runner = await connect({ models: () => FAMILIES });
    await call('POST', '/models', { id: 'claude-opus-8' });
    h.ctx.agents.save('teller', agentMd('teller', 'claude-opus-8'));
    await startTask('teller');
    h.ctx.agents.save('teller', agentMd('teller', 'opus'));
    expect((await call('DELETE', '/models/claude-opus-8')).status).toBe(200);
    const { id } = h.ctx.db.select().from(sessions).get()!;
    runner.live.delete(id);
    runner.peer.notify('session.ended', { id, subtype: null, reason: 'closed', error: null });
    await waitUntil(() => h.ctx.db.select().from(sessions).get()!.status === 'interrupted');
    expect((await call('POST', `/sessions/${id}/resume`)).status).toBe(200);
    await waitUntil(() => runner.calls.filter((c) => c.method === 'session.start').length === 2);
    expect(runner.calls.flatMap((c) => (c.method === 'session.start' ? [c.config.model] : []))).toEqual(['claude-opus-8', 'claude-opus-8']);
  });
});

describe('effort', () => {
  it.each([
    [['low', 'medium', 'high'], 'max', 'high'],
    [['low', 'high'], 'medium', 'low'],
    [['medium', 'high'], 'low', 'medium'],
    [[], 'high', null],
    [null, 'max', 'max'],
  ] as const)('of a model with %j, asked for %s, is %s', (efforts, wanted, expected) => {
    expect(nearestEffort(efforts, wanted)).toBe(expected);
  });

  it('that the model does not support reaches neither the session nor the database, from an AGENT.md too', async () => {
    await boot();
    const runner = await connect({ models: () => [...FAMILIES, modelRow('saga', 'claude-saga-1', { efforts: ['medium'] }), modelRow('tale', 'claude-tale-1', { efforts: [] })] });
    // The agents ask for low.
    h.ctx.agents.save('one', agentMd('one', 'saga'));
    h.ctx.agents.save('two', agentMd('two', 'tale'));
    await startTask('one');
    await startTask('two');
    const configs = runner.calls.flatMap((c) => (c.method === 'session.start' ? [c.config] : []));
    expect(configs.map((c) => c.effort)).toEqual(['medium', undefined]);
    expect(h.ctx.db.select().from(sessions).all().map((s) => s.effort)).toEqual(['medium', null]);
  });
});

describe('auto mode, which auto-accept needs', () => {
  it('is what Claude Code says of a model, also by its full ID. One that nobody has checked counts as having it, and one on Ollama never does', async () => {
    await boot();
    await connect({ models: () => [modelRow('sonnet', 'claude-sonnet-9'), modelRow('haiku', 'claude-haiku-9', { autoMode: false })] });
    const has = (id: string) => h.ctx.catalog.autoMode(id);
    expect(['sonnet', 'claude-sonnet-9', 'haiku', 'claude-haiku-9'].map(has)).toEqual([true, true, false, false]);
    expect(['claude-opus-8', 'ollama:qwen3:8b'].map(has)).toEqual([true, false]);
  });
});

describe('Fable', () => {
  it('can be started from nowhere, because it can use paid credits', async () => {
    await boot();
    const modelCheck = vi.fn(({ model }: { model: string }) => ({ row: modelRow(model, model), exists: true, reason: null }));
    const runner = await connect({ models: () => FAMILIES, modelCheck });
    expect(await row('fable')).toMatchObject({ model: 'claude-fable-9', unavailable: 'fable_off' });
    for (const model of ['fable', 'claude-fable-5-1']) {
      h.ctx.agents.save('teller', agentMd('teller', model));
      expect(h.ctx.agents.get('teller')).toMatchObject({ state: 'warning' });
      expect((await startTask('teller')).status).toBeGreaterThanOrEqual(400);
      expect(await call('PUT', '/settings', { 'planner.model': model })).toMatchObject({ status: 400 });
      await expect(h.ctx.catalog.forStart(model)).rejects.toThrow('paid credits');
    }
    expect((await call('POST', '/models', { id: 'claude-fable-5-1' })).status).toBe(400);
    expect(h.ctx.catalog.ids().filter((id) => id.includes('fable'))).toEqual([]);
    // The same reason as in the picker, for what the page lists: an older version that only models.yaml has is not.
    const off = 'is off, because it can use paid credits';
    h.ctx.agents.save('teller', agentMd('teller', 'sonnet'));
    expect(h.ctx.catalog.problems()).toEqual([{ id: 'fable', reason: off }, { id: 'claude-fable-9', reason: off }]);
    expect((await h.ctx.catalog.forPlanner()).filter((m) => m.id.includes('fable'))).toEqual([]);
    expect(runner.calls).toEqual([]);
    expect(modelCheck).not.toHaveBeenCalled();
  });
});

describe('Ollama', () => {
  it('that does not answer keeps its models in the list, with the reason, and no agent turns invalid', async () => {
    await boot({ ollama: { version: null } });
    // Nobody asked it while app started.
    expect(h.ollama.calls).toEqual([]);
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    h.ctx.agents.save('local', agentMd('local', 'ollama:qwen3:8b'));
    expect(await row('ollama:qwen3:8b')).toMatchObject({ provider: 'ollama', label: 'qwen3:8b', unavailable: 'ollama_unreachable' });
    expect(h.ctx.agents.get('local')).toMatchObject({ state: 'valid' });

    h.ollama.version = '0.14.2';
    h.ollama.models = [{ name: 'gemma3:4b' }];
    const { models } = await list();
    expect(models.filter((m) => m.provider === 'ollama').map((m) => [m.id, m.unavailable])).toEqual([['ollama:qwen3:8b', 'not_installed'], ['ollama:gemma3:4b', null]]);
    expect(h.ctx.catalog.ids()).toContain('ollama:gemma3:4b');
  });

  it('that hangs holds the list up for a second at most', async () => {
    await boot({ fetch: (() => new Promise(() => {})) as unknown as typeof fetch });
    h.ctx.models.addOllamaModels(['qwen3:8b']);
    const before = performance.now();
    expect(await row('ollama:qwen3:8b')).toMatchObject({ unavailable: 'ollama_unreachable' });
    expect(performance.now() - before).toBeLessThan(3_000);
  });
});

describe('what the Planner may pick by itself', () => {
  const turn = (id: string, on: boolean) => call('PUT', '/models/planner', { id, on });
  const picks = async () => (await h.ctx.catalog.forPlanner()).map((m) => m.id);
  /** The rows of the page whose switch is on. */
  const on = async () => (await list()).models.filter((m) => m.plannerPicks).map((m) => m.id);

  it('is opus, sonnet and haiku by name with their price, until a switch is turned: no ID, no Fable, and no family that comes later', async () => {
    await boot();
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-5'));
    await connect({ models: () => [modelRow('saga', 'claude-saga-1'), modelRow('fable', 'claude-fable-5-2'), modelRow('haiku', 'claude-haiku-5-5'), modelRow('sonnet', 'claude-sonnet-5-5'), modelRow('opus', 'claude-opus-5-5')] });
    await h.ctx.settings.update({ 'models.fable_included': true });
    await call('POST', '/models', { id: 'claude-opus-4-8' });
    expect((await list()).models.map((m) => [m.id, m.plannerPicks])).toEqual([
      ['opus', true],
      ['sonnet', true],
      ['fable', false],
      ['haiku', true],
      ['saga', false],
      ['claude-opus-4-8', false],
      ['claude-opus-5', false],
    ]);
    expect((await h.ctx.catalog.forPlanner()).map((m) => [m.id, m.label, m.price?.output, m.context])).toEqual([['opus', 'Opus 5.5', 20, 1_000_000], ['sonnet', 'Sonnet 5.5', 10, 1_000_000], ['haiku', 'Haiku 5.5', 0.5, 1_000_000]]);
  });

  it('is what the user turned: told to every page, and kept over a new answer of Claude Code and a restart of app', async () => {
    await boot();
    await connect({ models: () => FAMILIES });
    await call('POST', '/models', { id: 'claude-opus-8' });
    const seen = recordBroadcasts(h);
    const answered = await turn('opus', false);
    expect([answered.status, ModelsResponse.parse(answered.body).models.find((m) => m.id === 'opus')?.plannerPicks]).toEqual([200, false]);
    expect(seen.filter((e) => e.type === 'models.updated')).toHaveLength(1);
    await turn('claude-opus-8', true);
    expect(await picks()).toEqual(['sonnet', 'haiku', 'claude-opus-8']);

    await h.ctx.catalog.refresh();
    expect(await picks()).toEqual(['sonnet', 'haiku', 'claude-opus-8']);
    await h.close();
    h = await startHarness({ root: h.root });
    cookie = await login(h);
    expect(await on()).toEqual(['sonnet', 'haiku', 'claude-opus-8']);
    await turn('opus', true);
    await turn('sonnet', false);
    expect(await on()).toEqual(['opus', 'haiku', 'claude-opus-8']);
  });

  it("a family's switch covers its newest version by full ID, which the Planner reads once; an older version has its own", async () => {
    await boot();
    let opus = 'claude-opus-8';
    h.ctx.agents.save('old', agentMd('old', 'claude-opus-7'));
    await connect({ models: () => [modelRow('opus', opus), modelRow('sonnet', 'claude-sonnet-9')] });
    await call('POST', '/models', { id: 'claude-opus-8' });
    expect([await on(), await picks()]).toEqual([['opus', 'sonnet', 'claude-opus-8'], ['opus', 'sonnet']]);
    // Turned at the version, it is the family's.
    await turn('claude-opus-8', false);
    expect(await on()).toEqual(['sonnet']);
    await turn('opus', true);
    await turn('claude-opus-7', true);
    expect([await on(), await picks()]).toEqual([['opus', 'sonnet', 'claude-opus-7', 'claude-opus-8'], ['opus', 'sonnet', 'claude-opus-7']]);

    // A newer version comes: the one before it is an older one from now on.
    opus = 'claude-opus-9';
    await h.ctx.catalog.refresh();
    expect([await on(), await picks()]).toEqual([['opus', 'sonnet', 'claude-opus-7'], ['opus', 'sonnet', 'claude-opus-7']]);
  });

  it('forgets the switch of an added ID that is removed, but not that of the family it stood for', async () => {
    await boot();
    await connect({ models: () => FAMILIES });
    for (const id of ['claude-opus-8', 'claude-sonnet-9']) await call('POST', '/models', { id });
    await turn('claude-opus-8', true);
    await turn('sonnet', false);
    for (const id of ['claude-opus-8', 'claude-sonnet-9']) expect((await call('DELETE', `/models/${id}`)).status).toBe(200);
    expect(await on()).toEqual(['opus', 'haiku']);
    await call('POST', '/models', { id: 'claude-opus-8' });
    expect(await on()).toEqual(['opus', 'haiku']);
  });

  it("Fable's switch cannot be turned while Fable is off, and keeps what it was", async () => {
    await boot();
    await connect({ models: () => FAMILIES });
    expect(await turn('fable', true)).toMatchObject({ status: 400, body: { error: { code: 'fable_off', message: expect.stringContaining('paid credits') } } });
    expect(await row('fable')).toMatchObject({ plannerPicks: false });
    await h.ctx.settings.update({ 'models.fable_included': true });
    expect((await turn('fable', true)).status).toBe(200);
    expect(await picks()).toEqual(['opus', 'sonnet', 'fable', 'haiku']);

    await h.ctx.settings.update({ 'models.fable_included': false });
    expect(await row('fable')).toMatchObject({ plannerPicks: true, unavailable: 'fable_off' });
    expect(await turn('fable', false)).toMatchObject({ status: 400 });
    expect(await picks()).toEqual(['opus', 'sonnet', 'haiku']);
    await h.ctx.settings.update({ 'models.fable_included': true });
    expect(await picks()).toEqual(['opus', 'sonnet', 'fable', 'haiku']);
  });

  it('of Ollama is the model for workers and what is turned on, while Ollama answers and has it', async () => {
    await boot({ ollama: { models: [{ name: 'qwen3:8b' }, { name: 'hf.co/some-one/a-model-GGUF:Q4_K_M' }] } });
    await connect({ models: () => [modelRow('opus', 'claude-opus-9')] });
    h.ctx.models.addOllamaModels(['qwen3:8b', 'gemma3:4b']);
    expect(await picks()).toEqual(['opus']);
    await h.ctx.settings.update({ 'ollama.worker_model': 'ollama:qwen3:8b' });
    // A name with slashes, of a model that is not in models.yaml: nobody knows its context.
    expect((await turn('ollama:hf.co/some-one/a-model-GGUF:Q4_K_M', true)).status).toBe(200);
    expect((await turn('ollama:gemma3:4b', true)).status).toBe(200);
    expect((await h.ctx.catalog.forPlanner()).map((m) => [m.id, m.context])).toEqual([['opus', null], ['ollama:qwen3:8b', 65_536], ['ollama:hf.co/some-one/a-model-GGUF:Q4_K_M', null]]);

    h.ollama.version = null;
    expect(await picks()).toEqual(['opus']);
    // The switches say what they said. Only the input goes by what can run now.
    expect(await on()).toEqual(['opus', 'ollama:qwen3:8b', 'ollama:gemma3:4b', 'ollama:hf.co/some-one/a-model-GGUF:Q4_K_M']);
    expect(h.ctx.catalog.ids()).toContain('ollama:qwen3:8b');
    h.ollama.version = '0.14.2';
    h.ollama.models = [{ name: 'gemma3:4b' }];
    expect(await picks()).toEqual(['opus', 'ollama:gemma3:4b']);

    // Another model for workers takes the default with it, but not what the user turned.
    await turn('ollama:qwen3:8b', false);
    await h.ctx.settings.update({ 'ollama.worker_model': 'ollama:gemma3:4b' });
    await h.ctx.settings.update({ 'ollama.worker_model': 'ollama:qwen3:8b' });
    expect(await row('ollama:qwen3:8b')).toMatchObject({ plannerPicks: false });
  });

  it('has a reason for each model that cannot run now, and an Ollama name without a tag means the latest', async () => {
    await boot({ ollama: { models: [{ name: 'qwen3:latest' }] } });
    await connect({ models: () => FAMILIES });
    h.ctx.models.addOllamaModels(['qwen3', 'gemma3']);
    await list();
    const why = () => ['opus', 'claude-fable-5-1', 'ollama:qwen3', 'ollama:gemma3'].map((id) => h.ctx.catalog.cannotRun(id));
    expect(why()).toEqual([null, expect.stringMatching(/^Fable 5\.1 is off, because it can use paid credits\./), null, 'ollama:gemma3 is not installed in Ollama.']);
    expect((await row('ollama:qwen3'))?.unavailable).toBeNull();
    h.ollama.version = null;
    await list();
    expect(why().slice(2)).toEqual(['ollama:qwen3 runs on Ollama, which does not answer.', 'ollama:gemma3 runs on Ollama, which does not answer.']);
    // No reason against a plan (decision 38).
    expect(h.ctx.catalog.problems().filter((m) => m.id.startsWith('ollama:'))).toEqual([]);
    expect(h.ctx.catalog.ids()).toEqual(expect.arrayContaining(['ollama:qwen3', 'ollama:gemma3']));
  });

  it('has no switch for what is not in the list', async () => {
    await boot();
    h.ctx.agents.save('teller', agentMd('teller', 'claude-opus-8'));
    await connect({ models: () => FAMILIES });
    expect((await turn('claude-opus-8', true)).status).toBe(200);
    h.ctx.agents.save('teller', agentMd('teller', 'opus'));
    for (const id of ['claude-opus-8', 'claude-opus-1', 'nothing', 'ollama:nothing']) expect(await turn(id, true), id).toMatchObject({ status: 404, body: { error: { code: 'model_not_listed' } } });
    // One that nothing names any more is not in the input either, whatever its switch said.
    expect(await picks()).toEqual(['opus', 'sonnet', 'haiku']);
    for (const body of [{ id: 'opus' }, { id: 'opus', on: 'yes' }, { on: true }]) expect((await call('PUT', '/models/planner', body)).status).toBe(400);
  });
});

it('no model ID is in the code or in a prompt: a new version needs neither', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const files = ['apps/app/src', 'apps/app/assets', 'apps/runner/src', 'apps/web/src', 'packages/shared/src'].flatMap((dir) =>
    readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true }).flatMap((f) => (f.isFile() ? [path.join(f.parentPath, f.name)] : [])),
  );
  expect(files.length).toBeGreaterThan(100);
  const named = files.filter((file) => !file.endsWith('assets/models.yaml') && /claude-(opus|sonnet|haiku|fable)-\d/.test(readFileSync(file, 'utf8')));
  expect(named.map((file) => path.relative(root, file))).toEqual([]);
});
