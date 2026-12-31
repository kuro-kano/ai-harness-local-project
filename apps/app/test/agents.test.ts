import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentDetail, AgentsResponse, ValidateAgentResponse } from '@harness/shared';
import { parseAgent } from '../src/agents/parse.ts';
import { LOCAL_MODEL_PLACEHOLDER, seedAgents } from '../src/agents/seed.ts';
import { FolderWatcher } from '../src/agents/watcher.ts';
import { McpService } from '../src/services/mcp.ts';
import { browser, login, silentLogger, startHarness, tempDir, waitUntil } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

const SEEDED = ['assistant', 'coder', 'local-helper', 'orchestrator', 'researcher', 'reviewer', 'writer'];

const FIELDS = {
  name: 'tester',
  description: 'Tests things.',
  role: 'both',
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  system_prompt: 'custom',
  tools: '[Read]',
  permission_mode: 'default',
  budget_usd: '0.50',
};
/** An AGENT.md with some fields changed; null leaves one out. Line 2 is `name`, line 3 `description` and so on. */
function agentMd(changes: Record<string, string | null> = {}, body = '# Role\nYou test.'): string {
  const fields = Object.entries({ ...FIELDS, ...changes }).filter(([, value]) => value !== null);
  return `---\n${fields.map(([key, value]) => `${key}: ${value}`).join('\n')}\n---\n${body}\n`;
}
const errorsOf = (content: string, folder = 'tester') => parseAgent(folder, content).errors.map((e) => [e.line, e.message]);

describe('parseAgent', () => {
  it('reads the fields, fills the defaults and keeps the body', () => {
    const { frontmatter, body, errors } = parseAgent('tester', agentMd({}, '# Role\nYou test.\n\n---\n\nA rule in the body.'));
    expect(errors).toEqual([]);
    expect(frontmatter).toMatchObject({ name: 'tester', tools: ['Read'], allow: [], deny: [], mcp: [], budget_usd: 0.5 });
    expect(body).toBe('# Role\nYou test.\n\n---\n\nA rule in the body.');
  });

  it('accepts Windows line endings and a byte order mark', () => {
    const { frontmatter, body, errors } = parseAgent('tester', `\uFEFF${agentMd().replaceAll('\n', '\r\n')}`);
    expect(errors).toEqual([]);
    expect(frontmatter?.budget_usd).toBe(0.5);
    expect(body).toBe('# Role\r\nYou test.');
  });

  it('points at the line of each invalid field', () => {
    expect(errorsOf(agentMd({ role: 'boss', tools: 'everything', colour: 'red', budget_usd: '-1' }))).toEqual([
      [4, expect.stringMatching(/^role: /)],
      [8, 'tools: must be claude_code or a list of tool names without "default"'],
      [10, expect.stringMatching(/^budget_usd: /)],
      [11, 'colour: unknown field.'],
    ]);
    expect(errorsOf(agentMd({ allow: '\n  - WebFetch\n  - 7' }))).toEqual([[13, expect.stringMatching(/^allow\.1: /)]]);
  });

  it('refuses a file tool without a path in allow, and not in deny', () => {
    expect(errorsOf(agentMd({ allow: '\n  - Edit(./**)\n  - Read' }))).toEqual([[13, expect.stringMatching(/^allow\.1: a file tool needs a path/)]]);
    expect(errorsOf(agentMd({ deny: '[Read, Write]' }))).toEqual([]);
  });

  it('names missing fields', () => {
    expect(errorsOf(agentMd({ model: null }))).toEqual([[null, 'model: missing.']]);
    expect(errorsOf(agentMd({ effort: null }))).toEqual([[null, 'effort: effort is required for Claude models']]);
  });

  it('refuses a name that is not its folder, and an empty body', () => {
    expect(errorsOf(agentMd(), 'other')).toEqual([[2, expect.stringContaining('"other"')]]);
    expect(errorsOf(agentMd({}, ' \n'))).toEqual([[null, expect.stringContaining('no instructions')]]);
  });

  it.each([
    ['', 1, 'must start with front matter'],
    ['# Just text', 1, 'must start with front matter'],
    ['---\nname: tester\n', 1, 'no closing'],
    ['---\n# only a comment\n---\nBody', 1, 'empty'],
    ['---\n- a\n- b\n---\nBody', 1, 'must be a list of "field: value" lines'],
    ['---\nname: tester\nrole: [main\n---\nBody', 3, 'Invalid YAML'],
    ['---\nname: tester\nname: again\n---\nBody', 3, 'Invalid YAML'],
    ['---\nname: !!js/function "x"\n---\nBody', 2, 'Invalid YAML'],
  ])('reports broken front matter: %j', (content, line, message) => {
    const parsed = parseAgent('tester', content);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.errors[0]).toMatchObject({ severity: 'error', message: expect.stringContaining(message) });
    // An unclosed list is only noticed where the block ends.
    expect(parsed.errors[0]!.line).toBeGreaterThanOrEqual(line);
  });

  it.each(['js', 'javascript', ' JS ', 'json', 'coffee', 'constructor', '__proto__'])('never runs or reads "---%s" front matter', (language) => {
    const global = globalThis as { agentCodeRan?: boolean };
    const parsed = parseAgent('tester', `---${language}\n(globalThis.agentCodeRan = true, {})\n---\nBody`);
    expect(global.agentCodeRan).toBeUndefined();
    expect(parsed.errors).toEqual([{ severity: 'error', message: 'Only YAML front matter is accepted.', line: 1 }]);
  });
});

describe('McpService', () => {
  let dir: ReturnType<typeof tempDir>;
  let mcp: McpService;
  beforeEach(() => {
    dir = tempDir();
    mcp = new McpService(path.join(dir.dir, 'mcp.json'));
  });
  afterEach(() => dir.cleanup());
  const write = (content: unknown) => writeFileSync(mcp.file, typeof content === 'string' ? content : JSON.stringify(content));

  it('has no servers without a file, and reads the file again each time', () => {
    expect(mcp.load()).toEqual({});
    const files = { command: 'mcp-files', env: { TOKEN: 'secret' } };
    write({ mcpServers: { files, web: { type: 'http', url: 'https://mcp.example.com' } } });
    expect(mcp.pick(['files'])).toEqual({ files });
    expect(() => mcp.pick(['files', 'gone', 'toString'])).toThrow('Not in config/mcp.json: gone, toString.');
  });

  it.each(['harness', 'harness__x', 'a b'])('refuses the server name %j, whose tools could pass as harness tools', (name) => {
    write({ mcpServers: { [name]: { command: 'x' } } });
    expect(() => mcp.load()).toThrow('config/mcp.json is not valid');
  });

  it('never quotes the file in an error', () => {
    for (const content of ['{ "mcpServers": { "a": { "env": { "T": sk-secret } } } }', { mcpServers: { a: { command: 1, env: { T: 'sk-secret' } } } }]) {
      write(content);
      let message = '';
      try {
        mcp.pick(['a']);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain('config/mcp.json is not valid');
      expect(message).not.toContain('secret');
    }
  });
});

describe('seedAgents', () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => (dir = tempDir()));
  afterEach(() => dir.cleanup());
  const file = (name: string) => path.join(dir.dir, name, 'AGENT.md');

  it('writes seven agents without errors, as in the DESIGN.md table', () => {
    expect(seedAgents(dir.dir, 'ollama:qwen3:4b').sort()).toEqual(SEEDED);
    const rows = SEEDED.map((name) => {
      const { frontmatter: f, errors } = parseAgent(name, readFileSync(file(name), 'utf8'));
      expect(errors).toEqual([]);
      return [name, f!.role, f!.model, f!.effort, f!.permission_mode, f!.budget_usd, f!.max_turns];
    });
    expect(rows).toEqual([
      ['assistant', 'main', 'sonnet', 'medium', 'default', 5, 30],
      ['coder', 'both', 'sonnet', 'high', 'acceptEdits', 5, 80],
      ['local-helper', 'worker', 'ollama:qwen3:4b', undefined, 'dontAsk', 5, 15],
      ['orchestrator', 'main', 'opus', 'high', 'default', 5, 40],
      ['researcher', 'worker', 'sonnet', 'medium', 'dontAsk', 5, 40],
      ['reviewer', 'worker', 'sonnet', 'high', 'dontAsk', 5, 40],
      ['writer', 'both', 'sonnet', 'medium', 'acceptEdits', 5, 40],
    ]);
  });

  it('does nothing while any AGENT.md is left, even a broken one', () => {
    mkdirSync(path.join(dir.dir, 'mine'));
    writeFileSync(file('mine'), 'broken');
    expect(seedAgents(dir.dir, null)).toEqual([]);
    expect(readdirSync(dir.dir)).toEqual(['mine']);
    rmSync(file('mine'));
    expect(seedAgents(dir.dir, null)).toHaveLength(7);
  });

  it('marks local-helper when there is no local model yet', () => {
    seedAgents(dir.dir, null);
    expect(parseAgent('local-helper', readFileSync(file('local-helper'), 'utf8')).frontmatter?.model).toBe(LOCAL_MODEL_PLACEHOLDER);
  });
});

describe('FolderWatcher', () => {
  it('reports a burst once, and starts again when the folder was replaced', async () => {
    const { dir, cleanup } = tempDir();
    const watched = path.join(dir, 'agents');
    mkdirSync(watched);
    let changes = 0;
    const watcher = new FolderWatcher(watched, () => changes++, { log: silentLogger(), debounceMs: 50, retryMs: 50 });
    try {
      for (let i = 0; i < 5; i++) writeFileSync(path.join(watched, 'a'), String(i));
      await waitUntil(() => changes > 0);
      await new Promise((r) => setTimeout(r, 120));
      expect(changes).toBe(1);

      rmSync(watched, { recursive: true });
      await waitUntil(() => changes > 1);
      mkdirSync(watched);
      // Once for what may have been missed, then again for a real change.
      await waitUntil(() => changes > 2);
      const before = changes;
      writeFileSync(path.join(watched, 'b'), '1');
      await waitUntil(() => changes > before);
    } finally {
      watcher.close();
      cleanup();
    }
  });
});

describe('agents in the app', () => {
  let h: TestHarness;
  let headers: Record<string, string>;
  beforeEach(async () => {
    h = await startHarness();
    headers = { ...browser(), cookie: await login(h) };
  });
  afterEach(() => h.dispose());

  const dir = (...parts: string[]) => path.join(h.ctx.config.agentsDir, ...parts);
  const write = (name: string, content: string) => {
    mkdirSync(dir(name), { recursive: true });
    writeFileSync(dir(name, 'AGENT.md'), content);
  };
  const call = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) =>
    h.publicServer.inject({ method, url: `/api/agents${url}`, headers, ...(payload && { payload }) });
  const state = (name: string) => h.ctx.agents.get(name)?.state;

  it('seeds and lists the agents; local-helper warns until it has a model', async () => {
    const { agents } = AgentsResponse.parse((await call('GET', '')).json());
    expect(agents.map((a) => [a.name, a.state])).toEqual(SEEDED.map((name) => [name, name === 'local-helper' ? 'warning' : 'valid']));
    expect(agents.find((a) => a.name === 'local-helper')!.issues).toEqual([
      { severity: 'warning', message: `model: ${LOCAL_MODEL_PLACEHOLDER} is not in the list of models.`, line: 5 },
    ]);
    // The warning follows the list without touching the agent.
    h.ctx.models.addOllamaModels(['choose-a-model']);
    expect(state('local-helper')).toBe('valid');
  });

  it('needs a login', async () => {
    const res = await h.publicServer.inject({ method: 'PUT', url: '/api/agents/tester', headers: browser(), payload: { content: agentMd() } });
    expect(res.statusCode).toBe(401);
    expect(existsSync(dir('tester'))).toBe(false);
  });

  it('picks up new, changed, broken, renamed and deleted agents from disk', async () => {
    write('tester', agentMd());
    await waitUntil(() => state('tester') === 'valid');
    write('tester', 'broken');
    await waitUntil(() => state('tester') === 'error');
    expect(state('coder')).toBe('valid');
    // The way most editors save.
    writeFileSync(dir('tester', 'new'), agentMd({ description: 'Second.' }));
    renameSync(dir('tester', 'new'), dir('tester', 'AGENT.md'));
    await waitUntil(() => h.ctx.agents.get('tester')?.frontmatter?.description === 'Second.');
    renameSync(dir('tester'), dir('moved'));
    await waitUntil(() => state('tester') === undefined && state('moved') === 'error');
    rmSync(dir('moved'), { recursive: true });
    await waitUntil(() => state('moved') === undefined);
  });

  it('saves a valid agent at once, replacing the whole file', async () => {
    const created = await call('PUT', '/tester', { content: agentMd() });
    expect(created.statusCode).toBe(200);
    expect(AgentDetail.parse(created.json())).toMatchObject({ name: 'tester', state: 'valid', content: agentMd() });
    const content = agentMd({ description: 'Changed.' });
    await call('PUT', '/tester', { content });
    expect((await call('GET', '/tester')).json()).toMatchObject({ content, frontmatter: { description: 'Changed.' } });
    expect(readFileSync(dir('tester', 'AGENT.md'), 'utf8')).toBe(content);
    expect(readdirSync(dir('tester'))).toEqual(['AGENT.md']);
  });

  it('refuses to save an invalid agent and keeps the old file', async () => {
    const before = readFileSync(dir('coder', 'AGENT.md'), 'utf8');
    const res = await call('PUT', '/coder', { content: before.replace('role: both', 'role: boss') });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 'invalid_agent', message: expect.stringContaining('Line 4: role') });
    expect(readFileSync(dir('coder', 'AGENT.md'), 'utf8')).toBe(before);
    // The name in the file must match too, so one agent cannot overwrite another by mistake.
    expect((await call('PUT', '/writer', { content: before })).statusCode).toBe(400);
  });

  it.each(['..%2Fescape', '%2e%2e', 'UPPER', 'a%2Fb', '.hidden'])('refuses the name %s', async (name) => {
    const res = await call('PUT', `/${name}`, { content: agentMd() });
    expect([400, 404]).toContain(res.statusCode);
    expect(readdirSync(h.root).sort()).toEqual(['agents', 'config', 'data']);
    expect(readdirSync(dir()).sort()).toEqual(SEEDED);
  });

  it('validates without saving', async () => {
    const validate = async (content: string) => ValidateAgentResponse.parse((await call('POST', '/validate', { name: 'tester', content })).json());
    expect(await validate(agentMd())).toEqual({ state: 'valid', issues: [], readable: true });
    expect(await validate(agentMd({ mcp: '[files]', model: 'gpt-9' }))).toEqual({
      state: 'warning',
      readable: true,
      issues: [
        { severity: 'warning', message: 'model: gpt-9 is not in the list of models.', line: 5 },
        { severity: 'warning', message: 'mcp: files is not in config/mcp.json.', line: 11 },
      ],
    });
    // A wrong field can still be read; YAML that does not parse cannot, and no front matter neither.
    expect(await validate(agentMd({ role: 'boss' }))).toMatchObject({ state: 'error', readable: true });
    expect(await validate(agentMd({ role: '[worker' }))).toMatchObject({ state: 'error', readable: false });
    expect(await validate('# Role\nYou test.')).toMatchObject({ state: 'error', readable: false });
    expect(existsSync(dir('tester'))).toBe(false);
    expect((await call('GET', '/tester')).statusCode).toBe(404);
  });

  it('gives new sessions only agents that can run', () => {
    const save = (changes: Record<string, string>) => h.ctx.agents.save('tester', agentMd(changes));
    const start = (name: string, role: 'main' | 'worker') => () => h.ctx.agents.forSession(name, role);
    save({});
    expect(start('tester', 'main')()).toMatchObject({ name: 'tester', body: '# Role\nYou test.' });
    expect(start('nobody', 'main')).toThrow('There is no agent "nobody"');
    expect(start('researcher', 'main')).toThrow('"researcher" is a worker agent and cannot run as main');
    expect(start('orchestrator', 'worker')).toThrow('cannot run as worker');
    expect(start('local-helper', 'worker')).toThrow('is not in the list of models');
    save({ mcp: '[files]' });
    expect(start('tester', 'main')).toThrow('files is not in config/mcp.json');
    writeFileSync(h.ctx.mcp.file, JSON.stringify({ mcpServers: { files: { command: 'mcp-files' } } }));
    expect(start('tester', 'main')().mcp).toEqual(['files']);
    write('tester', agentMd({ role: 'boss' }));
    h.ctx.agents.reload();
    expect(start('tester', 'main')).toThrow('Line 4: role');
  });

  it('offers the Planner exactly the agents that a session can start with', () => {
    const startable = () =>
      h.ctx.agents
        .list()
        .filter(({ name, frontmatter }) => {
          try {
            h.ctx.agents.forSession(name, frontmatter?.role === 'worker' ? 'worker' : 'main');
            return true;
          } catch {
            return false;
          }
        })
        .map((a) => a.name)
        .sort();
    const ready = () => h.ctx.agents.ready().map((a) => a.name);

    expect(ready()).toEqual(startable());
    expect(ready()).not.toContain('local-helper');
    h.ctx.agents.save('tester', agentMd({ mcp: '[files]' }));
    expect(state('tester')).toBe('warning');
    expect(ready()).toEqual(startable());
    expect(ready()).not.toContain('tester');

    writeFileSync(h.ctx.mcp.file, JSON.stringify({ mcpServers: { files: { command: 'mcp-files' } } }));
    h.ctx.models.addOllamaModels(['choose-a-model']);
    expect(ready()).toEqual(startable());
    expect(ready()).toEqual(expect.arrayContaining(['local-helper', 'tester']));
    expect(h.ctx.agents.ready().find((a) => a.name === 'tester')?.frontmatter).toMatchObject({ role: 'both', mcp: ['files'] });
  });
});
