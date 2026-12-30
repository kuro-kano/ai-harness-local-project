import { describe, expect, it } from 'vitest';
import {
  ALWAYS_DENIED_TOOLS,
  AgentFrontmatter,
  DEFAULT_SESSION_BUDGET_USD,
  ModelsFile,
  PermissionMode,
  PlannerState,
  SETTINGS_DEFAULTS,
  SessionConfig,
  SessionConfigSnapshot,
  SettingsPatch,
  SettingsSchema,
  WorkspaceName,
  WsEvent,
  plannerLamp,
  sessionLamp,
  taskLamp,
} from '../src/index.ts';
import type { TaskLine } from '../src/index.ts';

describe('AgentFrontmatter', () => {
  const researcher = {
    name: 'researcher',
    description: 'Researches a topic on the web and reports findings with sources.',
    role: 'worker',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    system_prompt: 'custom',
    tools: ['WebSearch', 'WebFetch', 'Read', 'Write', 'Glob', 'Grep'],
    allow: ['WebSearch', 'WebFetch', 'Edit(./**)'],
    deny: [],
    permission_mode: 'dontAsk',
    mcp: [],
    max_turns: 40,
    budget_usd: 0.5,
  };

  it('parses the DESIGN.md example', () => {
    expect(AgentFrontmatter.parse(researcher)).toEqual(researcher);
  });

  it('accepts tools: claude_code and fills list defaults', () => {
    const { allow: _a, deny: _d, mcp: _m, ...rest } = researcher;
    const parsed = AgentFrontmatter.parse({ ...rest, tools: 'claude_code' });
    expect(parsed.tools).toBe('claude_code');
    expect(AgentFrontmatter.safeParse({ ...rest, tools: ['default'] }).error?.issues[0]?.message).toContain('default');
    expect(parsed.allow).toEqual([]);
  });

  it('gives an agent without budget_usd $5, and no default cap is below that', () => {
    const { budget_usd: _b, ...noBudget } = researcher;
    expect(AgentFrontmatter.parse(noBudget).budget_usd).toBe(5);
    expect(SETTINGS_DEFAULTS['budget.task_usd']).toBeGreaterThanOrEqual(DEFAULT_SESSION_BUDGET_USD);
    expect(SETTINGS_DEFAULTS['budget.daily_usd']).toBeGreaterThanOrEqual(DEFAULT_SESSION_BUDGET_USD);
  });

  it('requires effort for Claude and forbids it for Ollama', () => {
    const { effort: _e, ...noEffort } = researcher;
    expect(AgentFrontmatter.safeParse(noEffort).success).toBe(false);
    expect(AgentFrontmatter.safeParse({ ...researcher, model: 'ollama:qwen3:8b' }).success).toBe(false);
    expect(AgentFrontmatter.safeParse({ ...noEffort, model: 'ollama:qwen3:8b' }).success).toBe(true);
  });

  it('rejects unknown keys and bad names', () => {
    expect(AgentFrontmatter.safeParse({ ...researcher, color: 'red' }).success).toBe(false);
    expect(AgentFrontmatter.safeParse({ ...researcher, name: 'Bad Name' }).success).toBe(false);
  });
});

describe('settings', () => {
  it('defaults match the schema', () => {
    expect(SettingsSchema.parse(SETTINGS_DEFAULTS)).toEqual(SETTINGS_DEFAULTS);
  });

  it('seeds the values from DESIGN.md "Defaults & configuration"', () => {
    expect(SETTINGS_DEFAULTS).toMatchObject({
      'claude.auth_mode': 'subscription',
      'planner.model': 'claude-opus-5-5',
      'planner.effort': 'xhigh',
      'planner.skip_by_default': false,
      'budget.task_usd': 5,
      'budget.daily_usd': 5,
      'limits.five_hour_pause_pct': 85,
      'limits.auto_resume': true,
      'workers.max_per_plan': 5,
      'sessions.max_concurrent': 3,
      'sessions.auto_compact_window': 200_000,
      'sessions.idle_close_minutes': 10,
      'ollama.worker_model': null,
      'ollama.fallback_enabled': true,
      'ui.theme': 'system',
    });
  });

  it('patches are partial, strict and validated', () => {
    expect(SettingsPatch.parse({ 'ui.theme': 'dark' })).toEqual({ 'ui.theme': 'dark' });
    expect(SettingsPatch.safeParse({ 'ui.color': 'red' }).success).toBe(false);
    expect(SettingsPatch.safeParse({ 'sessions.auto_compact_window': 50_000 }).success).toBe(false);
  });
});

describe('ModelsFile', () => {
  it('enforces the ollama: prefix and unique ids', () => {
    const price = { input: 0, output: 0 };
    expect(
      ModelsFile.safeParse({ models: [{ id: 'qwen3', provider: 'ollama', context: 65536, price }], web_search_per_1000: 10 })
        .success,
    ).toBe(false);
    const dup = { id: 'ollama:qwen3', provider: 'ollama', context: 65536, price };
    expect(ModelsFile.safeParse({ models: [dup, dup], web_search_per_1000: 10 }).success).toBe(false);
    const ok = ModelsFile.parse({ models: [dup], web_search_per_1000: 10 });
    expect(ok.models[0]?.price.cache_read).toBe(0);
  });
});

describe('SessionConfig', () => {
  const config = {
    sessionId: 's1',
    auth: 'plan',
    model: 'claude-sonnet-5-5',
    effort: 'high',
    tools: ['Read', 'Bash'],
    allowedTools: ['Read'],
    disallowedTools: [...ALWAYS_DENIED_TOOLS],
    permissionMode: 'acceptEdits',
    maxTurns: 40,
    cwd: '/workspaces/api',
    systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Harness protocol' },
    mcpServers: { fs: { command: 'mcp-fs', args: ['--root', '/workspaces'], env: { FS_TOKEN: 'secret' } } },
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' },
    idleTimeoutMs: 600_000,
  };

  it('uses the SDK option names', () => {
    expect(SessionConfig.parse(config)).toEqual(config);
    expect(SessionConfig.safeParse({ ...config, permissionMode: 'bypassPermissions' }).success).toBe(false);
  });

  it('a session may run in auto, but neither an agent nor the stored snapshot names it', () => {
    expect(SessionConfig.parse({ ...config, permissionMode: 'auto' }).permissionMode).toBe('auto');
    for (const mode of ['auto', 'bypassPermissions', 'plan']) expect(PermissionMode.safeParse(mode).success, mode).toBe(false);
    const { env: _env, mcpServers: _servers, ...rest } = config;
    expect(SessionConfigSnapshot.parse({ ...rest, mcp: [] }).permissionMode).toBe('acceptEdits');
    expect(SessionConfigSnapshot.safeParse({ ...rest, mcp: [], permissionMode: 'auto' }).success).toBe(false);
  });

  it('names the role whose harness tools the session gets, also in the stored snapshot; older ones have none', () => {
    const { env: _env, mcpServers: _servers, ...rest } = config;
    const snapshot = { ...rest, mcp: [] };
    for (const harness of ['main', 'worker'] as const) {
      expect(SessionConfig.parse({ ...config, harness }).harness).toBe(harness);
      expect(SessionConfigSnapshot.parse({ ...snapshot, harness }).harness).toBe(harness);
    }
    expect(SessionConfigSnapshot.parse(snapshot)).not.toHaveProperty('harness');
    expect(SessionConfig.safeParse({ ...config, harness: 'planner' }).success).toBe(false);
  });

  it('takes tools by name only: neither the preset nor "default", which is the preset too', () => {
    for (const tools of [{ type: 'preset', preset: 'claude_code' }, ['default'], ['Read', 'Default']]) {
      expect(SessionConfig.safeParse({ ...config, tools }).success).toBe(false);
    }
  });

  it('takes only a session id that stays one folder name', () => {
    expect(SessionConfig.safeParse({ ...config, sessionId: '019b0000-0000-7000-8000-000000000001' }).success).toBe(true);
    for (const sessionId of ['', '.', '..', '../x', 'a/b', '/etc', 'a b']) expect(SessionConfig.safeParse({ ...config, sessionId }).success, sessionId).toBe(false);
  });

  it('takes a JSON schema for structured output, without a $schema that Claude Code would refuse', () => {
    const outputFormat = { type: 'json_schema', schema: { type: 'object', properties: {}, required: [], additionalProperties: false } };
    expect(SessionConfig.parse({ ...config, outputFormat })).toEqual({ ...config, outputFormat });
    const draft = { ...outputFormat, schema: { ...outputFormat.schema, $schema: 'https://json-schema.org/draft/2020-12/schema' } };
    expect(SessionConfig.safeParse({ ...config, outputFormat: draft }).success).toBe(false);
    expect(SessionConfig.safeParse({ ...config, outputFormat: { ...outputFormat, type: 'text' } }).success).toBe(false);
  });

  it('requires how the session authenticates', () => {
    expect(SessionConfig.safeParse({ ...config, auth: undefined }).success).toBe(false);
    expect(SessionConfig.safeParse({ ...config, auth: 'api_key' }).success).toBe(false);
  });

  it('has a snapshot that refuses env and MCP definitions, which can hold tokens', () => {
    const { env, mcpServers, ...rest } = config;
    const snapshot = { ...rest, mcp: ['fs'] };
    expect(SessionConfigSnapshot.parse(snapshot)).toEqual(snapshot);
    expect(SessionConfigSnapshot.safeParse({ ...snapshot, env }).success).toBe(false);
    expect(SessionConfigSnapshot.safeParse({ ...snapshot, mcpServers }).success).toBe(false);
  });
});

describe('WorkspaceName', () => {
  it.each(['api-server', 'notes', 'a', 'soar_lab.v2'])('accepts %s', (name) => {
    expect(WorkspaceName.safeParse(name).success).toBe(true);
  });
  it.each(['', '..', '../etc', 'a/b', '.harness', 'Api', 'x'.repeat(65), 'a b'])('rejects %j', (name) => {
    expect(WorkspaceName.safeParse(name).success).toBe(false);
  });
});

describe('WsEvent', () => {
  it('discriminates on type', () => {
    expect(WsEvent.parse({ type: 'task.updated', taskId: 't1' })).toEqual({ type: 'task.updated', taskId: 't1' });
    expect(WsEvent.safeParse({ type: 'task.deleted', taskId: 't1' }).success).toBe(false);
  });
});

describe('lamps', () => {
  it('maps session statuses as in DESIGN.md', () => {
    expect(sessionLamp('waiting')).toBe('need');
    expect(sessionLamp('running')).toBe('run');
    expect(sessionLamp('idle')).toBe('run');
    expect(sessionLamp('interrupted')).toBe('hold');
    expect(sessionLamp('limited')).toBe('hold');
    expect(sessionLamp('error')).toBe('err');
    expect(sessionLamp('queued')).toBe('queue');
    expect(sessionLamp('done')).toBe('done');
  });

  const NOTHING: TaskLine = { kind: 'status' };

  it('maps task statuses, a planning task by its Planner', () => {
    expect(taskLamp('planning', 'waiting', NOTHING)).toBe('need');
    expect(taskLamp('planning', 'drafting', NOTHING)).toBe('run');
    expect(taskLamp('planning', 'stopped', NOTHING)).toBe('hold');
    expect(taskLamp('planning', 'failed', NOTHING)).toBe('err');
    expect(taskLamp('waiting', 'skipped', { kind: 'needs', key: 'w1', card: 'tool', more: 0 })).toBe('need');
    expect(taskLamp('running', 'approved', { kind: 'working', count: 1 })).toBe('run');
    expect(taskLamp('running', 'approved', { kind: 'queued' })).toBe('run');
    expect(taskLamp('idle', 'skipped', { kind: 'idle' })).toBe('run');
    expect(taskLamp('done', 'approved', NOTHING)).toBe('done');
    expect(taskLamp('cancelled', 'cancelled', NOTHING)).toBe('done');
  });

  it('maps Planner states as in DESIGN.md', () => {
    expect(PlannerState.options.map((state) => [state, plannerLamp(state)])).toEqual([
      ['drafting', 'run'],
      ['waiting', 'need'],
      ['stopped', 'hold'],
      ['failed', 'err'],
      ['approved', 'done'],
      ['cancelled', 'done'],
      ['skipped', 'done'],
    ]);
  });

  it('follows main, and is amber for a worker only when nothing goes on', () => {
    const lamp = (line: TaskLine) => taskLamp('running', 'approved', line);
    expect(lamp({ kind: 'error', goesOn: false })).toBe('err');
    expect(lamp({ kind: 'error', goesOn: true })).toBe('run');
    expect(lamp({ kind: 'interrupted', keys: ['main'] })).toBe('hold');
    expect(lamp({ kind: 'interrupted', keys: ['w1'] })).toBe('hold');
    expect(lamp({ kind: 'held', keys: ['w1', 'w2'] })).toBe('hold');
    // Main at the limit is amber whatever the workers do, a worker only when nothing else goes on.
    expect(lamp({ kind: 'limit', key: 'main', resetsAt: null, goesOn: true })).toBe('hold');
    expect(lamp({ kind: 'limit', key: 'main', resetsAt: null, goesOn: false })).toBe('hold');
    expect(lamp({ kind: 'limit', key: 'w1', resetsAt: 5, goesOn: false })).toBe('hold');
    expect(lamp({ kind: 'limit', key: 'w1', resetsAt: 5, goesOn: true })).toBe('run');
  });
});
