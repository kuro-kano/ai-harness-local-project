import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALWAYS_DENIED, ALWAYS_DENIED_TOOLS, CLAUDE_CODE_TOOLS, SessionConfig, SessionConfigSnapshot } from '@harness/shared';
import type { AgentDefinition, AuthMode, SessionRole } from '@harness/shared';
import { parseAgent } from '../src/agents/parse.ts';
import { DEFAULT_AGENTS_DIR } from '../src/agents/seed.ts';
import { CLAUDE_MD_MAX_CHARS, HARNESS_PROMPT, buildSessionConfig, buildSnapshot, sessionMode, unexpectedTools } from '../src/sessions/config-builder.ts';
import type { CurrentValues, SnapshotInput } from '../src/sessions/config-builder.ts';

const GATEWAY = { url: 'http://app:3001', token: 'hst_1' };
const GATEWAY_ENV = { ANTHROPIC_BASE_URL: GATEWAY.url, ANTHROPIC_AUTH_TOKEN: GATEWAY.token };
const SUMMARIES = { type: 'adaptive', display: 'summarized' };
const COMPACT = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' };

function seeded(name: string): AgentDefinition {
  const { frontmatter, body } = parseAgent(name, readFileSync(path.join(DEFAULT_AGENTS_DIR, name, 'AGENT.md'), 'utf8'));
  return { ...frontmatter!, body };
}

const snapshotOf = (agent: AgentDefinition, role: SessionRole, input: Partial<SnapshotInput> = {}) =>
  // Parsed, so nothing the contract refuses (env, MCP definitions) can be in it.
  SessionConfigSnapshot.parse(
    buildSnapshot({ sessionId: 's1', agent, role, authMode: 'subscription', cwd: '/workspaces/demo', claudeMd: null, protocol: '', idleTimeoutMs: 600_000, ...input }),
  );
const start = (snapshot: SessionConfigSnapshot, current: Partial<CurrentValues> = {}) =>
  SessionConfig.parse(
    buildSessionConfig(snapshot, { authMode: 'subscription', gateway: GATEWAY, rules: [], mcpServers: {}, autoCompactWindow: 200_000, ...current }),
  );
const promptOf = (input: Partial<SnapshotInput>, agent = seeded('writer')) => snapshotOf(agent, 'main', input).systemPrompt;

describe('the seeded agents as SDK options', () => {
  const ASK = 'AskUserQuestion';
  const preset = { type: 'preset', preset: 'claude_code' };
  // Its AGENT.md writes the list out to add the todo tools, so a tool that an SDK upgrade adds to CLAUDE_CODE_TOOLS fails here.
  const coder = [...CLAUDE_CODE_TOOLS.filter((t) => !['WebSearch', 'WebFetch'].includes(t)), 'TaskCreate', 'TaskUpdate', 'TaskList'];
  const cases: [name: string, role: SessionRole, tools: unknown, allow: string[], deny: string[]][] = [
    ['orchestrator', 'main', ['Read', 'Glob', 'Grep', ASK], [], []],
    ['assistant', 'main', ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', ASK], ['WebSearch'], []],
    ['coder', 'main', coder, [], ['WebSearch', 'WebFetch']],
    ['coder', 'worker', coder.filter((t) => t !== ASK), [], ['WebSearch', 'WebFetch', ASK]],
    ['researcher', 'worker', ['WebSearch', 'WebFetch', 'Read', 'Write', 'Glob', 'Grep'], ['WebSearch', 'WebFetch', 'Edit(./**)'], [ASK]],
    ['reviewer', 'worker', ['Read', 'Glob', 'Grep', 'Bash'], [], [ASK]],
    ['writer', 'main', ['Read', 'Write', 'Edit', 'Glob', 'Grep', ASK], [], []],
    ['writer', 'worker', ['Read', 'Write', 'Edit', 'Glob', 'Grep'], [], [ASK]],
    ['local-helper', 'worker', ['Read', 'Write', 'Glob', 'Grep'], ['Edit(./**)'], ['WebSearch', ASK]],
  ];

  it.each(cases.flatMap((c) => (['subscription', 'api_key'] as const).map((mode) => [c[0], c[1], mode, c] as const)))(
    '%s as %s in %s mode',
    (name, role, authMode, [, , tools, allow, deny]) => {
      const agent = seeded(name);
      const local = name === 'local-helper';
      const config = start(snapshotOf(agent, role, { authMode }), { authMode });
      const auth = local || authMode === 'api_key' ? 'gateway' : 'plan';
      const { env, systemPrompt, ...options } = config;
      expect(options).toEqual({
        sessionId: 's1',
        auth,
        model: agent.model,
        ...(!local && { effort: agent.effort }),
        tools,
        allowedTools: [...allow, 'mcp__harness__*'],
        disallowedTools: [...deny, ...ALWAYS_DENIED],
        permissionMode: agent.permission_mode,
        maxTurns: agent.max_turns,
        cwd: '/workspaces/demo',
        mcpServers: {},
        harness: role,
        idleTimeoutMs: 600_000,
        ...(!local && { thinking: SUMMARIES }),
      });
      expect(systemPrompt).toEqual(name === 'coder' ? { ...preset, append: `${agent.body}\n\n${HARNESS_PROMPT}` } : `${agent.body}\n\n${HARNESS_PROMPT}`);
      expect('API_FORCE_IDLE_TIMEOUT' in env).toBe(local);
    },
  );
});

describe('file access of the seeded agents', () => {
  /** A file tool without a path inside the workspace: such a rule covers every file the runner can reach. */
  const unscoped = (rules: string[]) =>
    rules.filter((rule) => /^(Read|Write|Edit|NotebookEdit|Glob|Grep)\b/.test(rule) && (!/^\w+\(\.\/.+\)$/.test(rule) || rule.includes('..')));

  it('knows an unscoped rule', () => {
    const bad = ['Read', 'Write', 'Edit(**)', 'Read(//sessions/**)', 'Read(~/x)', 'Edit(./../**)', 'Glob', 'Grep'];
    expect(unscoped([...bad, 'Edit(./**)', 'Read(./docs/**)', 'WebFetch', 'Bash(git diff *)'])).toEqual(bad);
  });

  // Every mode, not only dontAsk: the rule is as wide in the others.
  it.each(readdirSync(DEFAULT_AGENTS_DIR))('%s has no unscoped file tool in allow', (name) => {
    const agent = seeded(name);
    expect(unscoped(start(snapshotOf(agent, agent.role === 'worker' ? 'worker' : 'main')).allowedTools)).toEqual([]);
  });
});

describe('env', () => {
  const claude = seeded('coder');
  const ollama: AgentDefinition = { ...seeded('local-helper'), model: 'ollama:qwen3:4b' };
  const envOf = (agent: AgentDefinition, authMode: AuthMode) => start(snapshotOf(agent, 'worker'), { authMode }).env;

  it('Claude in subscription mode gets no gateway variables', () => {
    expect(envOf(claude, 'subscription')).toEqual(COMPACT);
  });

  it('Claude in api_key mode gets the gateway, and keeps the idle timeout of Claude Code', () => {
    expect(envOf(claude, 'api_key')).toEqual({ ...COMPACT, ...GATEWAY_ENV });
  });

  it.each(['subscription', 'api_key'] as const)('Ollama in %s mode gets the gateway, its model and no idle timeout', (authMode) => {
    expect(envOf(ollama, authMode)).toEqual({
      ...COMPACT,
      ...GATEWAY_ENV,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3:4b',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'qwen3:4b',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen3:4b',
      API_FORCE_IDLE_TIMEOUT: '0',
    });
  });

  it('refuses to build a gateway session without its token', () => {
    expect(() => start(snapshotOf(claude, 'main'), { authMode: 'api_key', gateway: undefined })).toThrow('session token');
  });
});

describe('option rules', () => {
  it('Ollama never gets WebSearch or an effort, from a list or from claude_code', () => {
    const local = { ...seeded('coder'), model: 'ollama:qwen3:4b', deny: [] };
    const list = snapshotOf({ ...local, tools: ['Read', 'WebSearch', 'WebFetch'] }, 'main');
    expect(list.tools).toEqual(['Read', 'WebFetch', 'AskUserQuestion']);
    expect(list).not.toHaveProperty('effort');
    expect(snapshotOf(local, 'main').tools).not.toContain('WebSearch');
    expect(snapshotOf(local, 'main').disallowedTools).toContain('WebSearch');
  });

  it('claude_code is a list of names without the always-denied tools', () => {
    const { tools } = snapshotOf(seeded('coder'), 'main');
    expect(tools).toEqual(expect.arrayContaining(['Bash', 'Read', 'Edit', 'Write']));
    expect(tools.filter((t) => (ALWAYS_DENIED_TOOLS as readonly string[]).includes(t))).toEqual([]);
    expect(snapshotOf({ ...seeded('writer'), tools: ['Read', 'Agent'] }, 'main').tools).toEqual(['Read', 'AskUserQuestion']);
  });

  it('finds the tools a session should not have', () => {
    const snapshot = snapshotOf({ ...seeded('coder'), mcp: ['files'] }, 'main');
    const fine = ['Bash', 'Read', 'mcp__files__read', 'mcp__harness__spawn_worker'];
    expect(unexpectedTools(snapshot, fine)).toEqual([]);
    // New, always denied under its old name, denied by the agent, and from a server app did not send.
    expect(unexpectedTools(snapshot, [...fine, 'Teleport', 'Task', 'WebFetch', 'mcp__claude_ai_Gmail__send'])).toEqual(['Teleport', 'Agent', 'WebFetch', 'mcp__claude_ai_Gmail__send']);
  });

  it('never pre-approves AskUserQuestion, whoever asks for it', () => {
    const agent = { ...seeded('writer'), allow: ['AskUserQuestion', 'AskUserQuestion(*)', 'Read'] };
    const config = start(snapshotOf(agent, 'main'), { rules: [{ rule: 'AskUserQuestion', decision: 'allow' }] });
    expect(config.allowedTools).toEqual(['Read', 'mcp__harness__*']);
  });

  it('merges the current permission rules on every start, and keeps them out of the snapshot', () => {
    const snapshot = snapshotOf(seeded('coder'), 'main');
    const rules = [
      { rule: 'Bash(npm init -y)', decision: 'allow' },
      { rule: 'Bash(git push *)', decision: 'deny' },
      { rule: 'Agent', decision: 'deny' },
    ] as const;
    const config = start(snapshot, { rules });
    expect(config.allowedTools).toEqual(['mcp__harness__*', 'Bash(npm init -y)']);
    expect(config.disallowedTools).toEqual([...snapshot.disallowedTools, 'Bash(git push *)']);
    expect(JSON.stringify(snapshot)).not.toContain('npm init');
  });

  it('a resume takes auth and MCP definitions from now and everything else from the snapshot', () => {
    const snapshot = snapshotOf({ ...seeded('coder'), mcp: ['files'] }, 'main', { authMode: 'subscription' });
    expect(snapshot).toMatchObject({ auth: 'plan', mcp: ['files'] });
    const files = { command: 'mcp-files', env: { TOKEN: 'secret' } };
    const { mcp: _mcp, ...kept } = snapshot;
    expect(start(snapshot, { authMode: 'api_key', mcpServers: { files }, resume: 'sdk-1' })).toEqual({
      ...kept,
      auth: 'gateway',
      env: { ...COMPACT, ...GATEWAY_ENV },
      mcpServers: { files },
      resume: 'sdk-1',
      thinking: SUMMARIES,
    });
  });

  it('asks for summaries of the thinking on every start of a Claude session, and not for Ollama or the Planner', () => {
    const snapshot = snapshotOf(seeded('coder'), 'main');
    expect(snapshot).not.toHaveProperty('thinking');
    expect(start(snapshot).thinking).toEqual(SUMMARIES);
    expect(start(snapshotOf({ ...seeded('coder'), model: 'ollama:qwen3:4b' }, 'main'))).not.toHaveProperty('thinking');
    expect(start({ ...snapshot, outputFormat: { type: 'json_schema', schema: {} } })).not.toHaveProperty('thinking');
  });
});

describe('auto-accept', () => {
  it('runs a Claude session in auto, whoever the agent is, and changes nothing else; off, the agent has its own mode', () => {
    for (const name of ['coder', 'researcher', 'reviewer']) {
      const agent = seeded(name);
      const snapshot = snapshotOf(agent, 'main');
      expect(snapshot.permissionMode).toBe(agent.permission_mode);
      for (const authMode of ['subscription', 'api_key'] as const) {
        const off = start(snapshot, { authMode });
        expect(off.permissionMode).toBe(agent.permission_mode);
        expect(start(snapshot, { authMode, autoAccept: true })).toEqual({ ...off, permissionMode: 'auto' });
      }
    }
  });

  it('never on Ollama', () => {
    const snapshot = snapshotOf(seeded('local-helper'), 'worker');
    expect(start(snapshot, { autoAccept: true }).permissionMode).toBe('dontAsk');
    expect(sessionMode(snapshot, true)).toBe('dontAsk');
  });
});

describe('system prompt', () => {
  const body = seeded('writer').body;

  it('is the agent, then CLAUDE.md, then the Harness text of DESIGN.md, then the protocol', () => {
    expect(readFileSync(new URL('../../../docs/DESIGN.md', import.meta.url), 'utf8')).toContain(`\n${HARNESS_PROMPT}\n`);
    const text = `${body}\n\n# Workspace instructions (CLAUDE.md)\n\nUse tabs.\n\n${HARNESS_PROMPT}\n\n## Harness protocol`;
    const input = { claudeMd: '\nUse tabs.\n', protocol: '## Harness protocol\n' };
    expect(promptOf(input)).toBe(text);
    expect(promptOf(input, { ...seeded('writer'), system_prompt: 'claude_code' })).toEqual({ type: 'preset', preset: 'claude_code', append: text });
  });

  it.each([null, '', ' \n'])('leaves CLAUDE.md out when it is %j', (claudeMd) => {
    expect(promptOf({ claudeMd })).toBe(`${body}\n\n${HARNESS_PROMPT}`);
  });

  it('cuts CLAUDE.md at 8,000 characters and says so', () => {
    const exact = 'x'.repeat(CLAUDE_MD_MAX_CHARS);
    expect(promptOf({ claudeMd: exact })).toBe(`${body}\n\n# Workspace instructions (CLAUDE.md)\n\n${exact}\n\n${HARNESS_PROMPT}`);
    const cut = promptOf({ claudeMd: `${exact}y` }) as string;
    expect(cut).toContain(`${exact}\n\n[CLAUDE.md is longer than this.`);
    expect(cut).not.toContain('xy');
    // An emoji across the limit is dropped, not split.
    const emoji = promptOf({ claudeMd: `${exact.slice(1)}😀 and more` }) as string;
    expect(emoji.isWellFormed()).toBe(true);
    expect(emoji).not.toContain('😀');
  });
});
