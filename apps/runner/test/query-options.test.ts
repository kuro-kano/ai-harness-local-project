import { describe, expect, it } from 'vitest';
import { ALWAYS_DENIED } from '@harness/shared';
import type { SessionConfig } from '@harness/shared';
import { buildQueryOptions, hostContainment } from '../src/query-options.ts';
import { sessionConfig } from './fake-query.ts';

/** Everything a runner could hold, wanted or not. */
const RUNNER_ENV = {
  PATH: '/usr/bin',
  CLAUDE_CONFIG_DIR: '/sessions',
  // In the environment only by mistake: plan sessions get their token from `oauthToken`.
  CLAUDE_CODE_OAUTH_TOKEN: 'stray',
  CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '9',
  RUNNER_SECRET: 'secret',
  APP_INTERNAL_URL: 'ws://app:3001/internal',
  ANTHROPIC_API_KEY: 'sk-ant-real',
  ANTHROPIC_BASE_URL: 'http://stray',
  ANTHROPIC_AUTH_TOKEN: 'stray',
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
};
const GATEWAY = { ANTHROPIC_BASE_URL: 'http://app:3001', ANTHROPIC_AUTH_TOKEN: 'hst_1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' };
/** In every session: a folder of its own (the test config is for session s1), no memory, the event that says when a turn is over, and no background commands. */
const ALWAYS = { CLAUDE_CONFIG_DIR: '/sessions/s1', CLAUDE_CODE_TMPDIR: '/sessions/s1/tmp', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
const build = (overrides: Partial<SessionConfig>) =>
  buildQueryOptions(sessionConfig(overrides), { env: RUNNER_ENV, executable: '/bin/claude', sessionsDir: '/sessions', oauthToken: 'plan-token' });

describe('buildQueryOptions', () => {
  it('passes the config through and adds the fixed options', () => {
    const systemPrompt = { type: 'preset', preset: 'claude_code', append: 'x' } as const;
    const mcpServers = { files: { command: 'mcp-files' } };
    expect(
      build({ effort: 'high', thinking: { type: 'adaptive', display: 'summarized' }, tools: ['Read'], allowedTools: ['Read'], permissionMode: 'dontAsk', maxTurns: 7, systemPrompt, mcpServers, resume: 'sdk-1' }),
    ).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'high',
      thinking: { type: 'adaptive', display: 'summarized' },
      tools: ['Read'],
      allowedTools: ['Read'],
      permissionMode: 'dontAsk',
      maxTurns: 7,
      cwd: '/workspaces/demo',
      systemPrompt,
      mcpServers,
      resume: 'sdk-1',
      title: 's1',
      settingSources: [],
      strictMcpConfig: true,
      includePartialMessages: true,
      pathToClaudeCodeExecutable: '/bin/claude',
    });
  });

  it('leaves out effort, thinking, maxTurns, resume and outputFormat when the config has none', () => {
    const options = build({});
    for (const key of ['effort', 'thinking', 'maxTurns', 'resume', 'outputFormat']) expect(options).not.toHaveProperty(key);
  });

  it('passes the output format of the Planner on unchanged', () => {
    const outputFormat = { type: 'json_schema', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } } as const;
    expect(build({ tools: [], outputFormat }).outputFormat).toEqual(outputFormat);
  });

  it('always denies the tools that leave the harness and /proc, once each', () => {
    const { disallowedTools } = build({ disallowedTools: ['Agent', 'Bash(git push *)'] });
    expect(disallowedTools).toEqual(['Agent', 'Bash(git push *)', ...ALWAYS_DENIED.filter((t) => t !== 'Agent')]);
    expect(disallowedTools).toContain('Read(//proc/**)');
  });

  const verdict = async (config: Partial<SessionConfig>, file_path: string) => {
    const input = { hook_event_name: 'PreToolUse', session_id: 's', transcript_path: 't', cwd: '/workspaces/demo', tool_name: 'Read', tool_input: { file_path }, tool_use_id: 'u' } as const;
    return build(config).hooks!.PreToolUse![0]!.hooks[0]!(input, 'u', { signal: new AbortController().signal });
  };
  const DENIED = { hookSpecificOutput: { permissionDecision: 'deny' } };

  it("every session has the hook that closes other sessions' folders, the Planner too", async () => {
    for (const config of [{}, { sessionId: 'planner-t1', tools: [] }, { permissionMode: 'auto' } as const]) {
      const hooks = build(config).hooks?.PreToolUse;
      expect(hooks).toHaveLength(1);
      // No matcher: it sees the calls of every tool.
      expect(hooks![0]).toEqual({ hooks: [expect.any(Function)] });
      expect(await verdict(config, '/sessions/other/a')).toMatchObject(DENIED);
    }
  });

  it('a session reaches only its own workspace with file tools, in every mode, on Claude and on Ollama', async () => {
    const local = { auth: 'gateway', model: 'ollama:m', env: GATEWAY } as const;
    const modes = ['default', 'acceptEdits', 'dontAsk'] as const;
    for (const config of [...modes.map((permissionMode) => ({ permissionMode })), { permissionMode: 'auto' } as const, ...modes.map((permissionMode) => ({ ...local, permissionMode }))]) {
      const what = JSON.stringify(config);
      expect(await verdict(config, '/workspaces/other/a'), what).toMatchObject(DENIED);
      expect(await verdict(config, '/sessions/other/a'), what).toMatchObject(DENIED);
      expect(await verdict(config, '/workspaces/demo/a'), what).toEqual({});
      expect(await verdict(config, '/sessions/s1/plans/p.md'), what).toEqual({});
    }
  });

  it("tells the check of auto mode about the shared container, next to Claude Code's own entries and nothing else", () => {
    for (const permissionMode of ['default', 'auto'] as const) {
      const { settings, settingsDelivery } = build({ permissionMode });
      expect(settingsDelivery).toBe('argv');
      expect(settings).toEqual({ autoMode: { environment: ['$defaults', hostContainment('/workspaces/demo', '/sessions', 's1')] } });
    }
    const entry = hostContainment('/workspaces/demo', '/sessions', 's1');
    expect(entry).toMatch(/^\*\*Host containment\*\*: .*one Docker container/);
    for (const folder of ['/workspaces/demo,', '/sessions/s1.', 'under /workspaces ', 'under /sessions ']) expect(entry).toContain(folder);
    // No auto mode there.
    expect(build({ auth: 'gateway', model: 'ollama:m', env: GATEWAY })).not.toHaveProperty('settings');
  });

  it('plan: the environment has no token and nothing that would replace it', () => {
    // Even when app sends gateway variables by mistake.
    const options = build({ auth: 'plan', env: GATEWAY });
    expect(options.env).toEqual({ ...ALWAYS, PATH: '/usr/bin', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' });
    expect(JSON.stringify(options)).not.toContain('plan-token');
  });

  it('only plan sessions are started with the token', () => {
    expect(build({ auth: 'plan' })).toHaveProperty('spawnClaudeCodeProcess');
    expect(build({ auth: 'gateway', env: GATEWAY })).not.toHaveProperty('spawnClaudeCodeProcess');
    expect(buildQueryOptions(sessionConfig(), { env: {}, executable: '/bin/claude', sessionsDir: '/sessions' })).not.toHaveProperty('spawnClaudeCodeProcess');
  });

  it("gateway: uses app's URL and token, without the plan token", () => {
    expect(build({ auth: 'gateway', env: GATEWAY }).env).toEqual({ ...ALWAYS, PATH: '/usr/bin', ...GATEWAY });
  });

  it('ollama: also passes the three model variables and the idle timeout', () => {
    const models = {
      API_FORCE_IDLE_TIMEOUT: '0',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'm',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'm',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'm',
    };
    expect(build({ auth: 'gateway', model: 'ollama:m', env: { ...GATEWAY, ...models } }).env).toMatchObject({ ...GATEWAY, ...models });
  });

  it('config.env cannot bring back a variable that is never allowed', () => {
    const env = build({ env: { ANTHROPIC_API_KEY: 'x', RUNNER_SECRET: 'x', APP_INTERNAL_URL: 'x', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', CLAUDE_CODE_OAUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '9' } }).env;
    expect(Object.keys(env!).sort()).toEqual([...Object.keys(ALWAYS), 'PATH'].sort());
  });

  it('config.env cannot move a session to another folder, turn memory on or the state events off', () => {
    expect(build({ env: { CLAUDE_CONFIG_DIR: '/sessions/other', CLAUDE_CODE_TMPDIR: '/tmp', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '0', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' } }).env).toMatchObject(ALWAYS);
  });

  it.each(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'])("gateway: refuses to start without app's %s", (name) => {
    expect(() => build({ auth: 'gateway', env: { ...GATEWAY, [name]: '' } })).toThrow(name);
  });
});
