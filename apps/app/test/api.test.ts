import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RPC_ERROR, RpcError, SETTINGS_DEFAULTS, SettingsResponse } from '@harness/shared';
import { workspaces } from '../src/db/schema.ts';
import { browser, connectRunner, login, startHarness } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

async function client(harness: TestHarness) {
  const cookie = await login(harness);
  const headers = { ...browser(), cookie };
  return {
    get: (url: string) => harness.publicServer.inject({ method: 'GET', url, headers }),
    put: (url: string, payload: unknown) => harness.publicServer.inject({ method: 'PUT', url, headers, payload: payload as object }),
    post: (url: string, payload: unknown) => harness.publicServer.inject({ method: 'POST', url, headers, payload: payload as object }),
  };
}

const QWEN = { name: 'qwen3-coder:30b', size: 18_556_000_000, details: { family: 'qwen3moe', parameter_size: '30.5B' } };

describe('settings API', () => {
  it('returns the seeded defaults and read-only facts', async () => {
    h = await startHarness();
    const api = await client(h);
    const res = await api.get('/api/settings');
    expect(res.statusCode).toBe(200);
    const body = SettingsResponse.parse(res.json());
    expect(body.values).toEqual(SETTINGS_DEFAULTS);
    expect(body.meta).toMatchObject({ anthropicApiKeySet: false, passwordSource: 'env', writersPerWorkspace: 1, ollamaModels: [] });
    expect(body.meta.plannerModels.map((m) => m.id)).toEqual(expect.arrayContaining(['opus', 'sonnet', 'haiku', 'claude-opus-5-5']));
    expect(body.meta.plannerModels.filter((m) => m.id.includes('fable'))).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('correct horse');
  });

  it('saves a partial update', async () => {
    h = await startHarness();
    const api = await client(h);
    const res = await api.put('/api/settings', { 'budget.task_usd': 3.5, 'ui.theme': 'light' });
    expect(res.statusCode).toBe(200);
    expect(res.json().values).toMatchObject({ 'budget.task_usd': 3.5, 'ui.theme': 'light', 'budget.daily_usd': 5 });
    expect(h.ctx.settings.get('budget.task_usd')).toBe(3.5);
  });

  it('rejects unknown keys, wrong types and values out of range without saving any of them', async () => {
    h = await startHarness();
    const api = await client(h);
    const bad = [
      { 'budget.task_usd': 3, password: 'x' },
      { 'budget.task_usd': 'lots' },
      { 'sessions.auto_compact_window': 50_000 },
      { 'workers.max_per_plan': 0 },
      { 'planner.effort': 'max' },
      { 'planner.model': 'gpt-5' },
      { 'ollama.job_model': 'qwen3-coder:30b' },
    ];
    for (const payload of bad) {
      const res = await api.put('/api/settings', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'invalid_settings' } });
    }
    expect(h.ctx.settings.getAll()).toEqual(SETTINGS_DEFAULTS);
  });

  it('registers a pulled Ollama model in models.yaml when it is chosen', async () => {
    h = await startHarness({ ollama: { models: [QWEN] } });
    const api = await client(h);
    const res = await api.put('/api/settings', { 'ollama.job_model': 'ollama:qwen3-coder:30b' });
    expect(res.statusCode).toBe(200);
    const body = SettingsResponse.parse(res.json());
    expect(body.values['ollama.job_model']).toBe('ollama:qwen3-coder:30b');
    expect(body.meta.ollamaModels.map((m) => m.id)).toEqual(['ollama:qwen3-coder:30b']);
    const yaml = readFileSync(path.join(h.root, 'config', 'models.yaml'), 'utf8');
    expect(yaml).toContain('ollama:qwen3-coder:30b');
    expect(yaml).toContain('# first-run wizard');
    // Clearing it again is allowed.
    expect((await api.put('/api/settings', { 'ollama.job_model': null })).statusCode).toBe(200);
    // Never the Planner's model: whether a local model answers through StructuredOutput is not measured (DESIGN.md "Planner").
    const planner = await api.put('/api/settings', { 'planner.model': 'ollama:qwen3-coder:30b' });
    expect(planner.statusCode).toBe(400);
    expect(planner.json().error).toMatchObject({ code: 'invalid_settings', message: expect.stringContaining('not a Claude model') });
    expect(body.meta.plannerModels.map((m) => m.id)).not.toContain('ollama:qwen3-coder:30b');
  });

  it('refuses an Ollama model that is not pulled, or when Ollama is down', async () => {
    h = await startHarness({ ollama: { models: [QWEN] } });
    const api = await client(h);
    const missing = await api.put('/api/settings', { 'ollama.worker_model': 'ollama:llama3:8b' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.message).toContain('llama3:8b');
    h.ollama.version = null;
    const down = await api.put('/api/settings', { 'ollama.worker_model': 'ollama:qwen3-coder:30b' });
    expect(down.statusCode).toBe(502);
    expect(down.json()).toMatchObject({ error: { code: 'ollama_unreachable' } });
  });
});

describe('Ollama models API', () => {
  it('lists the models pulled in Ollama', async () => {
    h = await startHarness({ ollama: { models: [QWEN] } });
    const api = await client(h);
    const res = await api.get('/api/ollama/models');
    expect(res.json()).toEqual({
      models: [{ name: 'qwen3-coder:30b', sizeBytes: 18_556_000_000, parameterSize: '30.5B', family: 'qwen3moe', modifiedAt: null }],
    });
  });

  it('answers 502 when Ollama is down', async () => {
    h = await startHarness({ ollama: { version: null } });
    const api = await client(h);
    const res = await api.get('/api/ollama/models');
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'ollama_unreachable' } });
  });
});

describe('workspaces API', () => {
  it('answers 503 while the runner is offline', async () => {
    h = await startHarness();
    const api = await client(h);
    const res = await api.post('/api/workspaces', { name: 'demo' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'runner_offline' } });
    expect((await api.get('/api/workspaces')).json()).toEqual({ workspaces: [] });
  });

  it('has the runner create the folder, then records it once', async () => {
    h = await startHarness();
    const names: string[] = [];
    let first = true;
    await connectRunner(h, {
      workspaceCreate: (name) => {
        names.push(name);
        const created = first;
        first = false;
        return { name, path: `/workspaces/${name}`, created, gitInitialized: created };
      },
    });
    const api = await client(h);
    const created = await api.post('/api/workspaces', { name: 'demo' });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ workspace: { name: 'demo' }, created: true, gitInitialized: true });
    const again = await api.post('/api/workspaces', { name: 'demo' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ created: false });
    expect(names).toEqual(['demo', 'demo']);
    const list = (await api.get('/api/workspaces')).json() as { workspaces: { name: string }[] };
    expect(list.workspaces.map((w) => w.name)).toEqual(['demo']);
  });

  it('refuses names that could leave the workspaces folder before asking the runner', async () => {
    h = await startHarness();
    const runner = await connectRunner(h);
    const api = await client(h);
    for (const name of ['../etc', 'a/b', '.hidden', 'UPPER', '', 'x'.repeat(65)]) {
      const res = await api.post('/api/workspaces', { name });
      expect(res.statusCode, name).toBe(400);
    }
    expect(runner.authStatusCalls).toBe(0);
  });
});

describe('workspace scan API', () => {
  const SCAN = '/api/workspaces/demo/scan';
  const saved = () => h!.ctx.db.select().from(workspaces).get()!;
  const boot = async () => {
    h = await startHarness();
    h.ctx.db.insert(workspaces).values({ id: 'w1', name: 'demo', updatedAt: 1 }).run();
    return client(h);
  };

  it('returns what the runner found and keeps the hash, with a new date only when it changed', async () => {
    const api = await boot();
    const found = { files: ['CLAUDE.md', 'src/a.ts'], truncated: true, treeHash: 'one', claudeMd: 'Use tabs.', claudeMdTruncated: true };
    await connectRunner(h!, { workspaceScan: () => found });
    const res = await api.get(SCAN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'demo', ...found });
    expect(saved().treeHash).toBe('one');
    expect(saved().updatedAt).toBeGreaterThan(1);

    h!.ctx.db.update(workspaces).set({ updatedAt: 1 }).run();
    await api.get(SCAN);
    expect(saved().updatedAt).toBe(1);
    found.treeHash = 'two';
    await api.get(SCAN);
    expect(saved().treeHash).toBe('two');
    expect(saved().updatedAt).toBeGreaterThan(1);
  });

  it('says what is wrong: no login, no runner, no such workspace, no folder, a failed scan', async () => {
    const api = await boot();
    const problem = async (url = SCAN) => {
      const res = await api.get(url);
      return [res.statusCode, res.json<{ error: { code: string } }>().error.code];
    };
    expect((await h!.publicServer.inject({ method: 'GET', url: SCAN, headers: browser() })).statusCode).toBe(401);
    expect(await problem()).toEqual([503, 'runner_offline']);

    const asked: string[] = [];
    let error: Error = new RpcError(RPC_ERROR.INVALID_PARAMS, 'cwd is not a workspace folder');
    await connectRunner(h!, {
      workspaceScan: (name) => {
        asked.push(name);
        throw error;
      },
    });
    for (const name of ['other', '..%2Fdemo', 'DEMO']) expect(await problem(`/api/workspaces/${name}/scan`)).toEqual([404, 'workspace_not_found']);
    expect(asked).toEqual([]);
    expect(await problem()).toEqual([404, 'workspace_folder_missing']);
    error = new Error('disk failed');
    expect(await problem()).toEqual([502, 'runner_failed']);
    expect(saved()).toMatchObject({ treeHash: null, updatedAt: 1 });
  });
});

describe('tasks and usage (read side)', () => {
  it('lists no tasks and a 404 for an unknown one', async () => {
    h = await startHarness();
    const api = await client(h);
    expect((await api.get('/api/tasks')).json()).toEqual({ tasks: [] });
    expect((await api.get('/api/tasks/nope')).statusCode).toBe(404);
  });

  it('summarises usage for the rail meters by auth mode', async () => {
    h = await startHarness();
    const api = await client(h);
    expect((await api.get('/api/usage')).json()).toMatchObject({ authMode: 'subscription', planLimits: [], today: { costUsd: 0, capUsd: 5 } });
    await api.put('/api/settings', { 'claude.auth_mode': 'api_key', 'budget.daily_usd': 8 });
    expect((await api.get('/api/usage')).json()).toMatchObject({ authMode: 'api_key', today: { capUsd: 8 } });
  });
});
