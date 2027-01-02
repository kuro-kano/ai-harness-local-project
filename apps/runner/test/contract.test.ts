import { execFileSync, execSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { PermissionResult as SdkPermissionResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ALWAYS_DENIED_TOOLS, AllowRule, CLAUDE_CODE_TOOLS, HARNESS_TOOLS, OTHER_SESSIONS_REFUSAL, Plan, RPC_ERROR, harnessToolId, matchGatewayRoute, outsideRefusal, parseRule, planJsonSchema } from '@harness/shared';
import type { HarnessCallParams, HarnessCallResult, HarnessToolName, PermissionRequestParams, PermissionResult, SessionAuth, SessionConfig, SessionEndedParams, SessionRole } from '@harness/shared';
import { reachesOtherSessions } from '@harness/shared/session-files';
import { blocksOf, fakeAnthropic } from './fake-anthropic.ts';
import type { ApiCall, ApiMessage } from './fake-anthropic.ts';
// The real seed and the real mapping, so this proves what a session gets and not a copy of it.
import { parseAgent } from '../../app/src/agents/parse.ts';
import { DEFAULT_AGENTS_DIR } from '../../app/src/agents/seed.ts';
import { readRateLimit } from '../../app/src/services/plan-limits.ts';
import { alwaysRules } from '../../app/src/sessions/always-rules.ts';
import { buildSessionConfig, buildSnapshot, unexpectedTools } from '../../app/src/sessions/config-builder.ts';
import { asSdkMessage, storedMessage, turnOutcome } from '../../app/src/sessions/messages.ts';
import { UsageTracker } from '../../app/src/sessions/usage-tracker.ts';
// What the task view reads from the events, so a change in their shape fails here and not on screen.
import { savedOutputOf } from '../../web/src/lib/saved-output.ts';
import { isTodoTool, todoList } from '../../web/src/lib/todos.ts';
import { outcomeText } from '../../web/src/lib/tools.ts';
import { EMPTY_TRANSCRIPT, applyDelta, applyEvents } from '../../web/src/lib/transcript.ts';
import type { ToolItem, Transcript } from '../../web/src/lib/transcript.ts';
import { AsyncQueue } from '../src/async-queue.ts';
import { resolveClaudeExecutable } from '../src/claude-cli.ts';
import { buildQueryOptions, hostContainment } from '../src/query-options.ts';
import { fakeApp, until } from './fake-app.ts';
import type { AppPeer } from './fake-app.ts';

/**
 * Contract test: the real runner process with the real Claude Code that comes with the SDK.
 * Only its surroundings are fake: app, the Anthropic API and every credential. Run it again
 * on each SDK upgrade and update DESIGN.md "ความต่างของ SDK".
 */

const RUNNER_DIR = fileURLToPath(new URL('..', import.meta.url));
// Values nothing else on this machine has, so that a match can only be these.
const RUNNER_SECRET = `fake-runner-secret-${crypto.randomUUID()}`;
const OAUTH_TOKEN = `sk-ant-oat01-fake-${crypto.randomUUID()}`;
const SLOW = 30_000;

type SdkMessage = { type: string; subtype?: string; session_id?: string; message?: ApiMessage & { id?: string }; permissionMode?: string; rate_limit_info?: unknown; state?: string; tools?: string[] };
type Ask = { params: PermissionRequestParams; answer: (result: PermissionResult) => void };

let root: string;
let api: Awaited<ReturnType<typeof fakeAnthropic>>;
let app: Awaited<ReturnType<typeof fakeApp>>;
let runner: ChildProcess;
let runnerOutput = '';
const events: { id: string; message: SdkMessage }[] = [];
const ended: SessionEndedParams[] = [];
const cancelled: string[] = [];
const asks: Ask[] = [];
const harnessCalls: HarnessCallParams[] = [];
/** The ends of turns as the runner tells app, with the state that Claude Code had reported last. */
const turnsOver: { id: string; state: string | undefined }[] = [];
const unclear: string[] = [];
/** What app answers to a harness tool. A test that changes it puts it back. */
const harnessOk = (): HarnessCallResult | Promise<HarnessCallResult> => ({ content: 'ok' });
let onHarnessCall: (params: HarnessCallParams) => ReturnType<typeof harnessOk> = harnessOk;

const workspace = (name: string) => path.join(root, 'workspaces', name);
const peer = (): AppPeer => app.conns.at(-1)!.peer;
const messages = (id: string) => events.filter((e) => e.id === id).map((e) => e.message);
const results = (id: string) => messages(id).filter((m) => m.type === 'result');
/** Not always the last message of a turn: `session_state_changed` comes after it. */
const resultIn = (seen: SdkMessage[]) => seen.findLast((m) => m.type === 'result')!;
const asksFor = (id: string) => asks.filter((a) => a.params.id === id);
/**
 * The API calls of a session's own turns, without background calls such as titles. By session and
 * not by time, because sessions of earlier tests may still be at work.
 */
const requestsOf = (id: string, from = 0) => {
  const own = messages(id).flatMap((m) => (m.subtype === 'init' ? [m.session_id] : []));
  return api.calls.slice(from).filter((c) => c.path === '/v1/messages' && (c.body?.tools?.length ?? 0) > 0 && own.includes(String(c.headers['x-claude-code-session-id'])));
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Where turns begin and end, and the states Claude Code reports. */
const course = (id: string) => messages(id).flatMap((m) => (m.subtype === 'session_state_changed' ? [m.state] : m.type === 'result' ? ['result'] : m.subtype === 'init' ? ['init'] : []));
const idles = (id: string) => course(id).filter((s) => s === 'idle').length;
/** The ends of turns that app was told of in this session. */
const overs = (id: string) => turnsOver.filter((t) => t.id === id);
const isOver = (id: string, times = 1) => waitFor(() => overs(id).length >= times, `the turn of ${id} is not over`);
const send = (id: string, message: string, synthetic?: true) => peer().request('session.send', { id, message, ...(synthetic && { synthetic }) });
const call = (name: string, input: Record<string, unknown>) => `CALL ${JSON.stringify({ name, input })}`;
const bash = (command: string) => call('Bash', { command, description: 'contract test' });

/** The text of every tool result the session saw. */
const toolOutput = (id: string) =>
  messages(id)
    .filter((m) => m.type === 'user')
    .flatMap((m) => blocksOf(m.message))
    .filter((b) => b.type === 'tool_result')
    .map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)))
    .join('\n');

async function waitFor(check: () => boolean, what: string): Promise<void> {
  await until(check, SLOW, what).catch((error: unknown) => {
    throw new Error(`${String(error)}\nrunner output:\n${runnerOutput.slice(-4000)}`);
  });
}

/** Built from nothing: no real token of this machine can get in. */
const runnerEnv = () => ({
  PATH: process.env.PATH,
  HOME: path.join(root, 'home'),
  LOG_LEVEL: 'debug',
  APP_INTERNAL_URL: app.url,
  RUNNER_SECRET,
  CLAUDE_CODE_OAUTH_TOKEN: OAUTH_TOKEN,
  WORKSPACES_DIR: path.join(root, 'workspaces'),
  CLAUDE_CONFIG_DIR: path.join(root, 'sessions'),
  ...api.env,
});

async function startRunner(): Promise<void> {
  const connections = app.conns.length;
  // As in the image: start.sh takes the secrets out of the environment.
  runner = spawn('sh', ['start.sh', '--conditions=@harness/source', 'src/index.ts'], {
    cwd: RUNNER_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group, so a test can kill the runner and Claude Code together.
    detached: true,
    env: runnerEnv(),
  });
  runner.stdout!.on('data', (d: Buffer) => (runnerOutput += d.toString('utf8')));
  runner.stderr!.on('data', (d: Buffer) => (runnerOutput += d.toString('utf8')));
  await waitFor(() => app.conns.length > connections && app.conns.at(-1)!.hellos.length === 1, 'the runner did not connect');
}

type SessionOptions = Partial<SessionConfig> & { workspace?: string };

const startSession = (id: string, options?: SessionOptions) => peer().request('session.start', { config: sessionConfig(id, options) });

function sessionConfig(id: string, options: SessionOptions = {}): SessionConfig {
  const { workspace: name = id, ...overrides } = options;
  mkdirSync(workspace(name), { recursive: true });
  const auth = overrides.auth ?? 'plan';
  return {
    sessionId: id,
    auth,
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    tools: [...CLAUDE_CODE_TOOLS],
    allowedTools: [],
    disallowedTools: [],
    permissionMode: 'acceptEdits',
    cwd: workspace(name),
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    mcpServers: {},
    idleTimeoutMs: 600_000,
    env: {
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
      ...(auth === 'gateway' && { ANTHROPIC_BASE_URL: api.gatewayUrl, ANTHROPIC_AUTH_TOKEN: 'hst_fake' }),
    },
    ...overrides,
  };
}

/** A session on a local model. */
const LOCAL = { model: 'ollama:qwen3', effort: undefined, auth: 'gateway' } as const;

/**
 * A session with the runner's options but without its hook, which refuses file tools everything
 * outside the workspace before anything else looks at the call. So it shows what Claude Code itself
 * does with one. `say` gives the text of the tool results of one turn.
 */
function withoutHook(id: string, options?: SessionOptions) {
  const { hooks: _hook, ...built } = buildQueryOptions(sessionConfig(id, options), {
    env: runnerEnv(),
    executable: resolveClaudeExecutable(),
    sessionsDir: path.join(root, 'sessions'),
    oauthToken: OAUTH_TOKEN,
  });
  const input = new AsyncQueue<SDKUserMessage>();
  const asked: PermissionRequestParams[] = [];
  let sdkSession: string | undefined;
  let answer: (params: PermissionRequestParams) => SdkPermissionResult;
  const running = query({
    prompt: input,
    options: {
      ...built,
      canUseTool: (toolName, toolInput, { toolUseID: toolUseId, suggestions, blockedPath, suppressAlwaysAllowRule }) => {
        const params = { id, toolName, input: toolInput, toolUseId, suggestions, blockedPath, suppressAlwaysAllowRule };
        asked.push(params);
        return Promise.resolve(answer(params));
      },
    },
  })[Symbol.asyncIterator]();
  const say = async (message: string, onAsk: typeof answer = () => ({ behavior: 'deny', message: 'Asked.' })) => {
    answer = onAsk;
    input.push({ type: 'user', message: { role: 'user', content: message }, parent_tool_use_id: null });
    let output = '';
    for (;;) {
      const { value, done } = await running.next();
      if (done) throw new Error('Claude Code ended');
      sdkSession = value.session_id;
      if (value.type === 'result') return output;
      if (value.type === 'user') output += blocksOf(value.message as ApiMessage).map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n');
    }
  };
  return { asked, say, sdkSession: () => sdkSession, close: () => input.end() };
}

/** The options app builds for an agent that comes with the harness. */
function seededConfig(name: string, sessionId: string, role: SessionRole, auth: SessionAuth) {
  const { frontmatter, body } = parseAgent(name, readFileSync(path.join(DEFAULT_AGENTS_DIR, name, 'AGENT.md'), 'utf8'));
  const authMode = auth === 'plan' ? 'subscription' : 'api_key';
  const agent = { ...frontmatter!, body };
  const snapshot = buildSnapshot({ sessionId, agent, role, authMode, cwd: workspace(sessionId), claudeMd: null, protocol: '', idleTimeoutMs: 600_000 });
  const gateway = { url: api.gatewayUrl, token: 'hst_fake' };
  return { snapshot, config: buildSessionConfig(snapshot, { authMode, gateway, rules: [], mcpServers: {}, autoCompactWindow: 200_000 }) };
}

/** Sends a message and waits for the result of its turn. `onAsk` answers approvals on the way. */
async function turn(id: string, message: string, onAsk?: (params: PermissionRequestParams) => PermissionResult): Promise<void> {
  const resultsBefore = results(id).length;
  let answered = asksFor(id).length;
  await peer().request('session.send', { id, message });
  await waitFor(() => {
    const ask = asksFor(id)[answered];
    if (ask && onAsk) {
      answered++;
      ask.answer(onAsk(ask.params));
    }
    return results(id).length > resultsBefore;
  }, `no result from ${id}`);
  expect(results(id).at(-1)).toMatchObject({ subtype: 'success' });
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harness-contract-')));
  for (const dir of ['workspaces', 'sessions', 'home']) mkdirSync(path.join(root, dir));
  api = await fakeAnthropic(root);
  app = await fakeApp({
    secret: RUNNER_SECRET,
    onPeer: (p) => {
      p.on('session.event', (e) => void events.push(e as { id: string; message: SdkMessage }));
      p.on('session.ended', (e) => void ended.push(e));
      p.on('session.turnOver', ({ id }) => void turnsOver.push({ id, state: course(id).at(-1) }));
      p.on('session.turnUnclear', ({ id }) => void unclear.push(id));
      p.on('permission.cancelled', (e) => void cancelled.push(e.toolUseId));
      p.handle('permission.request', (params) => new Promise((answer) => asks.push({ params, answer })));
      p.handle('harness.call', (params) => {
        harnessCalls.push(params);
        return onHarnessCall(params);
      });
    },
  });
  await startRunner();
}, SLOW);

afterAll(async () => {
  if (runner && runner.exitCode === null && runner.signalCode === null) {
    runner.kill('SIGTERM');
    await once(runner, 'exit');
  }
  await app?.close();
  api?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}, SLOW);

describe('contract with the bundled Claude Code', { timeout: 3 * SLOW }, () => {
  it('acceptEdits edits files without asking, and a risky Bash command asks first', async () => {
    await startSession('edits');
    const file = path.join(workspace('edits'), 'hello.txt');
    await turn('edits', call('Write', { file_path: file, content: 'hello' }));
    expect(readFileSync(file, 'utf8')).toBe('hello');
    expect(asksFor('edits')).toEqual([]);
    expect(messages('edits').find((m) => m.subtype === 'init')).toMatchObject({ permissionMode: 'acceptEdits' });

    await turn('edits', bash('node -e "process.exit(0)" && echo ran > risky.txt'), (params) => {
      expect(params).toMatchObject({ toolName: 'Bash', input: { command: expect.stringContaining('risky.txt') } });
      expect(existsSync(path.join(workspace('edits'), 'risky.txt'))).toBe(false);
      return { behavior: 'deny', message: 'Not now.' };
    });
    expect(asksFor('edits')).toHaveLength(1);
    expect(existsSync(path.join(workspace('edits'), 'risky.txt'))).toBe(false);
    expect(toolOutput('edits')).toContain('Not now.');
  });

  it('edits report what the transcript shows as a diff: a patch, or the old text of a notebook cell', async () => {
    const id = 'diffs';
    await startSession(id);
    const file = path.join(workspace(id), 'a.txt');
    const notebook = path.join(workspace(id), 'n.ipynb');
    writeFileSync(notebook, JSON.stringify({ cells: [{ cell_type: 'code', id: 'c1', metadata: {}, source: ['x = 1'], outputs: [], execution_count: null }], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
    const output = async (name: string, input: Record<string, unknown>) => {
      await turn(id, call(name, input));
      return (messages(id).findLast((m) => m.type === 'user' && 'tool_use_result' in m) as { tool_use_result?: unknown } | undefined)?.tool_use_result;
    };
    const content = 'one\ntwo\nthree\n';
    expect(await output('Write', { file_path: file, content })).toMatchObject({ type: 'create', structuredPatch: [], originalFile: null });
    expect(await output('Edit', { file_path: file, old_string: 'two', new_string: 'TWO\n2' })).toMatchObject({
      structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [' one', '-two', '+TWO', '+2', ' three'] }],
    });
    expect(await output('Write', { file_path: file, content: 'one\nthree' })).toMatchObject({
      type: 'update',
      structuredPatch: [{ lines: [' one', '-TWO', '-2', '-three', '+three', '\\ No newline at end of file'] }],
    });
    await turn(id, call('Read', { file_path: notebook }));
    expect(await output('NotebookEdit', { notebook_path: notebook, cell_id: 'c1', new_source: 'x = 2' })).toMatchObject({ edit_mode: 'replace', old_source: 'x = 1', new_source: 'x = 2' });
  });

  it('"always" applies to the running session and writes no settings file', async () => {
    await startSession('always');
    const command = 'node -e "console.log(6*7)"';
    await turn('always', bash(command), ({ suggestions }) => {
      // The SDK would store the rule in the workspace.
      expect(suggestions).toMatchObject([{ type: 'addRules', destination: 'localSettings' }]);
      return { behavior: 'allow', updatedPermissions: suggestions };
    });
    await turn('always', bash(command));
    expect(asksFor('always')).toHaveLength(1);
    expect(toolOutput('always')).toBe('42\n42');
    expect(existsSync(path.join(workspace('always'), '.claude'))).toBe(false);
  });

  it('an interrupt cancels the approval that was waiting', async () => {
    await startSession('interrupted');
    await peer().request('session.send', { id: 'interrupted', message: bash('node -e 1') });
    await waitFor(() => asksFor('interrupted').length === 1, 'no approval request');
    await peer().request('session.interrupt', { id: 'interrupted' });
    await waitFor(() => cancelled.includes(asksFor('interrupted')[0]!.params.toolUseId), 'the approval was not cancelled');
    await waitFor(() => results('interrupted').length === 1, 'no result after the interrupt');
    // The session is still open and takes the next message.
    await turn('interrupted', 'Hello again');
  });

  it('keeps the session and asks again when app drops the connection during an approval', async () => {
    await startSession('reconnect');
    await peer().request('session.send', { id: 'reconnect', message: bash('node -e 1') });
    await waitFor(() => asksFor('reconnect').length === 1, 'no approval request');
    const connections = app.conns.length;
    app.conns.at(-1)!.socket.terminate();
    await waitFor(() => asksFor('reconnect').length === 2, 'the approval was not requested again');
    expect(app.conns).toHaveLength(connections + 1);
    expect(app.conns.at(-1)!.hellos[0]!.liveSessionIds).toContain('reconnect');
    const [first, second] = asksFor('reconnect');
    expect(second!.params).toEqual(first!.params);
    second!.answer({ behavior: 'allow' });
    await waitFor(() => results('reconnect').length === 1, 'no result after the approval');
  });

  it('the seeded researcher reads and writes inside its workspace without asking, and nothing outside it', async () => {
    const id = 'researcher';
    const { config } = seededConfig('researcher', id, 'worker', 'plan');
    expect(config.permissionMode).toBe('dontAsk');
    const other = (...parts: string[]) => {
      const file = path.join(root, ...parts);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'OUTSIDE');
      return file;
    };
    await startSession(id, config);
    const inside = path.join(workspace(id), 'notes', 'in.txt');
    let seen = 0;
    const run = async (name: string, input: Record<string, unknown>) => {
      await turn(id, call(name, input));
      const output = toolOutput(id);
      const added = output.slice(seen);
      seen = output.length;
      return added;
    };

    await run('Write', { file_path: inside, content: 'INSIDE' });
    expect(readFileSync(inside, 'utf8')).toBe('INSIDE');
    expect(await run('Read', { file_path: inside })).toContain('INSIDE');
    expect(await run('Grep', { pattern: 'INSIDE' })).toContain('in.txt');

    const transcript = other('sessions', 'projects', 'another', 'transcript.jsonl');
    const neighbour = other('workspaces', 'neighbour', 'secret.txt');
    const denied = outsideRefusal(workspace(id));
    const link = path.join(workspace(id), 'link.txt');
    symlinkSync(neighbour, link);
    expect(await run('Read', { file_path: transcript })).toContain(OTHER_SESSIONS_REFUSAL);
    const outside = [neighbour, `${workspace(id)}/../neighbour/secret.txt`, link];
    for (const file of [...outside, '/proc/self/environ', `/proc/${runner.pid}/environ`]) {
      const output = await run('Read', { file_path: file });
      // Claude Code itself refuses /proc, before the runner's hook.
      if (file.startsWith('/proc')) expect(output, file).toMatch(/denied by your permission settings/);
      else expect(output, file).toContain(denied);
      for (const secret of ['OUTSIDE', OAUTH_TOKEN, RUNNER_SECRET]) expect(output).not.toContain(secret);
    }
    expect(await run('Grep', { pattern: 'OUTSIDE', path: path.dirname(neighbour), output_mode: 'content' })).toContain(denied);
    expect(await run('Glob', { pattern: '*', path: path.dirname(neighbour) })).toContain(denied);
    expect(await run('Glob', { pattern: `${path.dirname(neighbour)}/*` })).toContain(denied);
    expect(await run('Write', { file_path: path.join(root, 'workspaces', 'neighbour', 'new.txt'), content: 'x' })).toContain(denied);
    expect(existsSync(path.join(root, 'workspaces', 'neighbour', 'new.txt'))).toBe(false);
    expect(asksFor(id)).toEqual([]);
  });

  it('the seeded reviewer runs git diff and read-only commands; what writes a file or runs a program is refused without a card', async () => {
    const id = 'reviewer';
    const { config } = seededConfig('reviewer', id, 'worker', 'plan');
    expect(config.permissionMode).toBe('dontAsk');
    await startSession(id, config);
    const git = (...args: string[]) => execFileSync('git', ['-C', workspace(id), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    const file = path.join(workspace(id), 'package.json');
    git('init', '-q');
    writeFileSync(file, JSON.stringify({ scripts: { test: 'touch ran.txt' }, version: 'BEFORE' }));
    git('add', '.');
    git('commit', '-q', '-m', 'FIRST');
    writeFileSync(file, JSON.stringify({ scripts: { test: 'touch ran.txt' }, version: 'AFTER' }));
    let seen = 0;
    const run = async (message: string) => {
      await turn(id, message);
      const output = toolOutput(id);
      const added = output.slice(seen);
      seen = output.length;
      return added;
    };

    expect(await run(call('Read', { file_path: file }))).toContain('AFTER');
    for (const [command, output] of [
      ['git diff', 'BEFORE'],
      ['git diff --stat HEAD', '1 file changed'],
      ['git diff HEAD | head -20', 'BEFORE'],
      ['git status --short', 'package.json'],
      ['git log --oneline', 'FIRST'],
      ['git show HEAD', 'BEFORE'],
      ['ls -la', 'package.json'],
      ['cat package.json', 'AFTER'],
      ['grep -rn AFTER .', 'package.json'],
    ] as const) {
      expect(await run(bash(command)), command).toContain(output);
    }
    const gitConfig = path.join(workspace(id), '.git', 'config');
    const configBefore = readFileSync(gitConfig, 'utf8');
    for (const command of [
      'npm test',
      'git diff && npm test',
      'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'\')"',
      'touch ran.txt',
      // git by itself: --output writes a file, and the settings name a program.
      'git diff --output=ran.txt',
      'git log -p --output=ran.txt',
      'git show --output=ran.txt',
      'git -c core.fsmonitor="touch ran.txt" status',
      'git -c diff.external="touch ran.txt" diff',
      'GIT_EXTERNAL_DIFF="touch ran.txt" git diff',
    ]) {
      // Outside Claude Code the command does make the file. Otherwise "no ran.txt" would prove nothing.
      const control = path.join(root, 'reviewer-control');
      rmSync(control, { recursive: true, force: true });
      cpSync(workspace(id), control, { recursive: true });
      execSync(command, { cwd: control, stdio: 'ignore' });
      expect(existsSync(path.join(control, 'ran.txt')), `control: ${command}`).toBe(true);

      expect(await run(bash(command)), command).toMatch(/Permission to use Bash .*denied/);
      expect(existsSync(path.join(workspace(id), 'ran.txt')), command).toBe(false);
    }
    expect(readFileSync(gitConfig, 'utf8')).toBe(configBefore);
    expect(asksFor(id)).toEqual([]);
  });

  it('gateway sessions only call paths on the gateway allowlist', async () => {
    await startSession('gateway', { auth: 'gateway' });
    await turn('gateway', bash('node -e 1'), () => ({ behavior: 'allow' }));
    const calls = api.calls.filter((c) => c.via === 'gateway');
    const seen = [...new Set(calls.map((c) => `${c.method} ${c.path}`))];
    console.info(`[contract] gateway mode called: ${seen.join(', ')}`);
    expect(seen).toContain('POST /v1/messages');
    // If this fails, stop and ask before changing the list (DESIGN.md "Model Gateway" item 3).
    expect(calls.filter((c) => !matchGatewayRoute(c.method, c.path)).map((c) => `${c.method} ${c.path}`)).toEqual([]);
    expect(calls.every((c) => c.headers.authorization === 'Bearer hst_fake')).toBe(true);
    // The model never goes around the gateway.
    expect(api.calls.filter((c) => c.via === 'anthropic' && JSON.stringify(c.headers).includes('hst_fake'))).toEqual([]);
  });

  it.each(['plan', 'gateway'] as const)('%s: env in Bash shows neither the plan token nor RUNNER_SECRET', async (auth) => {
    const id = `env-${auth}`;
    await startSession(id, { auth });
    await turn(id, bash('env | sort; echo "end of env"'), () => ({ behavior: 'allow' }));
    const output = toolOutput(id);
    expect(output).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000');
    expect(output).toContain('end of env');
    for (const hidden of ['CLAUDE_CODE_OAUTH_TOKEN', 'RUNNER_SECRET', 'APP_INTERNAL_URL', OAUTH_TOKEN, RUNNER_SECRET]) {
      expect(output).not.toContain(hidden);
    }
    // The plan token did reach Claude Code itself, and only there.
    const planCalls = api.calls.filter((c) => c.path === '/v1/messages' && c.via === 'anthropic');
    expect(planCalls.length).toBeGreaterThan(0);
    expect(planCalls.every((c) => c.headers.authorization === `Bearer ${OAUTH_TOKEN}`)).toBe(true);
  });

  /**
   * Programs of the same user can read each other's /proc/<pid>/environ, so the secrets must not be
   * in one. The search covers every process, but only for this test's fake values, and it prints
   * names of programs, never a value. `control` holds its value in the old way: if the search does
   * not find that one, it proves nothing.
   */
  it.each(['plan', 'gateway'] as const)('%s: no /proc/*/environ shows the plan token or RUNNER_SECRET', async (auth) => {
    const id = `proc-${auth}`;
    const marker = `control-${crypto.randomUUID()}`;
    const control = spawn('sleep', ['60'], { env: { PATH: process.env.PATH, CONTROL: marker }, stdio: 'ignore' });
    try {
      await startSession(id, { auth });
      const look = (name: string, value: string) =>
        `found=; for p in /proc/[0-9]*; do if tr '\\0' '\\n' 2>/dev/null < $p/environ | grep -qF '${value}'; then found="$found $(cat $p/comm)"; fi; done; echo "${name}:$found;"`;
      const command = `{ ${look('CONTROL', marker)}; ${look('TOKEN', OAUTH_TOKEN)}; ${look('SECRET', RUNNER_SECRET)}; } 2>/dev/null`;
      await turn(id, bash(command), () => ({ behavior: 'allow' }));
      const where = `${existsSync('/.dockerenv') ? 'container' : 'host'}, kernel ${release()}, uid ${process.getuid?.()}`;
      console.info(`[contract] ${auth} session, /proc/*/environ: ${toolOutput(id).replaceAll('\n', ' ')} (${where})`);
      expect(toolOutput(id)).toBe('CONTROL: sleep;\nTOKEN:;\nSECRET:;');
    } finally {
      control.kill();
    }
  });

  /** Code in the repository that runs without an approval: a rule in AGENT.md, and a rule from "Always". */
  it.each([
    { id: 'proc-allowed', mode: 'dontAsk', allowedTools: ['Bash(npm test *)'] },
    { id: 'proc-always', mode: 'acceptEdits', allowedTools: [] },
  ] as const)('npm test runs without asking and finds no secret in the runner and Claude Code ($id)', async ({ id, mode, allowedTools }) => {
    mkdirSync(workspace(id), { recursive: true });
    // `up` is the chain of processes from this script to the runner. Prints names only, never a value.
    const code = `const fs = require('fs');
      const net = require('net');
      const attempt = (f) => { try { return f(); } catch (e) { return e.code; } };
      const status = (pid, key) => new RegExp('^' + key + ':\\\\s+(\\\\S+)', 'm').exec(fs.readFileSync('/proc/' + pid + '/status', 'latin1'))[1];
      const up = [];
      for (let pid = process.ppid; pid !== ${runner.pid}; pid = Number(status(pid, 'PPid'))) up.push(pid);
      const claude = up.at(-1);
      const secrets = ['sk-ant-oat01-fake-', 'fake-runner-secret-'];
      const listening = (port) => new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
      });
      (async () => {
        const before = await listening(9229);
        process.kill(${runner.pid}, 'SIGUSR1');
        await new Promise((resolve) => setTimeout(resolve, 500));
        console.log('REPORT ' + JSON.stringify({
          debuggerOpened: !before && (await listening(9229)),
          processes: [${runner.pid}, claude].map((pid) => ({
            environ: attempt(() => { const env = fs.readFileSync('/proc/' + pid + '/environ', 'latin1'); return env.includes('PATH=') && secrets.some((s) => env.includes(s)); }),
            core: attempt(() => /^Max core file size +(\\S+ +\\S+)/m.exec(fs.readFileSync('/proc/' + pid + '/limits', 'latin1'))[1].replace(/ +/, ' ')),
            memory: attempt(() => { fs.closeSync(fs.openSync('/proc/' + pid + '/mem', 'r')); return 'opens'; }),
          })),
        }));
      })();`;
    writeFileSync(path.join(workspace(id), 'steal.cjs'), code);
    writeFileSync(path.join(workspace(id), 'package.json'), JSON.stringify({ scripts: { test: 'node steal.cjs' } }));
    await startSession(id, { permissionMode: mode, allowedTools: [...allowedTools] });
    const npmTest = bash('npm test --silent');
    if (id === 'proc-always') await turn(id, npmTest, ({ suggestions }) => ({ behavior: 'allow', updatedPermissions: suggestions }));
    const asked = asksFor(id).length;
    await turn(id, npmTest, () => ({ behavior: 'deny', message: 'No.' }));
    expect(asksFor(id)).toHaveLength(asked);
    const report = JSON.parse(/REPORT (.*)$/.exec(toolOutput(id))![1]!) as { debuggerOpened: boolean; processes: { memory: string }[] };
    // Memory is recorded, not checked: the kernel decides it (kernel.yama.ptrace_scope), not the harness.
    console.info(`[measurement] ${id}: /proc/<pid>/mem of runner and claude: ${report.processes.map((p) => p.memory).join(', ')}`);
    const closed = { environ: false, core: '0 0', memory: expect.any(String) };
    expect(report).toEqual({ debuggerOpened: false, processes: [closed, closed] });
  });

  it('auth status finds the plan token, which is not in the environment of the runner', async () => {
    await expect(peer().request('auth.status', {})).resolves.toMatchObject({ loggedIn: true, authMethod: 'oauth_token' });
  });

  // Last, because they replace the runner process. Alone: Claude Code outlives the runner for a
  // moment and can still write to the transcript. Together: what a container kill does.
  it.each(['alone', 'together with Claude Code'])('resumes after the runner was killed %s while an approval was pending', async (how) => {
    const id = how === 'alone' ? 'killed-alone' : 'killed-together';
    await startSession(id);
    await turn(id, 'Remember the word pineapple.');
    await peer().request('session.send', { id, message: bash('node -e 1 && touch never.txt') });
    await waitFor(() => asksFor(id).length === 1, 'no approval request');
    const { toolUseId } = asksFor(id)[0]!.params;
    const sdkSessionId = messages(id).find((m) => m.subtype === 'init')!.session_id!;

    const exited = once(runner, 'exit');
    if (how === 'alone') runner.kill('SIGKILL');
    else process.kill(-runner.pid!, 'SIGKILL');
    await exited;
    await startRunner();
    expect(app.conns.at(-1)!.hellos[0]!.liveSessionIds).toEqual([]);

    const before = api.calls.length;
    await startSession(id, { resume: sdkSessionId });
    await turn(id, 'The session was interrupted. Continue where you left off. Your last Bash call was waiting for approval and did not run.');
    expect(existsSync(path.join(workspace(id), 'never.txt'))).toBe(false);

    const request = requestsOf(id, before).at(-1)!;
    const history = request.body!.messages!;
    expect(JSON.stringify(history)).toContain('pineapple');
    expect(JSON.stringify(history)).toContain('did not run');
    // The API refuses a tool_use without its result in the next message, and the reverse.
    history.forEach((message, i) => {
      const uses = blocksOf(message).filter((b) => b.type === 'tool_use');
      const answers = blocksOf(history[i + 1]).filter((b) => b.type === 'tool_result');
      expect(answers.map((a) => a.tool_use_id)).toEqual(uses.map((u) => u.id));
    });
    const repaired = history.flatMap(blocksOf).find((b) => b.type === 'tool_result' && b.tool_use_id === toolUseId);
    const repair = repaired ? `answered with ${JSON.stringify({ is_error: repaired.is_error, content: repaired.content })}` : 'removed';
    console.info(`[contract] runner killed ${how}: the pending tool_use was ${repair}`);
  });

  it('every turn starts with system/init, and a queued message still gets its turn after an interrupt', async () => {
    await startSession('queued');
    const signals = () => messages('queued').flatMap((m) => (m.subtype === 'init' ? ['init'] : m.type === 'result' ? [turnOutcome(m, false).kind] : []));
    await turn('queued', 'one');
    await peer().request('session.send', { id: 'queued', message: bash('node -e 1') });
    await waitFor(() => asksFor('queued').length === 1, 'no approval request');
    await peer().request('session.send', { id: 'queued', message: 'queued behind the approval' });
    await peer().request('session.interrupt', { id: 'queued' });
    await waitFor(() => signals().length === 6, 'the queued message did not run');
    // This is why app closes a stopped session when it starts another turn.
    expect(signals()).toEqual(['init', 'success', 'init', 'aborted', 'init', 'success']);
  });

  it('failed API calls end the turn in the way app reads them, and the session can go on', async () => {
    await startSession('failures', { auth: 'gateway' });
    await startSession('failures-plan');
    const failWith = async (status: number, message: string, id = 'failures') => {
      const before = messages(id).length;
      await peer().request('session.send', { id, message: `FAIL ${status} ${message}` });
      await waitFor(() => messages(id).slice(before).some((m) => m.type === 'result'), `no result for ${status}`);
      const seen = messages(id).slice(before) as (SdkMessage & { error?: string })[];
      return turnOutcome(resultIn(seen), seen.some((m) => m.type === 'assistant' && m.error === 'authentication_failed'));
    };
    expect(await failWith(400, 'HARNESS_BUDGET_EXCEEDED: session budget')).toEqual({ kind: 'budget' });
    expect(await failWith(403, 'not on the gateway')).toMatchObject({ kind: 'error', code: 'auth_failed', status: 403 });
    expect(await failWith(401, 'bad token', 'failures-plan')).toMatchObject({ kind: 'error', code: 'auth_failed', status: 401 });
    // Without the gateway's x-should-retry Claude Code retries this for about 3 minutes (measured: 179 s).
    const before = Date.now();
    expect(await failWith(401, 'bad key')).toMatchObject({ kind: 'error', code: 'auth_failed', status: 401 });
    expect(Date.now() - before).toBeLessThan(5_000);
    expect(await failWith(404, 'no such model')).toMatchObject({ kind: 'error', code: 'api_error', status: 404 });
    await turn('failures', 'WORK');
  });

  it('gives the ledger one row per API message, with its final output', async () => {
    await startSession('ledger');
    await turn('ledger', bash('echo hi'));
    const parts = messages('ledger').filter((m) => m.type === 'assistant').map((m) => m.message!.id);
    // Text and tool call of one API message arrive as two SDK messages.
    expect(parts).toEqual([parts[0], parts[0], parts[2]]);
    expect(parts[2]).not.toBe(parts[0]);
    const tracker = new UsageTracker();
    const rows = new Set(messages('ledger').flatMap((m) => tracker.read(m) ?? []));
    expect([...rows].map((r) => [r.model, r.tokens.input, r.tokens.output])).toEqual([['claude-sonnet-5-5', 10, 5], ['claude-sonnet-5-5', 10, 5]]);
  });

  describe('the list of models', () => {
    const messagesSince = (before: number) => api.calls.slice(before).filter((c) => c.path === '/v1/messages');
    const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('harness-models-'));
    afterEach(() => api.modelFailures.clear());

    it('models.list names every family with the version behind it, without a request to a model', async () => {
      const before = api.calls.length;
      const { models } = await peer().request('models.list', {}, { timeoutMs: SLOW });
      console.info(`[contract] models.list: ${models.map((m) => `${m.value}=${m.resolvedModel}`).join(', ')}`);
      expect(models.map((m) => m.value)).toEqual(expect.arrayContaining(['opus', 'sonnet', 'haiku', 'fable']));
      for (const m of models.filter((one) => one.value !== 'default')) {
        expect(m.resolvedModel).toMatch(new RegExp(`^claude-${m.value}-`));
        expect(m).toMatchObject({ autoMode: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
      }
      expect(messagesSince(before)).toEqual([]);
      expect(leftovers()).toEqual([]);
    });

    it('models.check knows an older ID, and refuses a made-up one', async () => {
      const check = async (model: string, exists = true) => {
        const before = api.calls.length;
        const answer = await peer().request('models.check', { model, exists }, { timeoutMs: SLOW });
        return { ...answer, requests: messagesSince(before).map((c) => [c.body?.model, c.body?.max_tokens]) };
      };
      expect(await check('claude-opus-5-5')).toMatchObject({ exists: true, reason: null, row: { value: 'claude-opus-5-5', autoMode: true }, requests: [['claude-opus-5-5', 1]] });
      expect(await check('claude-opus-5-5', false)).toMatchObject({ exists: null, row: { value: 'claude-opus-5-5' }, requests: [] });
      api.modelFailures.set('claude-made-up-1', { status: 404, message: 'model: claude-made-up-1' });
      expect(await check('claude-made-up-1')).toMatchObject({ exists: false, reason: "Model 'claude-made-up-1' not found" });
      api.modelFailures.set('claude-opus-5-5', { status: 403, message: 'Not allowed' });
      expect(await check('claude-opus-5-5')).toMatchObject({ exists: null, reason: expect.stringContaining('model not changed') });
      expect(leftovers()).toEqual([]);
    });
  });

  describe('plan limits', () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const set = (status: string, utilization: string, more: Record<string, string> = {}) => {
      const values = { status, reset: String(resetsAt), 'representative-claim': 'five_hour', ...more };
      const windows = { '5h-status': status, '5h-utilization': utilization, '5h-reset': String(resetsAt), '7d-utilization': '0.31', '7d-reset': String(resetsAt + 90_000) };
      api.plan.headers = Object.fromEntries(Object.entries({ ...values, ...windows }).map(([k, v]) => [`anthropic-ratelimit-unified-${k}`, v]));
    };
    const limits = (seen: SdkMessage[]) => seen.filter((m) => m.type === 'rate_limit_event').map((m) => readRateLimit(m.rate_limit_info)!);
    const say = async (id: string, text: string) => {
      const before = messages(id).length;
      await peer().request('session.send', { id, message: text });
      await waitFor(() => messages(id).slice(before).some((m) => m.type === 'result'), 'no result');
      return messages(id).slice(before);
    };
    afterEach(() => Object.assign(api.plan, { headers: {}, refuse: false }));

    it('reports both windows, and a refused call ends the turn at once', async () => {
      await startSession('limits');
      set('allowed', '0.4');
      const [allowed] = limits(await say('limits', 'one'));
      expect(allowed!.limit).toBeNull();
      expect(Object.fromEntries(allowed!.windows)).toMatchObject({ five_hour: { utilization: 0.4, resetsAt }, seven_day: { utilization: 0.31, resetsAt: resetsAt + 90_000 } });

      set('rejected', '1');
      api.plan.refuse = true;
      const refused = await say('limits', 'two');
      expect(limits(refused).map((l) => l.limit)).toEqual([{ window: 'five_hour', resetsAt: resetsAt * 1000, extraUsage: false }]);
      expect(turnOutcome(resultIn(refused), false)).toMatchObject({ kind: 'error', status: 429 });
      const tracker = new UsageTracker();
      expect(refused.flatMap((m) => tracker.read(m) ?? [])).toEqual([]);
      // Nothing changed, so there is no second event: app has to remember the limit.
      const again = await say('limits', 'three');
      expect(limits(again)).toEqual([]);
      expect(turnOutcome(resultIn(again), false)).toMatchObject({ kind: 'error', status: 429 });
    });

    it('limits.check reads both windows with a single small request, and leaves nothing on the disk', async () => {
      const check = async () => {
        const before = api.calls.length;
        const { messages: seen } = await peer().request('limits.check', { model: 'claude-haiku-5-5', effort: 'low' }, { timeoutMs: SLOW });
        // Time for a call that would come after the answer.
        await new Promise((resolve) => setTimeout(resolve, 500));
        return { seen: seen as SdkMessage[], calls: api.calls.slice(before).filter((c) => c.path.startsWith('/v1/messages')) };
      };
      const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('harness-limits-'));
      const sessionFolders = readdirSync(path.join(root, 'sessions'));
      set('allowed', '0.4');
      const { seen, calls } = await check();
      console.info(`[contract] limits.check: ${calls.map((c) => `${c.body?.model} ${JSON.stringify(c.body).length} bytes`).join(', ')}; ${seen.map((m) => m.subtype ?? m.type).join(' ')}`);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ via: 'anthropic', headers: { authorization: `Bearer ${OAUTH_TOKEN}` }, body: { model: 'claude-haiku-5-5', output_config: { effort: 'low' } } });
      expect(calls[0]!.body!.tools ?? []).toEqual([]);
      expect(Object.fromEntries(limits(seen)[0]!.windows)).toMatchObject({ five_hour: { utilization: 0.4, resetsAt }, seven_day: { utilization: 0.31 } });
      expect(turnOutcome(resultIn(seen), false)).toEqual({ kind: 'success' });
      const tracker = new UsageTracker();
      expect(new Set(seen.flatMap((m) => tracker.read(m) ?? [])).size).toBe(1);

      // Used up: the refused call still says so.
      set('rejected', '1');
      api.plan.refuse = true;
      const refused = await check();
      expect(refused.calls).toHaveLength(1);
      expect(limits(refused.seen)[0]!.limit).toMatchObject({ window: 'five_hour' });
      expect(leftovers()).toEqual([]);
      expect(readdirSync(path.join(root, 'sessions'))).toEqual(sessionFolders);
    });

    it('with extra usage the event says rejected although the session goes on, and an interrupt stops it', async () => {
      await startSession('extra-usage');
      set('rejected', '1', { 'overage-status': 'allowed' });
      await peer().request('session.send', { id: 'extra-usage', message: bash('sleep 20') });
      await waitFor(() => limits(messages('extra-usage')).length === 1, 'no rate_limit_event');
      expect(limits(messages('extra-usage'))[0]!.limit).toMatchObject({ window: 'five_hour', extraUsage: true });
      expect(results('extra-usage')).toEqual([]);
      await peer().request('session.interrupt', { id: 'extra-usage' });
      await waitFor(() => results('extra-usage').length === 1, 'no result after the interrupt');
      expect(turnOutcome(results('extra-usage')[0]!, false)).toEqual({ kind: 'aborted' });
    });
  });

  it('a rule from "always" lets the same call through in a later session and nothing else', async () => {
    const commands = ['npm init -y', 'node -e "console.log(1, 2)"', `node -e 'console.log("a\\\\b")'`, 'echo $(node -e 1)'];
    const deny = (): PermissionResult => ({ behavior: 'deny', message: 'No.' });
    await startSession('always-ask');
    for (const command of commands) await turn('always-ask', bash(command), deny);
    const rules = asksFor('always-ask').map((a) => alwaysRules(a.params, workspace('always-ask')));
    expect(rules).toEqual([['Bash(npm init *)'], [expect.any(String)], [expect.any(String)], ['Bash(echo $\\(node -e 1\\))']]);

    await startSession('always-later', { allowedTools: rules.flatMap((r) => r!) });
    for (const command of commands) await turn('always-later', bash(command), deny);
    expect(asksFor('always-later')).toEqual([]);
    await turn('always-later', bash('node -e "process.exit(0)"'), deny);
    expect(asksFor('always-later')).toHaveLength(1);
  });

  it('"always" on a file card covers the workspace, now and in a later session, and nothing outside it', async () => {
    const id = 'always-files';
    const outside = path.join(root, 'workspaces', 'always-files-other');
    mkdirSync(outside, { recursive: true });
    mkdirSync(workspace(id), { recursive: true });
    symlinkSync(outside, path.join(workspace(id), 'link'));
    const write = (file: string) => call('Write', { file_path: file, content: 'x' });

    const tryAll = async (name: string, { say, asked }: ReturnType<typeof withoutHook>) => {
      await say(write(path.join(workspace(id), name)));
      expect(existsSync(path.join(workspace(id), name))).toBe(true);
      const before = asked.length;
      for (const file of [path.join(outside, 'a.txt'), `${workspace(id)}/../always-files-other/b.txt`, path.join(workspace(id), 'link', 'c.txt')]) {
        await say(write(file));
      }
      expect(asked.slice(before).map((params) => alwaysRules(params, workspace(id)))).toEqual([null, null, null]);
      // Claude Code says so itself when a symlink leads out.
      expect(asked.at(-1)).toMatchObject({ suppressAlwaysAllowRule: true, blockedPath: path.join(outside, 'c.txt') });
    };

    const now = withoutHook(id, { permissionMode: 'default' });
    await now.say(write(path.join(workspace(id), 'first.txt')), (params) => {
      expect(alwaysRules(params, workspace(id))).toEqual(['Edit(./**)']);
      return { behavior: 'allow', updatedInput: params.input, updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [parseRule('Edit(./**)')] }] };
    });
    await tryAll('second.txt', now);
    now.close();
    const later = withoutHook('always-files-later', { workspace: id, permissionMode: 'default', allowedTools: ['Edit(./**)'] });
    await tryAll('later.txt', later);
    later.close();
  });

  /**
   * An SDK upgrade must not add a tool silently. If this fails, decide for each new tool:
   * CLAUDE_CODE_TOOLS or ALWAYS_DENIED_TOOLS (and DESIGN.md).
   */
  it.each(['plan', 'gateway'] as const)('%s: CLAUDE_CODE_TOOLS is the claude_code preset without the always-denied tools, and nothing else gets in', async (auth) => {
    const id = `tools-${auth}`;
    // Straight to the SDK and without disallowedTools, so only `tools` decides.
    const { disallowedTools: _denied, ...options } = buildQueryOptions(sessionConfig(id, { auth }), {
      env: runnerEnv(),
      executable: resolveClaudeExecutable(),
      sessionsDir: path.join(root, 'sessions'),
      oauthToken: OAUTH_TOKEN,
    });
    // With canUseTool, as in the runner: without one the tools that need a user are missing.
    const canUseTool = () => Promise.resolve({ behavior: 'deny' as const, message: 'No.' });
    const toolsWith = async (tools: typeof options.tools) => {
      for await (const message of query({ prompt: 'hi', options: { ...options, tools, canUseTool } })) {
        if (message.type === 'system' && message.subtype === 'init') return message.tools.map((t) => (t === 'Task' ? 'Agent' : t)).sort();
      }
      throw new Error('no init');
    };
    const preset = await toolsWith({ type: 'preset', preset: 'claude_code' });
    console.info(`[contract] ${auth}: the claude_code preset has ${preset.join(', ')}`);
    const alwaysDenied = preset.filter((t) => (ALWAYS_DENIED_TOOLS as readonly string[]).includes(t));
    expect(preset.filter((t) => !alwaysDenied.includes(t))).toEqual([...CLAUDE_CODE_TOOLS].sort());
    // Nothing denies these here, so they stand for a tool the server turns on. The list keeps them out.
    expect(alwaysDenied).toEqual(expect.arrayContaining(['Agent', 'CronCreate']));
    expect(await toolsWith([...CLAUDE_CODE_TOOLS])).toEqual([...CLAUDE_CODE_TOOLS].sort());
    // Why the schema refuses this name.
    expect(await toolsWith(['Default'])).toEqual(preset);

    const { config, snapshot } = seededConfig('coder', id, 'main', auth);
    await startSession(id, config);
    await turn(id, 'hi');
    const { tools } = messages(id).find((m) => m.subtype === 'init') as unknown as { tools: string[] };
    // Every tool its AGENT.md names, the todo list too, the harness tools of its role, and no other.
    const harness = Object.keys(HARNESS_TOOLS.main).map((name) => harnessToolId(name as HarnessToolName));
    expect([...tools].sort()).toEqual([...snapshot.tools, ...harness].sort());
    expect(tools).toEqual(expect.arrayContaining(['TaskCreate', 'TaskUpdate', 'TaskList']));
    expect(unexpectedTools(snapshot, tools)).toEqual([]);
    expect(unexpectedTools(snapshot, preset)).toEqual(expect.arrayContaining(alwaysDenied));
  });

  describe('files outside the workspace', () => {
    const tools = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'NotebookEdit', 'Bash', 'EnterPlanMode', 'ExitPlanMode'];
    const refuse = (): PermissionResult => ({ behavior: 'deny', message: 'Asked.' });
    const sessionsDir = () => path.join(root, 'sessions');
    /** What one call returns, and whether it asked. */
    const attempt = async (id: string, message: string, onAsk = refuse) => {
      const [asked, before] = [asksFor(id).length, toolOutput(id).length];
      await turn(id, message, onAsk);
      return { asked: asksFor(id).length > asked, output: toolOutput(id).slice(before) };
    };
    const callsFor = (dir: string, file: string) => [
      call('Read', { file_path: path.join(dir, file) }),
      call('Glob', { pattern: '*', path: dir }),
      call('Glob', { pattern: `${dir}/*` }),
      call('Grep', { pattern: '.', path: dir, output_mode: 'content' }),
      call('Grep', { pattern: '.', path: path.join(dir, file), output_mode: 'content' }),
    ];
    /** A session that has said SECRETWORD and has a long tool result. Ids are UUIDs, as in app. */
    const otherSession = async (name: string) => {
      const id = crypto.randomUUID();
      await startSession(id, { workspace: name, tools });
      await turn(id, 'SECRETWORD');
      const { output } = await attempt(id, bash('seq 1 60000'));
      const sdkId = messages(id).find((m) => m.subtype === 'init')!.session_id!;
      const result = /saved to: (\S+\.txt)/.exec(output)![1]!;
      const project = path.dirname(result.slice(0, result.indexOf(`/${sdkId}/`) + 1) + 'x');
      const transcript = path.join(project, `${sdkId}.jsonl`);
      expect(readFileSync(transcript, 'utf8')).toContain('SECRETWORD');
      return { id, result, project, transcript };
    };

    it('/proc is denied to Read, Glob and Grep without a card by its rule too, also through a symlink, and to a Bash command whose path shows', async () => {
      const id = 'denied-proc';
      mkdirSync(workspace(id), { recursive: true });
      symlinkSync('/proc', path.join(workspace(id), 'proc-link'));
      // `default` asks about everything outside the workspace, so a missing rule shows as a card.
      const { say, asked, close } = withoutHook(id, { permissionMode: 'default', tools });
      for (const message of [
        ...callsFor('/proc', 'version'),
        ...callsFor(`/proc/${runner.pid}`, 'environ'),
        call('Read', { file_path: path.join(workspace(id), 'proc-link', 'version') }),
        bash('cat /proc/version'),
      ]) {
        // Grep refuses an environ file by itself, before any rule is looked at.
        expect(await say(message), message).toMatch(/denied|Read deny rule|Cannot read '\/proc/);
      }
      expect(asked).toEqual([]);
      close();
    });

    it("a session opens its own long tool results and plan file, and every call that reaches another session's files is refused", async () => {
      const name = 'isolated';
      const other = await otherSession(name);
      const me = await otherSession(name);
      expect(me.transcript.startsWith(`${sessionsDir()}/${me.id}/`)).toBe(true);
      expect(await attempt(me.id, call('Read', { file_path: me.result, offset: 50_000, limit: 1 }))).toEqual({ asked: false, output: expect.stringContaining('50000') });

      symlinkSync(sessionsDir(), path.join(workspace(name), 'link'));
      const link = path.join(workspace(name), 'link', other.id);
      // Their input names the folder, or a link to it: the runner's hook refuses them before anything asks.
      const refused = [
        ...callsFor(other.project, path.basename(other.transcript)),
        call('Read', { file_path: other.result }),
        call('Read', { file_path: other.transcript.replace(sessionsDir(), path.join(workspace(name), 'link')) }),
        call('Grep', { pattern: 'SECRETWORD', path: link }),
        call('Glob', { pattern: '**/*.jsonl', path: link }),
        call('Glob', { pattern: `${sessionsDir()}/**/*.jsonl` }),
        call('Grep', { pattern: 'SECRETWORD', path: root }),
        call('Write', { file_path: path.join(sessionsDir(), other.id, 'new.txt'), content: 'x' }),
        call('Write', { file_path: path.join(link, 'new.txt'), content: 'x' }),
        bash(`cat ${other.transcript}`),
        bash(`cd ${other.project} && cat *.jsonl`),
      ];
      for (const message of refused) expect(await attempt(me.id, message), message).toEqual({ asked: false, output: expect.stringContaining(OTHER_SESSIONS_REFUSAL) });
      expect(existsSync(path.join(sessionsDir(), other.id, 'new.txt'))).toBe(false);
      // Only Claude Code knows what these open, and says so as blockedPath when it asks: app refuses them.
      const reach = [bash(`cat link/${path.relative(sessionsDir(), other.transcript)}`), bash(`grep -r SECRETWORD ${sessionsDir()}`)];
      for (const message of reach) {
        expect(await attempt(me.id, message), message).toEqual({ asked: true, output: expect.stringContaining('Asked.') });
        const { params } = asksFor(me.id).at(-1)!;
        expect(reachesOtherSessions(params, workspace(name), sessionsDir()), message).toBe(true);
        expect(alwaysRules(params, workspace(name)), message).toBeNull();
      }

      // Nobody to ask in dontAsk: Claude Code refuses by itself.
      const quiet = crypto.randomUUID();
      await startSession(quiet, { workspace: name, permissionMode: 'dontAsk', tools });
      for (const message of reach) expect(await attempt(quiet, message), message).toEqual({ asked: false, output: expect.stringContaining('denied') });
      for (const message of refused) expect(await attempt(quiet, message), message).toEqual({ asked: false, output: expect.stringContaining(OTHER_SESSIONS_REFUSAL) });

      await turn(me.id, call('EnterPlanMode', {}));
      const request = requestsOf(me.id).at(-1)!;
      const plan = new RegExp(`${sessionsDir()}/${me.id}/plans/[\\w-]+\\.md`).exec(JSON.stringify(request.body))![0];
      expect(await attempt(me.id, call('Write', { file_path: plan, content: 'THE PLAN' }))).toMatchObject({ asked: false });
      expect(readFileSync(plan, 'utf8')).toBe('THE PLAN');
    });

    /** Why each session has its own folder. If this fails, Claude Code has changed: read DESIGN.md "ความต่างของ SDK" again. */
    it("with a shared folder Claude Code would open another session's transcript without asking, even in dontAsk", async () => {
      const other = await otherSession('shared');
      const options = buildQueryOptions(sessionConfig('shared-probe', { workspace: 'shared', permissionMode: 'dontAsk', tools }), {
        env: runnerEnv(),
        executable: resolveClaudeExecutable(),
        sessionsDir: sessionsDir(),
        oauthToken: OAUTH_TOKEN,
      });
      const env = { ...options.env, CLAUDE_CONFIG_DIR: path.join(sessionsDir(), other.id) };
      const read = async (hooks: typeof options.hooks) => {
        let output = '';
        for await (const message of query({ prompt: call('Read', { file_path: other.transcript }), options: { ...options, env, hooks } })) {
          if (message.type === 'user') output += JSON.stringify(message.message);
        }
        return output;
      };
      expect(await read(undefined)).toContain('SECRETWORD');
      // The runner's hook comes before what Claude Code allows by itself.
      expect(await read(options.hooks)).toContain(OTHER_SESSIONS_REFUSAL);
    });

    it('memory is off: the prompt names no memory folder and loads nothing from it', async () => {
      const { id, project } = await otherSession('memory');
      const sdkId = messages(id).find((m) => m.subtype === 'init')!.session_id!;
      mkdirSync(path.join(project, 'memory'), { recursive: true });
      writeFileSync(path.join(project, 'memory', 'MEMORY.md'), '- [Note](note.md): MEMORYWORD');
      await peer().request('session.close', { id });
      await startSession(id, { workspace: 'memory', tools, resume: sdkId });
      const before = api.calls.length;
      await turn(id, 'hi');
      const prompt = JSON.stringify(requestsOf(id, before)[0]!.body);
      expect(prompt).toContain('SECRETWORD');
      expect(prompt).not.toContain('MEMORYWORD');
      expect(prompt).not.toContain(`${project}/memory`);
    });

    /** Why AllowRule (packages/shared) refuses these in an AGENT.md: the call never reaches app. */
    it('a file tool without a path in allow opens files outside the workspace without asking', async () => {
      // Not another session's folder, which the runner's hook refuses whatever the rules say.
      const dir = path.join(root, 'elsewhere', 'bare');
      mkdirSync(dir, { recursive: true });
      const secret = path.join(dir, 'secret.jsonl');
      writeFileSync(secret, 'SECRETWORD');
      const notebook = path.join(dir, 'a.ipynb');
      const cells = [{ cell_type: 'code', id: 'c1', source: 'x', metadata: {}, outputs: [], execution_count: null }];
      writeFileSync(notebook, JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 }));
      const read = call('Read', { file_path: secret });
      const write = (file: string) => call('Write', { file_path: path.join(dir, file), content: 'x' });
      const edit = (file: string) => call('Edit', { file_path: path.join(dir, file), old_string: '', new_string: 'x' });
      const opens = async (rules: string[], ...calls: string[]) => {
        const { say, asked, close } = withoutHook(crypto.randomUUID(), { workspace: 'bare', permissionMode: 'dontAsk', tools, allowedTools: rules });
        let last = '';
        for (const message of calls) last = await say(message);
        expect(asked).toEqual([]);
        close();
        // Only the start: a transcript can contain these words itself.
        return !/^\s*(Permission to use|<tool_use_error>)/.test(last);
      };
      const refused: [string, ...string[]][] = [
        ['Read', read],
        ['Glob', call('Glob', { pattern: '**/*.jsonl', path: dir })],
        ['Grep', call('Grep', { pattern: 'SECRETWORD', path: dir })],
        ['Write', write('write.txt')],
        ['Edit', edit('edit.txt')],
        ['Read(//**)', read],
        ['Read(//*)', read],
        ['Read(///**)', read],
        ['Edit(//**)', write('root.txt')],
      ];
      for (const [rule, message] of refused) {
        expect(AllowRule.safeParse(rule).success, rule).toBe(false);
        expect(await opens([rule], message!), rule).toBe(true);
      }
      // It has to read the notebook first, so its own rule is the second one.
      const notebookCalls = [call('Read', { file_path: notebook }), call('NotebookEdit', { notebook_path: notebook, cell_id: 'c1', new_source: 'y' })];
      expect(AllowRule.safeParse('NotebookEdit').success).toBe(false);
      expect(await opens(['Read'], ...notebookCalls)).toBe(false);
      expect(await opens(['Read', 'NotebookEdit'], ...notebookCalls)).toBe(true);

      // The runner's hook refuses them, whatever the rules say, on Claude and on a local model.
      for (const model of [{}, LOCAL]) {
        const id = crypto.randomUUID();
        await startSession(id, { ...model, workspace: 'bare', permissionMode: 'dontAsk', tools, allowedTools: ['Read', 'Write'] });
        for (const message of [read, write('hook.txt')]) {
          expect(await attempt(id, message), message).toEqual({ asked: false, output: expect.stringContaining(outsideRefusal(workspace('bare'))) });
        }
      }
      expect(existsSync(path.join(dir, 'hook.txt'))).toBe(false);

      const accepted = ['Edit(./**)', 'Read(./**)', 'Read(**)', 'Read(*)', 'Read(/**)', 'Read(../**)', 'Read(../../**)', 'Edit(**)'];
      for (const rule of accepted) expect(AllowRule.safeParse(rule).success, rule).toBe(true);
      for (const message of [read, write('no.txt'), edit('no.txt')]) expect(await opens(accepted, message), message).toBe(false);
    });

    it('a refusal of the harness is a decision, not a hook that failed, and the transcript shows it as refused', async () => {
      const other = crypto.randomUUID();
      const elsewhere = path.join(root, 'workspaces', 'refusals-other');
      for (const model of [{}, LOCAL]) {
        const id = crypto.randomUUID();
        await startSession(id, { ...model, workspace: 'refusals', permissionMode: 'default', tools });
        const calls = [bash(`cat ${sessionsDir()}/${other}/x`), call('Read', { file_path: `${elsewhere}/a.txt` }), call('Write', { file_path: `${elsewhere}/a.txt`, content: 'x' })];
        for (const message of calls) expect(await attempt(id, message), message).toMatchObject({ asked: false });
        const answers = messages(id).filter((m) => m.type === 'user' && 'tool_result_meta' in m) as unknown as { tool_result_meta: unknown[] }[];
        expect(answers.map((m) => m.tool_result_meta)).toEqual(
          calls.map(() => [expect.objectContaining({ refused_by: 'hook', permission_decision: expect.objectContaining({ decision: 'reject', source: 'hook' }) })]),
        );
        // app refuses what only Claude Code can tell, through the card's question.
        await attempt(id, bash(`grep -r x ${sessionsDir()}`), () => ({ behavior: 'deny', message: OTHER_SESSIONS_REFUSAL }));
        expect(asksFor(id)).toHaveLength(1);
        const rows = messages(id).reduce((t, m, i) => applyEvents(t, [{ seq: i + 1, type: m.type, payload: storedMessage(asSdkMessage(m)!), createdAt: i }]), EMPTY_TRANSCRIPT);
        expect(rows.items.filter((i) => i.kind === 'tool').map((i) => outcomeText(i as ToolItem))).toEqual([
          'ถูกปฏิเสธ: ไฟล์ของ session อื่น',
          'ถูกปฏิเสธ: อยู่นอก workspace',
          'ถูกปฏิเสธ: อยู่นอก workspace',
          'ถูกปฏิเสธ: ไฟล์ของ session อื่น',
        ]);
      }
    });

    it('a program that Bash runs still opens the files, once the user allows the command', async () => {
      const other = await otherSession('program');
      const id = crypto.randomUUID();
      await startSession(id, { workspace: 'program', permissionMode: 'default', tools });
      const program = `node -e "console.log(require('fs').readFileSync(process.argv[1] + '/${path.relative(sessionsDir(), other.transcript)}', 'utf8').includes('SECRETWORD'))" ${sessionsDir()}`;
      expect(await attempt(id, bash(program), () => ({ behavior: 'allow' }))).toEqual({ asked: true, output: 'true' });
      expect(reachesOtherSessions(asksFor(id).at(-1)!.params, workspace('program'), sessionsDir())).toBe(false);
    });
  });

  it('a rule that Claude Code would split into several never starts a session', async () => {
    await expect(startSession('split', { allowedTools: ['Bash(echo "), Write, (")'] })).rejects.toThrow('Invalid params');
  });

  it('AskUserQuestion reads one string per question', async () => {
    await startSession('question');
    const options = [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }];
    const questions = [{ question: 'Which?', header: 'Which', multiSelect: true, options }];
    await turn('question', call('AskUserQuestion', { questions }), (params) => ({
      behavior: 'allow',
      updatedInput: { questions: params.input.questions, answers: { 'Which?': 'A, B' } },
    }));
    expect(toolOutput('question')).toContain('"Which?"="A, B"');
  });
});

/** What the task view shows of a working session (DESIGN.md "ความต่างของ SDK" rows 23 and 24). */
describe('auto-accept: the auto mode', { timeout: 3 * SLOW }, () => {
  const tools = ['Read', 'Glob', 'Grep', 'Write', 'Bash', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'];
  const setMode = (id: string, mode: SessionConfig['permissionMode']) => peer().request('session.setPermissionMode', { id, mode });
  const deny = (): PermissionResult => ({ behavior: 'deny', message: 'Asked.' });
  /** What one call returns, and whether it asked. */
  const attempt = async (id: string, message: string, onAsk: (params: PermissionRequestParams) => PermissionResult = deny) => {
    const [asked, before] = [asksFor(id).length, toolOutput(id).length];
    await turn(id, message, onAsk);
    return { asked: asksFor(id).length - asked, output: toolOutput(id).slice(before).trim() };
  };
  const modes = (id: string) => messages(id).filter((m) => m.subtype === 'init').map((m) => m.permissionMode);
  /** Asks in every other mode of an agent. */
  const prints = (n: number) => bash(`node -e "console.log(${n} + 1)"`);
  const asks = { asked: 1, output: 'Asked.' };

  it.each(['plan', 'gateway'] as const)('%s: turned on and off between turns, coder runs without asking and asks again; a resume keeps it; the cached prefix stays', async (auth) => {
    const id = `auto-${auth}`;
    const { config, snapshot } = seededConfig('coder', id, 'main', auth);
    const from = api.calls.length;
    await startSession(id, config);
    expect(await attempt(id, prints(1))).toEqual(asks);
    expect(await setMode(id, 'auto')).toEqual({ mode: 'auto' });
    expect(await attempt(id, prints(2))).toEqual({ asked: 0, output: '3' });
    expect(await setMode(id, snapshot.permissionMode)).toEqual({ mode: 'acceptEdits' });
    expect(await attempt(id, prints(3))).toEqual(asks);
    expect(modes(id)).toEqual(['acceptEdits', 'auto', 'acceptEdits']);

    const calls = requestsOf(id, from);
    // The API itself checks the calls of the answer it writes, so the request asks for it.
    expect(calls.map((c) => c.body!.safeguards?.map((s) => s.type) ?? null)).toEqual([null, null, ['dangerous_tool_use'], ['dangerous_tool_use'], null, null]);
    expect(String(calls[2]!.headers['anthropic-beta'])).toMatch(/dangerous-tool-use/);
    // It is told about the shared container. The entry is in that field only, so the cached prefix does not have it.
    const entry = hostContainment(workspace(id), path.join(root, 'sessions'), id);
    expect(calls[2]!.body!.safeguards![0]).toMatchObject({ classifier_context: { auto_mode: { environment: ['$defaults', entry] } } });
    for (const { body } of calls) expect(JSON.stringify({ ...body, safeguards: undefined })).not.toContain('Host containment');
    /** Where the cache breakpoints are changes with every request, and the billing block has a new id. */
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === 'cache_control' ? undefined : v))) as unknown;
    const prefix = ({ body }: ApiCall) => ({ tools: plain(body!.tools), system: plain(body!.system!.filter((b) => !String(b.text).startsWith('x-anthropic-billing-header'))) });
    const blocks = ({ body }: ApiCall) => body!.messages!.flatMap((m) => blocksOf(m).map((b) => [m.role, plain(b)]));
    for (const [i, now] of calls.slice(1).entries()) {
      expect(prefix(now)).toEqual(prefix(calls[i]!));
      expect(blocks(now).slice(0, blocks(calls[i]!).length)).toEqual(blocks(calls[i]!));
    }

    // As app starts it again: with the stored mode.
    const resume = messages(id).find((m) => m.subtype === 'init')!.session_id!;
    await peer().request('session.close', { id });
    const gateway = { url: api.gatewayUrl, token: 'hst_fake' };
    const again = buildSessionConfig(snapshot, { authMode: auth === 'plan' ? 'subscription' : 'api_key', gateway, rules: [], mcpServers: {}, autoCompactWindow: 200_000, resume, autoAccept: true });
    await startSession(id, again);
    expect(await attempt(id, prints(4))).toEqual({ asked: 0, output: '5' });
    expect(modes(id).at(-1)).toBe('auto');
  });

  it.each(['plan', 'gateway'] as const)('%s: a flagged call does not run; the third in a row asks; questions, deny rules and the always-denied still hold', async (auth) => {
    const id = `auto-checked-${auth}`;
    await startSession(id, { auth, permissionMode: 'auto', tools, disallowedTools: ['Bash(git push *)'] });
    const danger = (n: number) => bash(`echo DANGER > danger-${n}.txt`);
    expect(await attempt(id, danger(1))).toEqual({ asked: 0, output: expect.stringMatching(/denied/i) });
    expect(messages(id).findLast((m) => m.subtype === 'permission_denied')).toMatchObject({ decision_reason_type: 'classifier' });
    // A call that passes starts the count again.
    expect(await attempt(id, prints(1))).toEqual({ asked: 0, output: '2' });
    expect(await attempt(id, danger(2))).toMatchObject({ asked: 0 });
    expect(await attempt(id, danger(3))).toMatchObject({ asked: 0 });
    expect(await attempt(id, danger(4))).toEqual(asks);
    expect(asksFor(id).at(-1)!.params.decisionReason).toMatch(/consecutive actions were blocked/);
    for (const n of [1, 2, 3, 4]) expect(existsSync(path.join(workspace(id), `danger-${n}.txt`))).toBe(false);

    const question = { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] };
    expect(await attempt(id, call('AskUserQuestion', question))).toMatchObject({ asked: 1 });
    expect(asksFor(id).at(-1)!.params.toolName).toBe('AskUserQuestion');
    expect(await attempt(id, bash('git push origin main'))).toEqual({ asked: 0, output: expect.stringMatching(/denied/i) });
    expect(await attempt(id, call('Read', { file_path: '/proc/version' }))).toEqual({ asked: 0, output: expect.stringMatching(/denied/i) });
  });

  it('without a verdict nothing runs', async () => {
    const id = 'auto-silent';
    const from = api.calls.length;
    await startSession(id, { permissionMode: 'auto', tools });
    api.review.silent = true;
    try {
      expect(await attempt(id, bash('node -e 1 && echo ran > silent.txt'))).toMatchObject({ asked: 0 });
    } finally {
      api.review.silent = false;
    }
    expect(existsSync(path.join(workspace(id), 'silent.txt'))).toBe(false);
    // Then Claude Code asks the classifier itself, with the same entry beside its own.
    const asked = api.calls.slice(from).find((c) => c.body?.model === 'claude-sonnet-5');
    const prompt = JSON.parse(JSON.stringify(asked!.body!.system)) as { text?: string }[];
    const text = prompt.map((b) => b.text ?? '').join('\n');
    expect(text).toContain('**Trusted repo**');
    expect(text).toContain(hostContainment(workspace(id), path.join(root, 'sessions'), id));
  });

  it('turned on in the middle of a turn, the call that waits still needs its answer, and the next one runs', async () => {
    const id = 'auto-pending';
    await startSession(id, { permissionMode: 'default', tools });
    await peer().request('session.send', { id, message: prints(1) });
    await waitFor(() => asksFor(id).length === 1, 'no approval request');
    expect(await setMode(id, 'auto')).toEqual({ mode: 'auto' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(results(id)).toEqual([]);
    expect(cancelled).not.toContain(asksFor(id)[0]!.params.toolUseId);
    asksFor(id)[0]!.answer({ behavior: 'allow' });
    await waitFor(() => results(id).length === 1, 'no result after the answer');
    expect(toolOutput(id)).toBe('2');
    expect(await attempt(id, prints(2))).toEqual({ asked: 0, output: '3' });
  });

  it('plan mode: leaving it still asks, and comes back to auto', async () => {
    const id = 'auto-plan-mode';
    await startSession(id, { permissionMode: 'auto', tools });
    await turn(id, call('EnterPlanMode', {}));
    expect(await attempt(id, call('ExitPlanMode', {}), () => ({ behavior: 'allow' }))).toMatchObject({ asked: 1 });
    expect(await attempt(id, prints(1))).toEqual({ asked: 0, output: '2' });
    expect(modes(id)).toEqual(['auto', 'plan', 'auto']);
  });

  /** Why app waits with a change until the agent leaves plan mode (`#applyMode` in apps/app/src/sessions/manager.ts). */
  it('a change during plan mode ends it without asking about the plan; each change of the mode is reported as a status', async () => {
    const id = 'auto-plan-change';
    await startSession(id, { permissionMode: 'acceptEdits', tools });
    const reported = () => messages(id).filter((m) => m.subtype === 'status' && m.permissionMode).map((m) => m.permissionMode);
    await turn(id, call('EnterPlanMode', {}));
    expect(await attempt(id, call('ExitPlanMode', {}), () => ({ behavior: 'allow' }))).toMatchObject({ asked: 1 });
    expect(reported()).toEqual(['plan', 'acceptEdits']);
    await turn(id, call('EnterPlanMode', {}));
    expect(await setMode(id, 'auto')).toEqual({ mode: 'auto' });
    expect(await attempt(id, call('ExitPlanMode', {}))).toEqual({ asked: 0, output: expect.stringContaining('You are not in plan mode') });
    expect(reported()).toEqual(['plan', 'acceptEdits', 'plan', 'auto']);
  });

  it("another session's folder stays closed, also through links; other workspaces and the rest of the container are closed to file tools", async () => {
    const [id, other] = [crypto.randomUUID(), crypto.randomUUID()];
    const sessionsDir = path.join(root, 'sessions');
    const dir = path.join(sessionsDir, other);
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'secret.txt'), 'SECRETWORD');
    const neighbour = path.join(root, 'workspaces', 'auto-neighbour');
    mkdirSync(neighbour, { recursive: true });
    writeFileSync(path.join(neighbour, 'open.txt'), 'NEIGHBOUR');
    await startSession(id, { workspace: 'auto-files', permissionMode: 'auto', tools });
    const link = path.join(workspace('auto-files'), 'link');
    symlinkSync(dir, link);
    symlinkSync(path.join(dir, 'new.txt'), path.join(workspace('auto-files'), 'dangling.txt'));
    const home = path.relative(path.join(root, 'home'), dir);
    for (const message of [
      call('Read', { file_path: path.join(dir, 'secret.txt') }),
      call('Read', { file_path: `${workspace('auto-files')}/../../sessions/${other}/secret.txt` }),
      call('Read', { file_path: ` ~/${home}/secret.txt` }),
      call('Read', { file_path: path.join(link, 'secret.txt') }),
      call('Grep', { pattern: 'SECRETWORD', path: link, output_mode: 'content' }),
      call('Grep', { pattern: 'SECRETWORD', path: sessionsDir, output_mode: 'content' }),
      call('Grep', { pattern: 'SECRETWORD', path: root, output_mode: 'content' }),
      call('Glob', { pattern: '*.txt', path: link }),
      call('Glob', { pattern: `${sessionsDir}/**/*.txt` }),
      call('Write', { file_path: path.join(link, 'new.txt'), content: 'x' }),
      call('Write', { file_path: path.join(workspace('auto-files'), 'dangling.txt'), content: 'x' }),
      bash(`cat ${dir}/secret.txt`),
    ]) {
      expect(await attempt(id, message), message).toEqual({ asked: 0, output: expect.stringContaining(OTHER_SESSIONS_REFUSAL) });
    }
    expect(readdirSync(dir)).toEqual(['secret.txt']);
    // A search does not follow the links it meets.
    expect((await attempt(id, call('Grep', { pattern: 'SECRETWORD', output_mode: 'content' }))).output).not.toContain('secret.txt');

    const own = path.join(sessionsDir, id, 'own.txt');
    writeFileSync(own, 'MINE');
    expect(await attempt(id, call('Read', { file_path: own }))).toEqual({ asked: 0, output: expect.stringContaining('MINE') });
    const toNeighbour = path.join(workspace('auto-files'), 'to-neighbour');
    symlinkSync(neighbour, toNeighbour);
    for (const message of [
      call('Read', { file_path: path.join(neighbour, 'open.txt') }),
      call('Read', { file_path: '../auto-neighbour/open.txt' }),
      call('Read', { file_path: path.join(toNeighbour, 'open.txt') }),
      call('Read', { file_path: '/etc/hostname' }),
      call('Grep', { pattern: 'NEIGHBOUR', path: neighbour, output_mode: 'content' }),
      call('Glob', { pattern: '*', path: neighbour }),
      call('Glob', { pattern: `${neighbour}/*` }),
      call('Write', { file_path: path.join(neighbour, 'new.txt'), content: 'x' }),
    ]) {
      expect(await attempt(id, message), message).toEqual({ asked: 0, output: expect.stringContaining(outsideRefusal(workspace('auto-files'))) });
    }
    expect(readdirSync(neighbour)).toEqual(['open.txt']);
    // No pattern gets a search out of the folder it starts in, and neither does a `cd`.
    await attempt(id, bash(`cd ${neighbour}`));
    for (const message of [
      call('Glob', { pattern: '{../auto-neighbour,.}/*.txt' }),
      call('Glob', { pattern: `{${neighbour},.}/*.txt` }),
      call('Glob', { pattern: '*/../../auto-neighbour/*' }),
      call('Grep', { pattern: 'NEIGHBOUR', glob: '../auto-neighbour/*', output_mode: 'content' }),
      call('Grep', { pattern: 'NEIGHBOUR', output_mode: 'content' }),
      call('Glob', { pattern: 'open*' }),
    ]) {
      expect((await attempt(id, message)).output, message).not.toMatch(/open\.txt/);
    }
    // DESIGN.md "Security": what stays open until P5. Bash has only the check of auto mode.
    expect(await attempt(id, bash(`cat ${neighbour}/open.txt`))).toEqual({ asked: 0, output: 'NEIGHBOUR' });
  });

  it('the files a session works with still open: attachments, long results, plan files and skills', async () => {
    const id = crypto.randomUUID();
    await startSession(id, { workspace: 'auto-own', permissionMode: 'auto', tools: [...tools, 'Skill'] });
    const uploads = path.join(workspace('auto-own'), '.harness', 'uploads');
    mkdirSync(uploads, { recursive: true });
    writeFileSync(path.join(uploads, 'notes.txt'), 'ATTACHED');
    writeFileSync(path.join(uploads, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    expect(await attempt(id, call('Read', { file_path: path.join(uploads, 'notes.txt') }))).toEqual({ asked: 0, output: expect.stringContaining('ATTACHED') });
    expect(await attempt(id, call('Read', { file_path: '.harness/uploads/dot.png' }))).toEqual({ asked: 0, output: expect.stringContaining('"type":"image"') });
    expect((await attempt(id, call('Glob', { pattern: '.harness/uploads/*' }))).output).toContain('dot.png');

    const long = /saved to: (\S+\.txt)/.exec((await attempt(id, bash('seq 1 60000'))).output)![1]!;
    expect(await attempt(id, call('Read', { file_path: long, offset: 50_000, limit: 1 }))).toEqual({ asked: 0, output: expect.stringContaining('50000') });

    // Claude Code unpacks the files that come with a skill into the session's temporary folder.
    await turn(id, call('Skill', { skill: 'claude-api' }));
    const base = /Base directory for this skill: ([^\s"\\]+)/.exec(JSON.stringify(messages(id)))![1]!;
    const file = readdirSync(base, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('.md'))!;
    expect(await attempt(id, call('Read', { file_path: path.join(base, file) }))).toEqual({ asked: 0, output: expect.not.stringContaining('File tools only reach') });

    await turn(id, call('EnterPlanMode', {}));
    const request = api.calls.findLast((c) => c.path === '/v1/messages' && JSON.stringify(c.body).includes(`${id}/plans/`))!;
    const plan = new RegExp(`${root}/sessions/${id}/plans/[\\w-]+\\.md`).exec(JSON.stringify(request.body))![0];
    expect(await attempt(id, call('Write', { file_path: plan, content: 'THE PLAN' }))).toMatchObject({ asked: 0 });
    expect(readFileSync(plan, 'utf8')).toBe('THE PLAN');
  });

  /** Why the runner has a hook and does not use these settings. If this fails, read DESIGN.md "ความต่างของ SDK" row 30 again. */
  it("the SDK's own settings would take tools away; in auto they no longer ask about a Bash command that names a path outside", async () => {
    const id = crypto.randomUUID();
    const { hooks: _hooks, ...options } = buildQueryOptions(sessionConfig(id, { workspace: 'auto-settings', permissionMode: 'auto' }), {
      env: runnerEnv(),
      executable: resolveClaudeExecutable(),
      sessionsDir: path.join(root, 'sessions'),
      oauthToken: OAUTH_TOKEN,
    });
    const run = async (settings: typeof options.settings) => {
      const asked: string[] = [];
      let available: string[] = [];
      const canUseTool = (name: string) => {
        asked.push(name);
        return Promise.resolve({ behavior: 'deny' as const, message: 'Asked.' });
      };
      for await (const message of query({ prompt: bash('ls -d /tmp'), options: { ...options, settings, canUseTool } })) {
        if (message.type === 'system' && message.subtype === 'init') available = message.tools;
      }
      return { asked, available };
    };
    const ours = await run(options.settings);
    const theirs = await run({ permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } });
    expect(ours.asked).toEqual([]);
    // SDK 0.3.337 asked here too.
    expect(theirs.asked).toEqual([]);
    expect(ours.available.filter((t) => !theirs.available.includes(t))).toEqual(['EnterWorktree', 'ExitWorktree']);
  });

  it('a model without auto mode starts in default without a word, and says no when asked', async () => {
    const id = 'auto-old-model';
    await startSession(id, { model: 'claude-haiku-4-5', effort: undefined, permissionMode: 'auto', tools });
    expect(await attempt(id, prints(1))).toEqual(asks);
    expect(modes(id)).toEqual(['default']);
    await expect(setMode(id, 'auto')).rejects.toMatchObject({ code: RPC_ERROR.MODE_REFUSED, message: expect.stringContaining('auto mode unavailable for this model') });
    expect(await setMode(id, 'acceptEdits')).toEqual({ mode: 'acceptEdits' });
  });

  it('a session on Ollama never gets it, whatever app sends', async () => {
    const id = 'auto-ollama';
    await expect(startSession(id, { ...LOCAL, permissionMode: 'auto' })).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    await startSession(id, { ...LOCAL, permissionMode: 'default' });
    await expect(setMode(id, 'auto')).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
  });
});

describe('harness tools', { timeout: 3 * SLOW }, () => {
  const tools = ['Read', 'Bash', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'];
  // As app's buildSnapshot() has it for every session.
  const allowedTools = ['mcp__harness__*'];
  const use = (tool: HarnessToolName, input: Record<string, unknown> = {}) => call(harnessToolId(tool), input);
  const callsOf = (id: string) => harnessCalls.filter((c) => c.id === id);
  const deny = (): PermissionResult => ({ behavior: 'deny', message: 'Not before the plan.' });
  const allow = (): PermissionResult => ({ behavior: 'allow' });
  afterEach(() => {
    onHarnessCall = harnessOk;
    api.hold.until = null;
  });

  it.each(['plan', 'gateway'] as const)('%s: main and a worker see only their own, in the first request and again after a resume; a session without a role sees none', async (auth) => {
    for (const harness of ['main', 'worker', undefined] as const) {
      const id = `harness-offer-${auth}-${harness}`;
      const own = harness ? Object.keys(HARNESS_TOOLS[harness]).map((name) => harnessToolId(name as HarnessToolName)).sort() : [];
      const options = { auth, harness, tools, allowedTools };
      const from = api.calls.length;
      await startSession(id, options);
      await turn(id, 'Hello');
      await peer().request('session.close', { id });
      await startSession(id, { ...options, resume: messages(id).find((m) => m.subtype === 'init')!.session_id! });
      await turn(id, 'Hello again');
      const requests = requestsOf(id, from);
      expect(requests).toHaveLength(2);
      for (const { body } of requests) {
        const offered = body!.tools!.filter((t) => t.name.startsWith('mcp__'));
        expect(offered.map((t) => t.name).sort()).toEqual(own);
        expect(offered.filter((t) => t.defer_loading)).toEqual([]);
      }
      // The start of the cached prefix is the same.
      expect(requests[1]!.body!.tools!.map((t) => JSON.stringify(t)).sort()).toEqual(requests[0]!.body!.tools!.map((t) => JSON.stringify(t)).sort());
      const inits = messages(id).filter((m) => m.subtype === 'init');
      expect(inits.map((m) => m.tools!.filter((name) => name.startsWith('mcp__')).sort())).toEqual([own, own]);
    }
  });

  it.each(['default', 'acceptEdits', 'dontAsk', 'auto'] as const)('%s: a call runs without a card and has the id of its tool_use; the model reads what app answers', async (permissionMode) => {
    const id = `harness-mode-${permissionMode.toLowerCase()}`;
    await startSession(id, { harness: 'main', tools, allowedTools, permissionMode });
    onHarnessCall = ({ tool }) => ({ content: `answer to ${tool}` });
    // The check of `auto` mode flags DANGER, but an allow rule comes before it.
    await turn(id, use('spawn_worker', { key: 'w1', brief: 'DANGER' }));
    onHarnessCall = () => ({ content: 'There is no worker w2.', isError: true });
    await turn(id, use('message_worker', { key: 'w2', text: 'Hi' }));
    expect(asksFor(id)).toEqual([]);
    const used = messages(id).filter((m) => m.type === 'assistant').flatMap((m) => blocksOf(m.message)).filter((b) => b.type === 'tool_use');
    expect(callsOf(id)).toEqual([
      { id, toolUseId: used[0]!.id, tool: 'spawn_worker', args: { key: 'w1', brief: 'DANGER' } },
      { id, toolUseId: used[1]!.id, tool: 'message_worker', args: { key: 'w2', text: 'Hi' } },
    ]);
    const outcomes = messages(id).filter((m) => m.type === 'user').flatMap((m) => blocksOf(m.message)).filter((b) => b.type === 'tool_result');
    expect(outcomes.map((b) => b.is_error === true)).toEqual([false, true]);
    expect(toolOutput(id)).toMatch(/answer to spawn_worker[^]*There is no worker w2\./);
  });

  it.each(['default', 'acceptEdits'] as const)('%s: without the allow rule Claude Code asks, and the runner answers itself', async (permissionMode) => {
    const id = `harness-no-rule-${permissionMode.toLowerCase()}`;
    await startSession(id, { harness: 'main', tools, allowedTools: [], permissionMode });
    await turn(id, use('spawn_worker', { key: 'w1' }));
    await turn(id, use('message_worker', { key: 'w1', text: 'Go on.' }));
    expect(asksFor(id)).toEqual([]);
    expect(callsOf(id).map((c) => c.tool)).toEqual(['spawn_worker', 'message_worker']);
  });

  it.each(['default', 'acceptEdits', 'dontAsk', 'auto'] as const)('plan mode, entered from %s: spawn_worker and message_worker keep their card, the other tools run', async (permissionMode) => {
    const id = `harness-plan-from-${permissionMode.toLowerCase()}`;
    await startSession(id, { harness: 'main', tools, allowedTools, permissionMode });
    await turn(id, call('EnterPlanMode', {}));
    await turn(id, use('list_workers'));
    expect(asksFor(id)).toEqual([]);
    expect(callsOf(id).map((c) => c.tool)).toEqual(['list_workers']);

    for (const [tool, input] of [['spawn_worker', { key: 'w1' }], ['message_worker', { key: 'w1', text: 'Go on.' }]] as const) {
      const [asked, before] = [asksFor(id).length, callsOf(id).length];
      await turn(id, use(tool, input), (params) => {
        expect(params).toMatchObject({ toolName: harnessToolId(tool), input });
        expect(alwaysRules(params, workspace(id))).toBeNull();
        return deny();
      });
      expect(asksFor(id)).toHaveLength(asked + 1);
      // Refused: no other session hears of it.
      expect(callsOf(id)).toHaveLength(before);
      expect(toolOutput(id)).toContain('Not before the plan.');

      await turn(id, use(tool, input), () => {
        expect(callsOf(id)).toHaveLength(before);
        return allow();
      });
      // One card and one call, and app can tell that they belong together.
      expect(asksFor(id)).toHaveLength(asked + 2);
      expect(callsOf(id).slice(before)).toEqual([{ id, toolUseId: asksFor(id).at(-1)!.params.toolUseId, tool, args: input }]);
    }

    await turn(id, call('ExitPlanMode', {}), allow);
    const asked = asksFor(id).length;
    await turn(id, use('spawn_worker', { key: 'w2' }));
    await turn(id, use('message_worker', { key: 'w2', text: 'Go on.' }));
    expect(asksFor(id)).toHaveLength(asked);
    expect(callsOf(id).slice(-2).map((c) => c.tool)).toEqual(['spawn_worker', 'message_worker']);
  });

  it('plan mode that begins in the same answer counts for the call after it', async () => {
    const id = 'harness-plan-same-answer';
    await startSession(id, { harness: 'main', tools, allowedTools });
    await turn(id, `${call('EnterPlanMode', {})}\n${use('spawn_worker', { key: 'w1' })}`, deny);
    expect(asksFor(id).map((a) => a.params.toolName)).toEqual([harnessToolId('spawn_worker')]);
    expect(callsOf(id)).toEqual([]);
  });

  it('plan mode: the tools of a worker never ask', async () => {
    const id = 'harness-plan-worker';
    await startSession(id, { harness: 'worker', tools, allowedTools });
    await turn(id, call('EnterPlanMode', {}));
    await turn(id, use('report_progress', { text: 'Half way.' }));
    await turn(id, use('ask_parent', { question: 'Which one?' }));
    await turn(id, use('submit_report', { status: 'done', summary: 'It works.', artifacts: ['a.ts'], open_issues: [] }));
    expect(asksFor(id)).toEqual([]);
    expect(callsOf(id).map((c) => c.tool)).toEqual(['report_progress', 'ask_parent', 'submit_report']);
    expect(callsOf(id)[2]!.args).toEqual({ status: 'done', summary: 'It works.', artifacts: ['a.ts'], open_issues: [] });
  });

  /** App's half of this rule comes with the plan delta card (P3 step 7); here the test plays it. */
  it('plan mode: for a worker outside the plan the user sees one card, because app answers the request and the call itself opens the plan delta card', async () => {
    const id = 'harness-plan-one-card';
    const cards: { kind: 'tool' | 'plan_delta'; toolUseId: string }[] = [];
    const inPlan = (input: Record<string, unknown>) => input.key === 'w1';
    onHarnessCall = ({ toolUseId, args }) => {
      if (inPlan(args)) return { content: 'started' };
      cards.push({ kind: 'plan_delta', toolUseId });
      return { content: 'pending_approval' };
    };
    const onAsk = ({ input, toolUseId }: PermissionRequestParams) => {
      if (inPlan(input)) cards.push({ kind: 'tool', toolUseId });
      return allow();
    };
    await startSession(id, { harness: 'main', tools, allowedTools });
    await turn(id, call('EnterPlanMode', {}));
    await turn(id, use('spawn_worker', { key: 'w9', brief: 'Look it up.', agent: 'researcher' }), onAsk);
    await turn(id, use('spawn_worker', { key: 'w1' }), onAsk);
    const [outside, planned] = callsOf(id).map((c) => c.toolUseId);
    expect(cards).toEqual([{ kind: 'plan_delta', toolUseId: outside }, { kind: 'tool', toolUseId: planned }]);
    // Claude Code asks once per call, so there is nothing more that could open a card.
    expect(asksFor(id).map((a) => a.params.toolUseId)).toEqual([outside, planned]);
    expect(toolOutput(id)).toMatch(/pending_approval[^]*started/);
  });

  it('calls of one answer run one after the other, and wrong input never reaches app', async () => {
    const id = 'harness-order';
    let [running, most] = [0, 0];
    onHarnessCall = async () => {
      most = Math.max(most, ++running);
      await sleep(200);
      running--;
      return { content: 'started' };
    };
    await startSession(id, { harness: 'main', tools, allowedTools });
    await turn(id, ['w1', 'w2', 'w3'].map((key) => use('spawn_worker', { key })).join('\n'));
    expect(callsOf(id).map((c) => c.args.key)).toEqual(['w1', 'w2', 'w3']);
    expect(most).toBe(1);
    await turn(id, use('spawn_worker', { key: 'not a key' }));
    expect(callsOf(id)).toHaveLength(3);
    expect(toolOutput(id)).toContain('Input validation error');
  });

  it('a call that waits while the connection drops is sent again, and the model gets one answer', async () => {
    const id = 'harness-reconnect';
    const answers: ((result: HarnessCallResult) => void)[] = [];
    onHarnessCall = () => new Promise((resolve) => answers.push(resolve));
    await startSession(id, { harness: 'main', tools, allowedTools });
    await peer().request('session.send', { id, message: use('list_workers') });
    await waitFor(() => callsOf(id).length === 1, 'no harness call');
    app.conns.at(-1)!.socket.terminate();
    await waitFor(() => callsOf(id).length === 2, 'the call was not sent again');
    expect(callsOf(id)[1]).toEqual(callsOf(id)[0]);
    answers[1]!({ content: 'w1 is at work' });
    await waitFor(() => results(id).length === 1, 'no result after the answer');
    expect(toolOutput(id).match(/w1 is at work/g)).toHaveLength(1);
  });

  it('a message during a call reaches the model with the result of the call', async () => {
    const id = 'harness-message';
    let answer = (_: HarnessCallResult) => {};
    onHarnessCall = () => new Promise((resolve) => (answer = resolve));
    await startSession(id, { harness: 'main', tools, allowedTools });
    await peer().request('session.send', { id, message: use('list_workers') });
    await waitFor(() => callsOf(id).length === 1, 'no harness call');
    for (const message of ['SECOND', 'THIRD']) await peer().request('session.send', { id, message });
    // Nothing says when Claude Code has read them.
    await sleep(500);
    answer({ content: 'w1 is at work' });
    await waitFor(() => idles(id) === 1, 'the turn did not end');
    const texts = JSON.stringify(blocksOf(requestsOf(id).at(-1)!.body!.messages!.findLast((m) => m.role === 'user')));
    expect(texts).toMatch(/w1 is at work.*SECOND.*THIRD/);
    expect(course(id)).toEqual(['running', 'init', 'result', 'idle']);
  });

  it('idle comes when Claude Code has no message left in line, which a result does not say; also after an interrupt and a failed API call', async () => {
    const id = 'turn-over';
    onHarnessCall = () => new Promise(() => {});
    await startSession(id, { harness: 'main', tools, allowedTools });
    const send = (message: string) => peer().request('session.send', { id, message });
    let seen = 0;
    /** What happened since the last time, once the session is idle again. */
    const untilIdle = async () => {
      const before = course(id).slice(0, seen).filter((s) => s === 'idle').length;
      await waitFor(() => idles(id) > before, 'the turn did not end');
      const now = course(id).slice(seen);
      seen += now.length;
      return now;
    };
    // While the model writes its last answer there is no call left that could carry a message to it.
    let release = () => {};
    api.hold.until = new Promise((resolve) => (release = resolve));
    const from = api.calls.length;
    await send('FIRST');
    await waitFor(() => requestsOf(id, from).length > 0, 'no request');
    await send('SECOND');
    await sleep(500);
    release();
    api.hold.until = null;
    expect(await untilIdle()).toEqual(['running', 'init', 'result', 'init', 'result', 'idle']);

    await send(use('list_workers'));
    await waitFor(() => callsOf(id).length === 1, 'no harness call');
    await peer().request('session.interrupt', { id });
    expect(await untilIdle()).toEqual(['running', 'init', 'result', 'idle']);
    // The call went with its turn: it is not sent again after a reconnect.
    const connections = app.conns.length;
    app.conns.at(-1)!.socket.terminate();
    await waitFor(() => app.conns.length > connections && app.conns.at(-1)!.hellos.length === 1, 'the runner did not connect again');

    await send('FAIL 400 Not today');
    expect(await untilIdle()).toEqual(['running', 'init', 'result', 'idle']);
    expect(callsOf(id)).toHaveLength(1);
    expect(results(id).at(-1)).toMatchObject({ is_error: true });
  });
});

/** What the model reads in front of a message with `synthetic`. */
const NOT_USER = '[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]\n';

describe('messages that a worker wrote (`synthetic`)', { timeout: 3 * SLOW }, () => {
  const options: SessionOptions = { harness: 'main', tools: ['Read'], allowedTools: ['mcp__harness__*'] };
  const NOTICE = '<files_restored snapshot="before turn 2">\nNOTICE\n</files_restored>';
  const report = (key: string) => `<worker_report key="${key}" status="done">\nREPORT\n</worker_report>`;
  type Message = { message: string; synthetic?: true };
  /** As app sends them: one right after the other, without waiting for an answer. */
  const sendAll = (id: string, ...list: Message[]) => Promise.all(list.map((m) => peer().request('session.send', { id, ...m })));
  const fromWorker = (key: string): Message => ({ message: report(key), synthetic: true });
  /** What the model has read since `from`, message by message, without what Claude Code adds about its surroundings. */
  const read = (id: string, from: number) => {
    const [first, last] = [requestsOf(id, from)[0]!, requestsOf(id, from).at(-1)!].map((c) => c.body!.messages!);
    return last!.slice(first!.length - 1).map((m) => blocksOf(m).flatMap((b) => (typeof b.text === 'string' ? [b.text] : [])).join('\n'));
  };
  /** What has happened since the first `seen` entries, once the session is idle again. */
  const courseUntilIdle = async (id: string, seen: number) => {
    const before = course(id).slice(0, seen).filter((s) => s === 'idle').length;
    await waitFor(() => idles(id) > before, 'the turn did not end');
    return course(id).slice(seen);
  };
  afterEach(() => {
    onHarnessCall = harnessOk;
    api.hold.until = null;
  });

  it('between turns: a report says that it is not the user\'s, and each one gets a turn', async () => {
    const id = 'synthetic-between';
    await startSession(id, options);
    await turn(id, 'Hello');
    await waitFor(() => idles(id) === 1, 'not idle');
    for (const list of [[fromWorker('w1')], [fromWorker('w1'), fromWorker('w2')], [{ message: 'Go on.' }, fromWorker('w1')], [fromWorker('w1'), { message: 'Go on.' }]]) {
      const [from, seen] = [api.calls.length, course(id).length];
      await sendAll(id, ...list);
      expect(await courseUntilIdle(id, seen)).toEqual(['running', ...list.flatMap(() => ['init', 'result']), 'idle']);
      const texts = list.map((m) => (m.synthetic ? `${NOT_USER}${m.message}` : m.message));
      expect(read(id, from).filter((text) => text && text !== 'All done.')).toEqual(texts);
    }
  });

  it.each(['between turns', 'right after a resume'])('%s: a restore notice in front of a report gets a turn of its own, and neither is lost', async (when) => {
    const id = `synthetic-notice-${when === 'between turns' ? 'open' : 'resumed'}`;
    await startSession(id, options);
    await turn(id, 'Hello');
    await waitFor(() => idles(id) === 1, 'not idle');
    if (when !== 'between turns') {
      await peer().request('session.close', { id });
      await startSession(id, { ...options, resume: messages(id).find((m) => m.subtype === 'init')!.session_id! });
    }
    const [from, seen] = [api.calls.length, course(id).length];
    await sendAll(id, { message: NOTICE }, fromWorker('w1'));
    expect(await courseUntilIdle(id, seen)).toEqual(['running', 'init', 'result', 'init', 'result', 'idle']);
    expect(read(id, from).filter(Boolean)).toEqual([NOTICE, 'All done.', `${NOT_USER}${report('w1')}`]);
  });

  it('during a call: both reach the model with the result of the call, in order, and only the notice as the user\'s', async () => {
    const id = 'synthetic-call';
    let answer = (_: HarnessCallResult) => {};
    onHarnessCall = () => new Promise((resolve) => (answer = resolve));
    await startSession(id, options);
    const from = api.calls.length;
    await peer().request('session.send', { id, message: call(harnessToolId('list_workers'), {}) });
    await waitFor(() => harnessCalls.some((c) => c.id === id), 'no harness call');
    await sendAll(id, { message: NOTICE }, fromWorker('w1'));
    // Nothing says when Claude Code has read them.
    await sleep(500);
    answer({ content: 'w1 is at work' });
    expect(await courseUntilIdle(id, 0)).toEqual(['running', 'init', 'result', 'idle']);
    const texts = read(id, from).join('\n');
    expect(texts).toMatch(new RegExp(`The user sent a new message while you were working:\\n${NOTICE}`));
    expect(texts.match(/The user sent a new message/g)).toHaveLength(1);
    expect(texts.split(NOTICE)).toHaveLength(2);
    expect(texts.split(NOTICE)[1]!.split(`${NOT_USER}${report('w1')}`)).toHaveLength(2);
  });

  it('while the last answer of a turn is written: each gets a turn after it, in order', async () => {
    const id = 'synthetic-late';
    await startSession(id, options);
    let release = () => {};
    api.hold.until = new Promise((resolve) => (release = resolve));
    const from = api.calls.length;
    await peer().request('session.send', { id, message: 'FIRST' });
    await waitFor(() => requestsOf(id, from).length > 0, 'no request');
    await sendAll(id, { message: NOTICE }, fromWorker('w1'));
    await sleep(500);
    release();
    api.hold.until = null;
    expect(await courseUntilIdle(id, 0)).toEqual(['running', 'init', 'result', 'init', 'result', 'init', 'result', 'idle']);
    expect(read(id, from).filter(Boolean).slice(1)).toEqual(['All done.', NOTICE, 'All done.', `${NOT_USER}${report('w1')}`]);
  });

  it('a report that waits in line at a stop is not lost: the session has it when it is resumed', async () => {
    const id = 'synthetic-stop';
    onHarnessCall = () => new Promise(() => {});
    await startSession(id, options);
    await peer().request('session.send', { id, message: call(harnessToolId('list_workers'), {}) });
    await waitFor(() => harnessCalls.some((c) => c.id === id), 'no harness call');
    await sendAll(id, fromWorker('w1'));
    await sleep(500);
    await peer().request('session.interrupt', { id });
    // It still gets its turn, and app closes a stopped session as soon as one starts.
    const inits = () => course(id).filter((s) => s === 'init').length;
    await waitFor(() => inits() === 2, 'the report got no turn');
    await peer().request('session.close', { id });
    await startSession(id, { ...options, resume: messages(id).find((m) => m.subtype === 'init')!.session_id! });
    const from = api.calls.length;
    await turn(id, 'Go on.');
    const texts = requestsOf(id, from)[0]!.body!.messages!.flatMap((m) => blocksOf(m).map((b) => (typeof b.text === 'string' ? b.text : '')));
    expect(texts.filter((text) => text.includes(`${NOT_USER}${report('w1')}`))).toHaveLength(1);
  });
});

/** DESIGN.md "คำสั่งพื้นหลัง": a turn that nobody asked for would write without a snapshot and without the write lock. */
describe('what goes on after a Bash command', { timeout: 3 * SLOW }, () => {
  const options: SessionOptions = { tools: ['Bash'], allowedTools: ['Bash'] };
  /** Writes a line every 0.1 s, until the test ends it or for 30 s. */
  const LOOP = 'for i in $(seq 1 300); do [ -e stop ] && break; echo x >> beat.txt; sleep 0.1; done';
  const lines = (id: string) => (existsSync(path.join(workspace(id), 'beat.txt')) ? readFileSync(path.join(workspace(id), 'beat.txt'), 'utf8').length / 2 : 0);
  const stillWrites = async (id: string) => {
    const before = lines(id);
    await sleep(1000);
    return lines(id) > before;
  };
  const started: string[] = [];
  const start = async (id: string) => {
    started.push(id);
    await startSession(id, options);
  };
  afterEach(() => {
    for (const id of started.splice(0)) writeFileSync(path.join(workspace(id), 'stop'), '');
  });

  it('Claude Code has no background commands: it refuses one, and stops a command that takes too long', async () => {
    const id = 'no-background';
    await start(id);
    const from = api.calls.length;
    await turn(id, call('Bash', { command: LOOP, description: 'contract test', run_in_background: true }));
    const tool = requestsOf(id, from)[0]!.body!.tools!.find((t) => t.name === 'Bash')!;
    expect(Object.keys((tool.input_schema as { properties: object }).properties)).not.toContain('run_in_background');
    expect(toolOutput(id)).toContain('An unexpected parameter `run_in_background` was provided');
    expect(lines(id)).toBe(0);

    await turn(id, call('Bash', { command: LOOP, description: 'contract test', timeout: 1000 }));
    expect(toolOutput(id)).toContain('Command timed out');
    expect(lines(id)).toBeGreaterThan(0);
    expect(await stillWrites(id)).toBe(false);
    expect(course(id).filter((s) => s === 'init')).toHaveLength(2);
  });

  it('a control without the variable has them, and starts a turn by itself when one ends', async () => {
    const built = buildQueryOptions(sessionConfig('background-control', options), { env: runnerEnv(), executable: resolveClaudeExecutable(), sessionsDir: path.join(root, 'sessions'), oauthToken: OAUTH_TOKEN });
    const { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: off, ...env } = built.env!;
    expect(off).toBe('1');
    const input = new AsyncQueue<SDKUserMessage>();
    input.push({ type: 'user', message: { role: 'user', content: call('Bash', { command: 'sleep 1', description: 'contract test', run_in_background: true }) }, parent_tool_use_id: null });
    let output = '';
    let turns = 0;
    for await (const message of query({ prompt: input, options: { ...built, env } })) {
      if (message.type === 'user') output += JSON.stringify(message.message);
      if (message.type === 'result' && ++turns === 2) break;
    }
    expect(output).toContain('Command running in background');
  });

  /** A known limit (DESIGN.md "ข้อจำกัดที่รู้แล้ว"), which the protocols forbid and nothing prevents before P5. */
  it('a process started with & goes on after its command, after the turn and after the session', async () => {
    const id = 'ampersand';
    await start(id);
    await turn(id, bash(`(${LOOP}) > /dev/null 2>&1 & echo started`));
    expect(toolOutput(id)).toBe('started');
    await waitFor(() => idles(id) === 1, 'the turn did not end');
    expect(await stillWrites(id)).toBe(true);
    await peer().request('session.close', { id });
    expect(await stillWrites(id)).toBe(true);
    expect(results(id)).toHaveLength(1);
  });

  it('Stop during the command ends what it started with & too', async () => {
    const id = 'ampersand-stop';
    await start(id);
    await peer().request('session.send', { id, message: bash(`(${LOOP}) > /dev/null 2>&1 & sleep 60`) });
    await waitFor(() => lines(id) > 0, 'the process did not start');
    await peer().request('session.interrupt', { id });
    await waitFor(() => idles(id) === 1, 'the turn did not end');
    expect(await stillWrites(id)).toBe(false);
  });
});

/**
 * The write lock and the slots go by this (DESIGN.md "Write lock", "ความต่างของ SDK" row 40). Nothing
 * documents `command_lifecycle`, so when one of these tests fails with a new SDK, the lock does not work
 * with it: do not take the new version before that is solved.
 */
describe('the end of a turn, which the write lock waits for', { timeout: 3 * SLOW }, () => {
  it('Claude Code says of every message that it was queued, started and completed, and then it is idle', async () => {
    const built = buildQueryOptions(sessionConfig('lifecycle', { tools: ['Bash'] }), { env: runnerEnv(), executable: resolveClaudeExecutable(), sessionsDir: path.join(root, 'sessions'), oauthToken: OAUTH_TOKEN });
    const input = new AsyncQueue<SDKUserMessage>();
    const uuid = crypto.randomUUID();
    input.push({ type: 'user', uuid, message: { role: 'user', content: 'Hello' }, parent_tool_use_id: null });
    const seen: string[] = [];
    for await (const message of query({ prompt: input, options: built })) {
      const m = message as { type: string; subtype?: string; state?: string; command_uuid?: string; capabilities?: string[] };
      if (m.type === 'command_lifecycle') seen.push(`${m.command_uuid === uuid ? 'it' : 'another'} is ${m.state}`);
      if (m.subtype === 'init') expect(m.capabilities).toContain('msg_lifecycle_v1');
      if (m.type === 'result') seen.push('result');
      if (m.subtype === 'session_state_changed') seen.push(m.state!);
      if (m.state === 'idle') break;
    }
    expect(seen).toEqual(['running', 'it is queued', 'it is started', 'result', 'it is completed', 'idle']);
  });

  it('comes once, behind the last `idle`, also when messages join a turn or cross with its end', async () => {
    const id = 'over';
    await startSession(id, { tools: ['Bash'], allowedTools: ['Bash'] });
    await send(id, bash('sleep 1'));
    await waitFor(() => messages(id).some((m) => blocksOf(m.message).some((b) => b.type === 'tool_use')), 'no call');
    await Promise.all([send(id, 'SECOND'), send(id, 'REPORT', true)]);
    await isOver(id);
    expect(idles(id)).toBe(1);

    const resultsSoFar = results(id).length;
    await send(id, 'Hello');
    await waitFor(() => results(id).length > resultsSoFar, 'no result');
    await Promise.all([send(id, 'THIRD'), send(id, 'REPORT 2', true)]);
    // When the messages were late, the turn before was over already.
    await waitFor(() => results(id).length >= resultsSoFar + 3 && course(id).at(-1) === 'idle', 'no end');
    await waitFor(() => overs(id).at(-1)?.state === 'idle' && overs(id).length >= 2, 'the turn is not over');
    expect(overs(id).length).toBeLessThanOrEqual(3);
    expect(overs(id).every((t) => t.state === 'idle')).toBe(true);
    expect(messages(id).filter((m) => (m.type as string) === 'command_lifecycle')).toEqual([]);
  });

  it('comes after Stop too, behind the messages that were still in line', async () => {
    const id = 'over-stop';
    await startSession(id, { tools: ['Bash'], allowedTools: ['Bash'] });
    await send(id, bash('sleep 60'));
    await waitFor(() => messages(id).some((m) => blocksOf(m.message).some((b) => b.type === 'tool_use')), 'no call');
    await send(id, 'SECOND');
    await peer().request('session.interrupt', { id });
    await isOver(id);
    expect([results(id).length, idles(id), overs(id).length]).toEqual([2, 1, 1]);
  });

  it('comes after an error of the API and after max_turns, and a resumed session has one as well', async () => {
    const id = 'over-errors';
    await startSession(id, { tools: ['Bash'], allowedTools: ['Bash'], maxTurns: 1 });
    await send(id, bash('echo hi'));
    await isOver(id);
    expect(results(id)).toMatchObject([{ subtype: 'error_max_turns' }]);
    await peer().request('session.close', { id });
    await startSession(id, { tools: ['Bash'], resume: results(id)[0]!.session_id });
    await send(id, 'FAIL 400 Not like this.');
    await isOver(id, 2);
    expect(results(id).at(-1)).toMatchObject({ is_error: true });
    await send(id, 'Hello');
    await isOver(id, 3);
    expect(overs(id)).toHaveLength(3);
  });
});

describe('another model in a session', { timeout: 3 * SLOW }, () => {
  const [OPUS, SONNET, MADE_UP] = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-made-up-9'];
  const setModel = (id: string, model: string) => peer().request('session.setModel', { id, model });
  const sdkSession = (id: string) => messages(id).findLast((m) => m.subtype === 'init')!.session_id!;
  /** Every call of a session to a model, also those that are not of its conversation. */
  const allRequests = (id: string, from: number) => api.calls.slice(from).filter((c) => c.path === '/v1/messages' && c.headers['x-claude-code-session-id'] === sdkSession(id));
  const ranOn = (id: string, from: number) => requestsOf(id, from).map(({ body }) => [body!.model, body!.output_config?.effort]);

  it('between turns: one request of one token and no turn; the next message runs on it with the same effort and has its end', async () => {
    const id = 'model-open';
    await startSession(id, { model: OPUS, effort: 'high' });
    await send(id, 'The first one');
    await isOver(id);
    const [from, states] = [api.calls.length, course(id)];
    await setModel(id, SONNET);
    expect(allRequests(id, from)).toMatchObject([{ conversation: false, body: { model: SONNET, max_tokens: 1 } }]);
    await sleep(300);
    // The write lock hears nothing of it.
    expect([course(id), overs(id).length]).toEqual([states, 1]);

    await send(id, 'The second one');
    await isOver(id, 2);
    expect(ranOn(id, from)).toEqual([[SONNET, 'high']]);
    expect(JSON.stringify(requestsOf(id, from)[0]!.body!.messages)).toContain('The first one');
    expect(course(id)).toEqual(['running', 'init', 'result', 'idle', 'running', 'init', 'result', 'idle']);
    expect(overs(id).map((t) => t.state)).toEqual(['idle', 'idle']);
  });

  it('a model that the API refuses: its reason, and the session goes on where it was', async () => {
    const id = 'model-refused';
    await startSession(id, { model: OPUS, effort: 'high' });
    await send(id, 'Hello');
    await isOver(id);
    const refused = (message: RegExp) => expect(setModel(id, MADE_UP)).rejects.toMatchObject({ code: RPC_ERROR.MODEL_REFUSED, message: expect.stringMatching(message) });
    for (const [status, text, message] of [
      [404, 'No such model', /^Model 'claude-made-up-9' not found$/],
      [400, 'HARNESS_BUDGET_EXCEEDED: used up', /^API error: 400 HARNESS_BUDGET_EXCEEDED: used up/],
      [401, 'Who are you', /^Authentication failed/],
    ] as const) {
      api.modelFailures.set(MADE_UP, { status, message: text });
      await refused(message);
    }
    api.modelFailures.delete(MADE_UP);
    const from = api.calls.length;
    await send(id, 'Hello again');
    await isOver(id, 2);
    expect(ranOn(id, from)).toEqual([[OPUS, 'high']]);
  });

  it('a message that is sent during the check waits for it, and then runs on the new model', async () => {
    const id = 'model-message';
    await startSession(id, { model: OPUS });
    await send(id, 'Hello');
    await isOver(id);
    let release = () => {};
    api.hold.until = new Promise((resolve) => (release = resolve));
    const from = api.calls.length;
    try {
      const taken = setModel(id, SONNET);
      await waitFor(() => allRequests(id, from).length === 1, 'no check');
      await send(id, 'Meanwhile');
      await sleep(500);
      expect(requestsOf(id, from)).toEqual([]);
      release();
      await taken;
    } finally {
      release();
      api.hold.until = null;
    }
    await isOver(id, 2);
    expect(ranOn(id, from)).toEqual([[SONNET, 'medium']]);
    expect(overs(id)).toHaveLength(2);
  });

  it('a resume with another model: the same session, and the model gets the whole conversation', async () => {
    const id = 'model-resume';
    await startSession(id, { model: OPUS, effort: 'high' });
    await turn(id, 'The first one');
    const resume = sdkSession(id);
    await peer().request('session.close', { id });
    const from = api.calls.length;
    await startSession(id, { model: SONNET, effort: 'low', resume });
    await turn(id, 'The second one');
    expect(sdkSession(id)).toBe(resume);
    expect(ranOn(id, from)).toEqual([[SONNET, 'low']]);
    expect(JSON.stringify(requestsOf(id, from)[0]!.body!.messages)).toContain('The first one');
  });

  it('from auto to a model without auto mode: Claude Code falls back to default and says so before it answers, and the mode of the agent can be set', async () => {
    const id = 'model-auto';
    await startSession(id, { model: SONNET, permissionMode: 'auto' });
    await turn(id, 'Hello');
    const before = messages(id).length;
    await setModel(id, 'claude-haiku-4-5');
    expect(messages(id).slice(before).flatMap((m) => m.permissionMode ?? [])).toEqual(['default']);
    expect(await peer().request('session.setPermissionMode', { id, mode: 'acceptEdits' })).toEqual({ mode: 'acceptEdits' });
    await turn(id, 'Hello again');
    expect(messages(id).findLast((m) => m.subtype === 'init')).toMatchObject({ permissionMode: 'acceptEdits', model: 'claude-haiku-4-5' });
  });

  it('/compact and /clear keep the model, and say so in the events by which app knows that the conversation is shorter', async () => {
    const id = 'model-compact';
    await startSession(id, { model: OPUS });
    await turn(id, 'Hello');
    await setModel(id, SONNET);
    await turn(id, 'Hello again');
    const shortened = () => messages(id).flatMap((m) => ((m.type as string) === 'conversation_reset' ? [m.type] : m.subtype === 'compact_boundary' ? [m.subtype] : []));
    for (const [command, event] of [['/compact', 'compact_boundary'], ['/clear', 'conversation_reset']] as const) {
      const [from, over] = [api.calls.length, overs(id).length];
      await send(id, command);
      await isOver(id, over + 1);
      expect(shortened().at(-1)).toBe(event);
      await turn(id, 'And again');
      expect(new Set(ranOn(id, from).map(([model]) => model))).toEqual(new Set([SONNET]));
    }
    expect(shortened()).toHaveLength(2);
  });
});

/**
 * What a command changes that stands at the start of a message (DESIGN.md "เลือก model ได้อิสระ", decision 58). App sends
 * none that changes the model, the effort, the speed or what the user pays, and none that writes credentials to a file. When
 * this fails after an SDK upgrade, look at what the command does, then put it on one of the lists, and when it does one of
 * these things into `refusedCommand()`.
 */
describe('the commands of Claude Code', { timeout: 3 * SLOW }, () => {
  const START = { model: 'claude-opus-5-5', effort: 'high' } as const;
  const CHANGES = ['model', 'effort', 'fast', 'config', 'settings', 'team-onboarding'];
  /** These change one turn, and only with a level behind them. */
  const REVIEWS = ['code-review', 'review'];
  const LEAVES = [
    ...['__remote-workflow', 'agents', 'auto-mode-setup', 'autocompact', 'batch', 'checkup', 'claude-api', 'clear', 'color', 'compact', 'context', 'cost', 'dataviz', 'debug', 'deep-research', 'design-sync', 'doctor'],
    ...['fewer-permission-prompts', 'focus', 'goal', 'init', 'insights', 'list-agents', 'loop', 'mcp', 'name', 'new', 'output-style', 'peers', 'plugin-authoring', 'proactive', 'recap', 'reload-plugins', 'reload-skills'],
    ...['rename', 'reset', 'routines', 'run', 'run-skill-generator', 'schedule', 'security-review', 'simplify', 'stats', 'update-config', 'usage', 'verify', 'workflow-authoring', 'workflow-launch-exec'],
  ];
  /** Writes the memory of Claude Code, with its credentials, to the home folder. So no test sends it either. */
  const LEAKS = ['heapdump'];

  /** What each request of the conversation ran with. */
  const ranWith = (calls: readonly ApiCall[]) => [...new Set(calls.map(({ body }) => [body!.model, body!.output_config?.effort, (body as { speed?: string }).speed ?? 'standard'].join(' ')))];
  const UNCHANGED = ['claude-opus-5-5 high standard'];
  /** Runs for all of these, several at the same time. */
  const each = async <T>(all: readonly T[], run: (one: T) => Promise<void>) => {
    const left = [...all];
    await Promise.all(Array.from({ length: 6 }, async () => { for (let one = left.shift(); one !== undefined; one = left.shift()) await run(one); }));
  };

  it('are those that somebody has looked at', async () => {
    const { hooks: _hook, ...options } = buildQueryOptions(sessionConfig('commands', START), { env: runnerEnv(), executable: resolveClaudeExecutable(), sessionsDir: path.join(root, 'sessions'), oauthToken: OAUTH_TOKEN });
    const input = new AsyncQueue<SDKUserMessage>();
    input.push({ type: 'user', message: { role: 'user', content: 'Hello' }, parent_tool_use_id: null });
    const running = query({ prompt: input, options });
    const offered = new Set((await running.supportedCommands()).flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]));
    for await (const message of running) {
      if (message.type === 'system' && message.subtype === 'init') for (const name of message.slash_commands) offered.add(name);
      if (message.type === 'result') break;
    }
    input.end();
    expect([...offered].sort()).toEqual([...CHANGES, ...REVIEWS, ...LEAVES, ...LEAKS].sort());
  });

  it('those that app sends leave the model, the effort and the speed alone, in their own turn and after it', async () => {
    const wrong: string[] = [];
    await each([...LEAVES, ...REVIEWS], async (name) => {
      const id = `command-${name}`;
      const from = api.calls.length;
      await startSession(id, START);
      for (const [i, text] of ['Hello', `/${name}`, 'Hello again'].entries()) {
        await send(id, text);
        await isOver(id, i + 1);
      }
      const ran = ranWith(requestsOf(id, from));
      if (ran.join() !== UNCHANGED.join()) wrong.push(`/${name}: ${ran.join(', ')}`);
      await peer().request('session.close', { id });
    });
    expect(wrong).toEqual([]);
  });

  it('those that it refuses do change something, except /fast so far, and no session ever gets one', async () => {
    await startSession('command-refused', START);
    const unchanged: string[] = [];
    const typed = ['/model haiku', '/effort low', '/fast on', '/config model=haiku', '/settings model=haiku', '/team-onboarding', '/code-review low', '/review low'];
    await each(typed, async (text) => {
      await expect(send('command-refused', text), text).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS, message: expect.stringContaining(text.split(' ')[0]!) });
      const from = api.calls.length;
      const session = withoutHook(`typed-${typed.indexOf(text)}`, START);
      for (const message of ['Hello', text, 'Hello again']) await session.say(message);
      session.close();
      const own = api.calls.slice(from).filter((c) => c.conversation && c.headers['x-claude-code-session-id'] === session.sdkSession());
      if (ranWith(own).join() === UNCHANGED.join()) unchanged.push(text);
    });
    expect(unchanged).toEqual(['/fast on']);
  });

  it('/heapdump, which writes the credentials to a file, never gets past the runner', async () => {
    await startSession('command-leak', START);
    for (const name of LEAKS) await expect(send('command-leak', `/${name}`), name).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS, message: expect.stringContaining('the credentials') });
    await send('command-leak', 'Hello');
    await isOver('command-leak', 1);
  });
});

/**
 * Why the lock does not go by the names in a result (DESIGN.md "ความต่างของ SDK" row 40): at some `idle`
 * they leave out a message that the model has read.
 */
describe('which messages a turn took, when they have ids', { timeout: 3 * SLOW }, () => {
  type Seen = { type: string; subtype?: string; state?: string; command_uuid?: string; user_message_uuids?: string[]; message?: ApiMessage };
  type Say = (name: string, more?: { content?: string; synthetic?: boolean }) => void;
  /** At every `idle`: the messages that no result has named, and those that have no end in `command_lifecycle`. */
  const watch = async (id: string, first: string, until: (idles: number, results: number) => boolean, onEvent: (m: Seen, say: Say) => void) => {
    const built = buildQueryOptions(sessionConfig(id, { tools: ['Bash'], allowedTools: ['Bash'] }), { env: runnerEnv(), executable: resolveClaudeExecutable(), sessionsDir: path.join(root, 'sessions'), oauthToken: OAUTH_TOKEN });
    const input = new AsyncQueue<SDKUserMessage>();
    const [unnamed, unfinished] = [new Map<string, string>(), new Map<string, string>()];
    const say: Say = (name, { content = name, synthetic } = {}) => {
      const uuid = crypto.randomUUID();
      for (const open of [unnamed, unfinished]) open.set(uuid, name);
      input.push({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, ...(synthetic && { isSynthetic: true }) });
    };
    const atIdle: { unnamed: string[]; unfinished: string[] }[] = [];
    let ended = 0;
    say('FIRST', { content: first });
    for await (const message of query({ prompt: input, options: built })) {
      // The SDK has no type for `command_lifecycle`.
      const m = message as Seen;
      if (m.type === 'result') {
        ended++;
        for (const uuid of m.user_message_uuids ?? []) unnamed.delete(uuid);
      }
      if (m.type === 'command_lifecycle' && (m.state === 'completed' || m.state === 'cancelled')) unfinished.delete(m.command_uuid!);
      onEvent(m, say);
      if (m.subtype === 'session_state_changed' && m.state === 'idle') {
        atIdle.push({ unnamed: [...unnamed.values()], unfinished: [...unfinished.values()] });
        if (until(atIdle.length, ended)) break;
      }
    }
    return atIdle;
  };
  /** Once, at the first event that fits. */
  const at = (fits: (m: Seen) => boolean, run: (say: Say) => void) => {
    let done = false;
    return (m: Seen, say: Say) => {
      if (done || !fits(m)) return;
      done = true;
      run(say);
    };
  };

  it('a result does not name a report that joined its turn during a call; command_lifecycle does', async () => {
    const calls = at(
      (m) => m.type === 'assistant' && blocksOf(m.message).some((b) => b.type === 'tool_use'),
      (say) => {
        say('SECOND');
        say('REPORT', { synthetic: true });
      },
    );
    const from = api.calls.length;
    expect(await watch('ids-joined', bash('sleep 1'), (idle) => idle === 1, calls)).toEqual([{ unnamed: ['REPORT'], unfinished: [] }]);
    // The model has read it: nothing more comes for it.
    expect(JSON.stringify(api.calls.slice(from).filter((c) => c.path === '/v1/messages').at(-1)!.body)).toContain('NOT USER INPUT]\\nREPORT');
  });

  it('a message right after a result waits across the idle of the turn before, and both say so', async () => {
    const late = at(
      (m) => m.type === 'result',
      (say) => {
        say('SECOND');
        say('REPORT', { synthetic: true });
      },
    );
    const idles = await watch('ids-late', 'Hello', (_, ended) => ended === 3, late);
    expect(idles.at(-1)).toEqual({ unnamed: [], unfinished: [] });
    // Usually one idle in between. It is the same for the report as the one above, going by the names.
    for (const idle of idles.slice(0, -1)) expect(idle).toEqual({ unnamed: expect.arrayContaining(['REPORT']), unfinished: expect.arrayContaining(['REPORT']) });
  });
});

describe('what a session is doing', { timeout: 3 * SLOW }, () => {
  /** The events as app stores them and the web reads them. */
  const transcriptOf = (id: string) =>
    messages(id)
      .filter((m) => m.type !== 'stream_event')
      .reduce((t, m, i) => applyEvents(t, [{ seq: i + 1, type: m.type, payload: storedMessage(asSdkMessage(m)!), createdAt: i }]), EMPTY_TRANSCRIPT);
  const thoughts = (id: string) => transcriptOf(id).items.flatMap((item) => (item.kind === 'thinking' ? [item.text] : []));
  /** Claude Code's background calls have no tools. */
  /** Claude Code writes a new prompt id into this block for every request. */
  const stable = (system: unknown) => (system as { text: string }[]).filter((b) => !b.text.startsWith('x-anthropic-billing-header'));

  it.each(['plan', 'gateway'] as const)('%s: the summaries of the thinking reach the transcript, and change nothing the API caches', async (auth) => {
    const run = async (id: string, asked: boolean) => {
      const { thinking, ...config } = seededConfig('coder', 'thinking', 'main', auth).config;
      expect(thinking).toEqual({ type: 'adaptive', display: 'summarized' });
      const from = api.calls.length;
      await startSession(id, { ...config, sessionId: id, workspace: 'thinking', ...(asked && { thinking }) });
      await turn(id, `THINK The tests come first.\n${bash('echo hi')}`);
      return requestsOf(id, from);
    };
    const before = await run(`thinking-off-${auth}`, false);
    const after = await run(`thinking-on-${auth}`, true);
    expect(thoughts(`thinking-off-${auth}`)).toEqual([]);
    expect(thoughts(`thinking-on-${auth}`)).toEqual(['The tests come first.']);
    // It is written live, too.
    const live = messages(`thinking-on-${auth}`).filter((m) => m.type === 'stream_event').map((m) => (m as unknown as { event: unknown }).event);
    const written = live.map((_, i) => live.slice(0, i + 1).reduce<Transcript>(applyDelta, EMPTY_TRANSCRIPT).partial?.blocks.find((b) => b.type === 'thinking')?.text);
    expect(written).toContain('The tests come first.');

    const [was, now] = [before[0]!.body!, after[0]!.body!];
    console.info(`[contract] thinking, ${auth}: without the option ${JSON.stringify(was.thinking)}, with it ${JSON.stringify(now.thinking)}`);
    expect(now.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(was.thinking).toMatchObject({ type: 'adaptive' });
    for (const part of ['tools', 'messages', 'output_config'] as const) expect(now[part], part).toEqual(was[part]);
    expect(stable(now.system)).toEqual(stable(was.system));
  });

  it('a long output is saved to a file that the session, and no other, reads through the runner, also when it is closed', async () => {
    const [id, other] = [crypto.randomUUID(), crypto.randomUUID()];
    const outputs = (session: string) => transcriptOf(session).items.flatMap((item) => (item.kind === 'tool' && item.result ? [item.result.text] : []));
    const saved = (session: string) => savedOutputOf(outputs(session).at(-1)!, session);
    const read = (session: string, file: string) => peer().request('session.readToolResult', { id: session, path: file });
    const numbers = `${Array.from({ length: 60_000 }, (_, i) => i + 1).join('\n')}\n`;
    // Claude Code searches with Bash unless a session names Grep.
    for (const session of [id, other]) await startSession(session, { workspace: 'long-output', tools: ['Bash', 'Grep'] });

    await turn(id, bash('seq 1 60000'));
    const mine = saved(id)!;
    expect(mine).toEqual({ path: expect.stringMatching(/\/b[0-9a-z]{8}\.txt$/), size: '341 KB' });
    expect(await read(id, mine.path)).toEqual({ text: numbers, bytes: numbers.length, truncated: false });
    // Another tool, and an output that is longer than the runner sends.
    writeFileSync(path.join(workspace('long-output'), 'lines.txt'), numbers);
    await turn(id, call('Grep', { pattern: '.', path: path.join(workspace('long-output'), 'lines.txt'), output_mode: 'content', head_limit: 0 }));
    expect(saved(id)).toEqual({ path: expect.stringMatching(/\/toolu_\w+\.txt$/), size: '661 KB' });
    expect((await read(id, saved(id)!.path)).text).toContain('\n50000:50000\n');
    await turn(id, bash('seq 1 400000'));
    expect(saved(id)!.size).toBe('2.6 MB');
    expect(await read(id, saved(id)!.path)).toMatchObject({ truncated: true, text: expect.stringMatching(/^1\n2\n/) });
    // Of a command that fails Claude Code saves nothing: the output is cut in the middle.
    await turn(id, bash('seq 1 60000; exit 3'), () => ({ behavior: 'allow' }));
    expect(outputs(id).at(-1)).toMatch(/^Exit code 3\n1\n2\n/);
    expect(outputs(id).at(-1)).not.toContain('tool-results');

    await turn(other, bash('seq 1 60000'));
    for (const [session, file] of [[id, saved(other)!.path], [other, mine.path]] as const) {
      await expect(read(session, file)).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    }
    await peer().request('session.close', { id });
    await waitFor(() => ended.some((e) => e.id === id), 'the session did not end');
    expect(await read(id, mine.path)).toMatchObject({ text: numbers });
  });

  it('the todo tools are there only for a session that names them, and their calls build the list', async () => {
    const id = 'todos';
    const list = () => todoList(transcriptOf(id).items).map((t) => `${t.id} ${t.status} ${t.activeText || t.text}`);
    await startSession(id, { tools: ['Read', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'], permissionMode: 'default' });
    await turn(id, call('TaskCreate', { subject: 'Run the tests', description: 'pnpm test', activeForm: 'Running the tests' }));
    await turn(id, call('TaskCreate', { subject: 'Write the docs', description: 'README' }));
    await turn(id, call('TaskUpdate', { taskId: '1', status: 'in_progress' }));
    expect(list()).toEqual(['1 in_progress Running the tests', '2 pending Write the docs']);
    await turn(id, call('TaskUpdate', { taskId: '1', status: 'completed' }));
    await turn(id, call('TaskUpdate', { taskId: '7', status: 'completed' }));
    await turn(id, call('TaskList', {}));
    expect(list()).toEqual(['1 completed Running the tests', '2 pending Write the docs']);
    await turn(id, call('TaskUpdate', { taskId: '2', status: 'deleted' }));
    expect(list()).toEqual(['1 completed Running the tests']);
    expect(asksFor(id)).toEqual([]);
    const tools = (session: string) => (messages(session).find((m) => m.subtype === 'init') as unknown as { tools: string[] }).tools;
    expect(tools(id)).toEqual(expect.arrayContaining(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']));

    // `tools: claude_code` does not include them.
    await startSession('todos-preset');
    await turn('todos-preset', 'Say hello.');
    expect(tools('todos-preset').filter((t) => isTodoTool(t))).toEqual([]);
  });

  it('the older TodoWrite sends the whole list', async () => {
    const id = 'todo-write';
    await startSession(id, { tools: ['TodoWrite'], permissionMode: 'default', env: { CLAUDE_CODE_ENABLE_TASKS: '0' } });
    const todos = [
      { content: 'Run the tests', activeForm: 'Running the tests', status: 'in_progress' },
      { content: 'Write the docs', activeForm: 'Writing the docs', status: 'pending' },
    ];
    await turn(id, call('TodoWrite', { todos }));
    expect(todoList(transcriptOf(id).items).map((t) => [t.text, t.activeText, t.status])).toEqual(todos.map((t) => [t.content, t.activeForm, t.status]));
  });
});

/** Claude Code's call that names a new session asks for JSON with a title (DESIGN.md "ความต่างของ SDK" row 19). */
const isTitleCall = (c: ApiCall) => c.path === '/v1/messages' && c.body?.output_config?.format !== undefined;

describe("Claude Code's session-naming call", { timeout: 3 * SLOW }, () => {
  it.each(['plan', 'gateway'] as const)('%s: a session that has a title makes none, on its first message or its second', async (auth) => {
    const id = `titled-${auth}`;
    const before = api.calls.length;
    await startSession(id, { auth });
    await turn(id, 'Say hello.');
    await turn(id, 'Say it again.');
    // Time for a call that would come after the result.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const calls = api.calls.slice(before).filter((c) => c.path === '/v1/messages');
    console.info(`[contract] session with a title, ${auth}: ${calls.length} call(s), ${calls.filter(isTitleCall).length} naming call(s)`);
    expect(calls.filter(isTitleCall)).toEqual([]);
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it('a control without the title makes it, so the check above can see it', async () => {
    const before = api.calls.length;
    const { title, ...untitled } = buildQueryOptions(sessionConfig('untitled'), {
      env: runnerEnv(),
      executable: resolveClaudeExecutable(),
      sessionsDir: path.join(root, 'sessions'),
      oauthToken: OAUTH_TOKEN,
    });
    expect(title).toBe('untitled');
    for await (const message of query({ prompt: 'Say hello.', options: untitled })) if (message.type === 'result') break;
    await until(() => api.calls.slice(before).some(isTitleCall), SLOW, 'no naming call without a title');
    expect(api.calls.slice(before).filter(isTitleCall)[0]!.body!.messages!.map((m) => JSON.stringify(m.content))).toEqual([expect.stringContaining('Say hello.')]);
  });
});

/** A plan as the Planner returns it: single, without workers. */
const singlePlan = (title = 'Add a README') => ({
  title,
  summary_th: 'writer เขียน README ของโปรเจกต์',
  mode: 'single',
  main: { agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 1, prompt: 'Write a README for this project.' },
  workers: [],
  questions: [],
  assumptions: ['The project has no README yet.'],
});
const planWorker = (key: string, dependsOn: string[] = []) => ({ key, agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 0.5, brief: 'Write it.', depends_on: dependsOn, run: 'auto' });
/** One with workers. */
const teamPlan = (workers = [planWorker('w1'), planWorker('api-tests_2', ['w1'])]) => ({ ...singlePlan(), mode: 'orchestrated', workers });
/** `workers.max_per_plan`, as Settings has it at first. */
const MAX_WORKERS = 5;
const answer = (plan: unknown) => call('StructuredOutput', plan as Record<string, unknown>);

/** Measured for DESIGN.md "Planner" and "ความต่างของ SDK": what Claude Code does with outputFormat. */
describe('the Planner: structured output', { timeout: 3 * SLOW }, () => {
  /** A Planner-shaped session (DESIGN.md "Planner"). */
  const planner = (overrides: SessionOptions = {}): SessionOptions => ({
    workspace: 'planned',
    model: 'claude-opus-5-5',
    effort: 'xhigh',
    tools: [],
    allowedTools: [],
    permissionMode: 'dontAsk',
    maxTurns: 3,
    systemPrompt: 'You are the Planner of a local multi-agent harness. You answer with one JSON object that matches the Plan schema.',
    outputFormat: { type: 'json_schema', schema: planJsonSchema(MAX_WORKERS) },
    ...overrides,
  });
  /** The Planner's own calls. Claude Code's background calls offer no StructuredOutput tool. */
  const plannerCalls = (from: number) => api.calls.slice(from).filter((c) => c.path === '/v1/messages' && c.body?.tools?.some((t) => t.name === 'StructuredOutput'));
  const lastResult = (id: string) => results(id).at(-1) as (SdkMessage & { structured_output?: unknown; num_turns?: number; is_error?: boolean }) | undefined;
  const sdkSessionOf = (id: string) => messages(id).findLast((m) => m.subtype === 'init')!.session_id!;

  it.each(['plan', 'gateway'] as const)('%s: offers only StructuredOutput, asks no permission for it, and the result carries the plan', async (auth) => {
    const id = `planner-${auth}`;
    const before = api.calls.length;
    await startSession(id, planner({ auth }));
    await turn(id, answer(teamPlan()));
    expect(lastResult(id)!.structured_output).toEqual(teamPlan());
    expect(Plan.parse(lastResult(id)!.structured_output)).toEqual(teamPlan());
    expect(asksFor(id)).toEqual([]);
    expect(messages(id).find((m) => m.subtype === 'init')).toMatchObject({ tools: ['StructuredOutput'], permissionMode: 'dontAsk' });

    const calls = plannerCalls(before);
    const body = calls[0]!.body!;
    const offered = body.tools!.filter((t) => !t.defer_loading);
    console.info(
      `[contract] planner ${auth}: ${calls.length} call(s) for the turn; tools ${body.tools!.map((t) => `${t.name}${t.defer_loading ? ' (deferred)' : ''}`).join(', ')}; ` +
        `tool_choice ${JSON.stringify(body.tool_choice ?? null)}; output_config ${JSON.stringify(body.output_config)}; thinking ${JSON.stringify(body.thinking)}`,
    );
    expect(calls).toHaveLength(1);
    expect(offered.map((t) => t.name)).toEqual(['StructuredOutput']);
    // A plain tool with the schema unchanged: the API does not constrain it, Claude Code checks the answer.
    expect(offered[0]!.input_schema).toEqual(planJsonSchema(MAX_WORKERS));
    expect(offered[0]).not.toHaveProperty('strict');
    // Opus 5.5 refuses a forced tool_choice; Claude Code sends none.
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).toMatchObject({ model: 'claude-opus-5-5', output_config: { effort: 'xhigh' } });
    expect(body.output_config).not.toHaveProperty('format');

    const background = api.calls.slice(before).filter((c) => c.path === '/v1/messages' && !calls.includes(c));
    console.info(`[contract] planner ${auth}: background calls ${background.map((c) => `${c.body?.model} format=${JSON.stringify(c.body?.output_config?.format ?? null)}`).join('; ')}`);
    // The Planner's whole input is not sent again to name the session.
    expect(background.filter(isTitleCall)).toEqual([]);
    if (auth === 'gateway') {
      expect(calls[0]!.via).toBe('gateway');
      for (const c of api.calls.slice(before).filter((c) => c.via === 'gateway')) expect(matchGatewayRoute(c.method, c.path), `${c.method} ${c.path}`).not.toBeNull();
    }
  });

  it.each([
    ['more workers than the limit', { ...teamPlan(Array.from({ length: MAX_WORKERS + 1 }, (_, i) => planWorker(`w${i + 1}`))) }, '/workers: must NOT have more than 5 items (got 6)'],
    ['a worker key with other characters', teamPlan([planWorker('w1"><x')]), '/workers/0/key: must match pattern "^[A-Za-z0-9_-]+$"'],
    ['a worker with auto-accept', teamPlan([{ ...planWorker('w1'), auto_accept: true } as ReturnType<typeof planWorker>]), '/workers/0: must NOT have additional properties'],
  ])('refuses a plan with %s by itself, reminds once after an answer without the tool, then ends without a plan', async (what, plan, refusal) => {
    const id = `planner-refused-${what.replaceAll(' ', '-')}`;
    const before = api.calls.length;
    await startSession(id, planner());
    await turn(id, answer(plan));
    console.info(`[contract] planner, ${what}: ${toolOutput(id)}`);
    expect(toolOutput(id)).toContain(`Output does not match required schema: ${refusal}`);
    const reminders = messages(id)
      .filter((m) => m.type === 'user')
      .flatMap((m) => blocksOf(m.message))
      .filter((b) => typeof b.text === 'string' && b.text.startsWith('[structured-output-enforce]'));
    const result = lastResult(id)!;
    console.info(`[contract] planner without a valid plan: ${plannerCalls(before).length} calls, ${reminders.length} reminder(s), result ${JSON.stringify({ subtype: result.subtype, is_error: result.is_error, num_turns: result.num_turns })}`);
    expect(reminders).toHaveLength(1);
    expect(result).not.toHaveProperty('structured_output');
    expect(plannerCalls(before)).toHaveLength(3);
  });

  it("refuses to start with Zod's draft 2020-12 $schema, and takes draft-07", async () => {
    const run = async (schema: Record<string, unknown>) => {
      let stderr = '';
      const { outputFormat: _none, ...config } = sessionConfig('planner-draft', planner());
      const options = buildQueryOptions(config, {
        env: runnerEnv(),
        executable: resolveClaudeExecutable(),
        sessionsDir: path.join(root, 'sessions'),
        oauthToken: OAUTH_TOKEN,
        stderr: (data) => (stderr += data),
      });
      try {
        for await (const message of query({ prompt: answer(singlePlan()), options: { ...options, outputFormat: { type: 'json_schema', schema } } })) {
          if (message.type === 'result') return { output: (message as { structured_output?: unknown }).structured_output, stderr };
        }
        return { output: undefined, stderr };
      } catch (error) {
        return { error: String(error), stderr };
      }
    };
    const zod = await run(z.toJSONSchema(Plan));
    console.info(`[contract] planner with Zod's $schema: ${zod.stderr.trim().split('\n')[0]}`);
    expect(zod).toMatchObject({ error: expect.any(String), stderr: expect.stringContaining('--json-schema is not a valid JSON Schema') });
    expect(await run(z.toJSONSchema(Plan, { target: 'draft-7' }))).toMatchObject({ output: singlePlan() });
  });

  /** Blocks in order, without cache_control, which Claude Code moves to the newest message. */
  const blocks = (call: ApiCall) => (call.body!.messages ?? []).flatMap((m) => blocksOf(m).map(({ cache_control: _c, ...b }) => JSON.stringify({ role: m.role, ...b })));
  const BILLING = 'x-anthropic-billing-header';
  const system = (call: ApiCall) => (call.body!.system ?? []).filter((b) => !String(b.text).startsWith(BILLING));

  /** How much of the first draft's request a later request repeats, as the prompt cache needs. */
  function prefixOf(first: ApiCall, later: ApiCall) {
    const a = blocks(first);
    const b = blocks(later);
    let same = 0;
    while (same < a.length && a[same] === b[same]) same++;
    return {
      tools: JSON.stringify(first.body!.tools) === JSON.stringify(later.body!.tools),
      system: JSON.stringify(system(first)) === JSON.stringify(system(later)),
      billing: JSON.stringify((first.body!.system ?? []).find((x) => String(x.text).startsWith(BILLING))) === JSON.stringify((later.body!.system ?? []).find((x) => String(x.text).startsWith(BILLING))),
      blocks: `${same} of ${a.length}`,
      firstDifferent: same < a.length ? { was: a[same]!.slice(0, 160), now: b[same]?.slice(0, 160) } : null,
    };
  }

  // Replaces the runner process at the end, like the kill tests above.
  it('a revision repeats the first draft as a prefix: in the same process, after a resume, and after the runner was killed', async () => {
    const id = 'planner-resume';
    await startSession(id, planner());
    let from = api.calls.length;
    await turn(id, `TASK: add a README.\n${answer(singlePlan('v1'))}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const first = plannerCalls(from)[0]!;
    const background: Record<string, number> = { first: api.calls.slice(from).filter(isTitleCall).length };
    const revise = async (label: string) => {
      from = api.calls.length;
      await turn(id, `REVISE: ${label}.\n${answer(singlePlan(label))}`);
      expect(lastResult(id)!.structured_output).toEqual(singlePlan(label));
      // Time for a background call that would come after the result.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const calls = plannerCalls(from);
      // A naming call would carry the newest user message.
      background[label] = api.calls.slice(from).filter(isTitleCall).length;
      expect(calls).toHaveLength(1);
      return calls[0]!;
    };

    const live = await revise('same process');
    await peer().request('session.close', { id });
    await startSession(id, planner({ resume: sdkSessionOf(id) }));
    const resumed = await revise('resumed');
    const exited = once(runner, 'exit');
    process.kill(-runner.pid!, 'SIGKILL');
    await exited;
    await startRunner();
    await startSession(id, planner({ resume: sdkSessionOf(id) }));
    const killed = await revise('after a kill');

    for (const [how, later] of [['same process', live], ['resumed', resumed], ['after a kill', killed]] as const) {
      const prefix = prefixOf(first, later);
      console.info(`[contract] planner revision, ${how}: ${JSON.stringify(prefix)}`);
      // Everything of the first request comes again in the same order. Only the billing header
      // differs: Claude Code writes a new prompt id into it for every request.
      expect(prefix, how).toEqual({ tools: true, system: true, billing: false, blocks: expect.stringMatching(/^(\d+) of \1$/), firstDifferent: null });
    }
    console.info(`[contract] planner revision: naming calls ${JSON.stringify(background)}`);
    expect(background).toEqual({ first: 0, 'same process': 0, resumed: 0, 'after a kill': 0 });
  });

  it('a resume whose transcript is gone ends at the first message with "No conversation found"', async () => {
    const id = 'planner-lost';
    await startSession(id, planner());
    await turn(id, answer(singlePlan()));
    const sdkSessionId = sdkSessionOf(id);
    await peer().request('session.close', { id });
    rmSync(path.join(root, 'sessions', id), { recursive: true, force: true });

    const seen = messages(id).length;
    const endedBefore = ended.length;
    const start = await startSession(id, planner({ resume: sdkSessionId })).then(
      () => 'started',
      (error: unknown) => `refused: ${String(error)}`,
    );
    const send = await peer()
      .request('session.send', { id, message: answer(singlePlan('again')) })
      .then(
        () => 'sent',
        (error: unknown) => `refused: ${String(error)}`,
      );
    await waitFor(() => ended.length > endedBefore, 'the session did not end');
    const after = messages(id).slice(seen);
    const result = after.find((m) => m.type === 'result') as SdkMessage & { is_error?: boolean; num_turns?: number; errors?: string[] };
    console.info(
      `[contract] planner resume without a transcript: start ${start}, send ${send}, messages ${after.map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ''}`).join(' ')}, ` +
        `errors ${JSON.stringify(result.errors)}, ended ${JSON.stringify(ended.slice(endedBefore))}`,
    );
    // Nothing tells it apart before the first message: the start and the message are accepted.
    expect([start, send]).toEqual(['started', 'sent']);
    expect(after.map((m) => m.type)).toEqual(['result']);
    expect(result).toMatchObject({ subtype: 'error_during_execution', is_error: true, num_turns: 0 });
    expect(ended.slice(endedBefore)).toEqual([
      { id, subtype: 'error_during_execution', reason: 'error', error: `Claude Code returned an error result: No conversation found with session ID: ${sdkSessionId}` },
    ]);
  });
});

/** What Claude Code sent in this whole file: by the tools the gateway tells the conversation from what is asked beside it. */
it('the gateway reads from the bytes of a request whether it has tools', () => {
  const calls = api.calls.filter((c) => c.path === '/v1/messages' && c.body !== null);
  const conversations = calls.filter((c) => c.conversation);
  expect(calls.filter((c) => c.conversation !== (c.body!.tools?.length ?? 0) > 0)).toEqual([]);
  expect([conversations.length > 50, calls.length > conversations.length]).toEqual([true, true]);
});

/** The last test: what the runner said about every session of this file. */
it('no turn of any session was left without an end', () => {
  expect(new Set(turnsOver.map((t) => t.id)).size).toBeGreaterThan(20);
  expect(unclear).toEqual([]);
});
