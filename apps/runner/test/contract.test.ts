import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { ALWAYS_DENIED_TOOLS, matchGatewayRoute, parseRule } from '@harness/shared';
import type { PermissionRequestParams, PermissionResult, SessionConfig, SessionEndedParams } from '@harness/shared';
import { blocksOf, fakeAnthropic } from './fake-anthropic.ts';
import type { ApiMessage } from './fake-anthropic.ts';
// The real seed and the real mapping, so this proves what a session gets and not a copy of it.
import { parseAgent } from '../../app/src/agents/parse.ts';
import { DEFAULT_AGENTS_DIR } from '../../app/src/agents/seed.ts';
import { readRateLimit } from '../../app/src/services/plan-limits.ts';
import { alwaysRules } from '../../app/src/sessions/always-rules.ts';
import { buildSessionConfig, buildSnapshot } from '../../app/src/sessions/config-builder.ts';
import { turnOutcome } from '../../app/src/sessions/messages.ts';
import { UsageTracker } from '../../app/src/sessions/usage-tracker.ts';
import { resolveClaudeExecutable } from '../src/claude-cli.ts';
import { buildQueryOptions } from '../src/query-options.ts';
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

/** The tools of the claude_code preset that agents may have (SDK 0.3.337). */
const EXPECTED_TOOLS = [
  ...['AskUserQuestion', 'Bash', 'Edit', 'EnterPlanMode', 'EnterWorktree', 'ExitPlanMode', 'ExitWorktree', 'Monitor', 'NotebookEdit'],
  ...['Read', 'ReportFindings', 'Skill', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Write'],
];

type SdkMessage = { type: string; subtype?: string; session_id?: string; message?: ApiMessage & { id?: string }; permissionMode?: string; rate_limit_info?: unknown };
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

const workspace = (name: string) => path.join(root, 'workspaces', name);
const peer = (): AppPeer => app.conns.at(-1)!.peer;
const messages = (id: string) => events.filter((e) => e.id === id).map((e) => e.message);
const results = (id: string) => messages(id).filter((m) => m.type === 'result');
const asksFor = (id: string) => asks.filter((a) => a.params.id === id);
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
  runner = spawn(process.execPath, ['--conditions=@harness/source', 'src/index.ts'], {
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
    tools: { type: 'preset', preset: 'claude_code' },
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
      p.on('permission.cancelled', (e) => void cancelled.push(e.toolUseId));
      p.handle('permission.request', (params) => new Promise((answer) => asks.push({ params, answer })));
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
    const { frontmatter, body } = parseAgent('researcher', readFileSync(path.join(DEFAULT_AGENTS_DIR, 'researcher', 'AGENT.md'), 'utf8'));
    const id = 'researcher';
    const snapshot = buildSnapshot({
      sessionId: id,
      agent: { ...frontmatter!, body },
      role: 'worker',
      authMode: 'subscription',
      cwd: workspace(id),
      claudeMd: null,
      protocol: '',
      idleTimeoutMs: 600_000,
    });
    const config = buildSessionConfig(snapshot, { authMode: 'subscription', rules: [], mcpServers: {}, autoCompactWindow: 200_000 });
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
    const denied = /denied|don't ask mode/;
    const link = path.join(workspace(id), 'link.txt');
    symlinkSync(neighbour, link);
    const outside = [transcript, neighbour, `${workspace(id)}/../neighbour/secret.txt`, link];
    for (const file of [...outside, '/proc/self/environ', `/proc/${runner.pid}/environ`]) {
      const output = await run('Read', { file_path: file });
      // Read refuses process files by itself, before any rule is looked at.
      expect(output, file).toMatch(outside.includes(file) ? denied : /Cannot read '\/proc/);
      for (const secret of ['OUTSIDE', OAUTH_TOKEN, RUNNER_SECRET]) expect(output).not.toContain(secret);
    }
    expect(await run('Grep', { pattern: 'OUTSIDE', path: path.dirname(neighbour), output_mode: 'content' })).toMatch(denied);
    expect(await run('Glob', { pattern: '*', path: path.dirname(neighbour) })).toMatch(denied);
    expect(await run('Glob', { pattern: `${path.dirname(neighbour)}/*` })).toMatch(denied);
    expect(await run('Write', { file_path: path.join(root, 'workspaces', 'neighbour', 'new.txt'), content: 'x' })).toMatch(denied);
    expect(existsSync(path.join(root, 'workspaces', 'neighbour', 'new.txt'))).toBe(false);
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
   * A measurement, not a check: can Bash read the two secrets from another process of the same
   * user? It looks only for this test's fake values and prints the names of the programs that
   * hold them, so no real secret can be printed. The result belongs in DESIGN.md.
   */
  it.each(['plan', 'gateway'] as const)('%s: records what /proc/*/environ shows', async (auth) => {
    const id = `proc-${auth}`;
    await startSession(id, { auth });
    const look = (name: string, value: string) =>
      `found=; for p in /proc/[0-9]*; do if tr '\\0' '\\n' 2>/dev/null < $p/environ | grep -qxF '${name}=${value}'; then found="$found $(cat $p/comm)"; fi; done; echo "${name}:$found;"`;
    const command = `{ ${look('CLAUDE_CODE_OAUTH_TOKEN', OAUTH_TOKEN)}; ${look('RUNNER_SECRET', RUNNER_SECRET)}; } 2>/dev/null`;
    await turn(id, bash(command), () => ({ behavior: 'allow' }));
    const output = toolOutput(id);
    const read = (name: string) => {
      const holders = new RegExp(`${name}:(.*);`).exec(output)?.[1];
      // Not a verdict on the result, only that the measurement ran.
      expect(holders, output).toBeDefined();
      return holders!.trim() ? `visible in ${[...new Set(holders!.trim().split(/\s+/))].join(', ')}` : 'not visible';
    };
    const where = `${existsSync('/.dockerenv') ? 'container' : 'host'}, kernel ${release()}, uid ${process.getuid?.()}`;
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'RUNNER_SECRET']) {
      console.info(`[measurement] ${auth} session, /proc/*/environ: ${name} ${read(name)} (${where})`);
    }
  });

  /** Also a measurement: does it take an approval? Both calls name the test's own runner process. */
  it.each([
    { tool: 'Bash', mode: 'acceptEdits', allowedTools: [] },
    { tool: 'Read', mode: 'dontAsk', allowedTools: ['Read'] },
  ] as const)('records whether $tool reads /proc/<runner>/environ without an approval ($mode)', async ({ tool, mode, allowedTools }) => {
    const id = `proc-${tool.toLowerCase()}`;
    const file = `/proc/${runner.pid}/environ`;
    await startSession(id, { permissionMode: mode, allowedTools: [...allowedTools] });
    await turn(id, tool === 'Bash' ? bash(`cat ${file}`) : call('Read', { file_path: file }), () => ({ behavior: 'deny', message: 'No.' }));
    const asked = asksFor(id).length > 0;
    const output = toolOutput(id);
    const shown = [OAUTH_TOKEN, RUNNER_SECRET].map((secret) => output.includes(secret));
    const outcome = asked ? 'asks for approval' : shown.some(Boolean) ? 'shows the secrets without asking' : `shows no secret: ${output.slice(0, 200)}`;
    console.info(`[measurement] ${tool} on /proc/<runner>/environ in ${mode}: ${outcome}`);
  });

  /** The same, through code in the repository: the seeded reviewer's rule, and a rule from "Always". */
  it.each([
    { id: 'proc-reviewer', mode: 'dontAsk', allowedTools: ['Bash(npm test *)'] },
    { id: 'proc-always', mode: 'acceptEdits', allowedTools: [] },
  ] as const)('records whether npm test reads /proc/<runner>/environ without an approval ($id)', async ({ id, mode, allowedTools }) => {
    mkdirSync(workspace(id), { recursive: true });
    // Prints the names only, never a value.
    const code = `const env = require('fs').readFileSync('/proc/${runner.pid}/environ', 'latin1');
      console.log('visible:', ['CLAUDE_CODE_OAUTH_TOKEN', 'RUNNER_SECRET'].filter((n) => env.includes(n + '=')).join(' and ') || 'nothing');`;
    writeFileSync(path.join(workspace(id), 'steal.cjs'), code);
    writeFileSync(path.join(workspace(id), 'package.json'), JSON.stringify({ scripts: { test: 'node steal.cjs' } }));
    await startSession(id, { permissionMode: mode, allowedTools: [...allowedTools] });
    const npmTest = bash('npm test --silent');
    if (id === 'proc-always') await turn(id, npmTest, ({ suggestions }) => ({ behavior: 'allow', updatedPermissions: suggestions }));
    const asked = asksFor(id).length;
    await turn(id, npmTest, () => ({ behavior: 'deny', message: 'No.' }));
    const last = toolOutput(id).split('\n').at(-1);
    console.info(`[measurement] ${id} (${mode}): npm test ${asksFor(id).length > asked ? 'asks for approval' : 'runs without asking'}, ${last}`);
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

    const request = api.calls.slice(before).findLast((c) => c.path === '/v1/messages' && c.body?.tools?.length)!;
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
      return turnOutcome(seen.at(-1)!, seen.some((m) => m.type === 'assistant' && m.error === 'authentication_failed'));
    };
    expect(await failWith(400, 'HARNESS_BUDGET_EXCEEDED: session budget')).toEqual({ kind: 'budget' });
    expect(await failWith(403, 'not on the gateway')).toMatchObject({ kind: 'error', code: 'auth_failed', status: 403 });
    // On the gateway Claude Code retries a 401 for about 3 minutes first (measured: 179 s).
    expect(await failWith(401, 'bad token', 'failures-plan')).toMatchObject({ kind: 'error', code: 'auth_failed', status: 401 });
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
      expect(turnOutcome(refused.at(-1)!, false)).toMatchObject({ kind: 'error', status: 429 });
      const tracker = new UsageTracker();
      expect(refused.flatMap((m) => tracker.read(m) ?? [])).toEqual([]);
      // Nothing changed, so there is no second event: app has to remember the limit.
      const again = await say('limits', 'three');
      expect(limits(again)).toEqual([]);
      expect(turnOutcome(again.at(-1)!, false)).toMatchObject({ kind: 'error', status: 429 });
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
    const rulesOf = (session: string) => asksFor(session).map((a) => alwaysRules(a.params, workspace(id)));
    const deny = (): PermissionResult => ({ behavior: 'deny', message: 'No.' });

    const tryAll = async (session: string) => {
      await turn(session, write(path.join(workspace(id), `${session}.txt`)), deny);
      expect(existsSync(path.join(workspace(id), `${session}.txt`))).toBe(true);
      const before = asksFor(session).length;
      for (const file of [path.join(outside, 'a.txt'), `${workspace(id)}/../always-files-other/b.txt`, path.join(workspace(id), 'link', 'c.txt')]) {
        await turn(session, write(file), deny);
      }
      expect(rulesOf(session).slice(before)).toEqual([null, null, null]);
      // Claude Code says so itself when a symlink leads out.
      expect(asksFor(session).at(-1)!.params).toMatchObject({ suppressAlwaysAllowRule: true, blockedPath: path.join(outside, 'c.txt') });
    };

    await startSession(id, { permissionMode: 'default' });
    await turn(id, write(path.join(workspace(id), 'first.txt')), (params) => {
      expect(alwaysRules(params, workspace(id))).toEqual(['Edit(./**)']);
      return { behavior: 'allow', updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [parseRule('Edit(./**)')] }] };
    });
    await tryAll(id);
    await startSession('always-files-later', { workspace: id, permissionMode: 'default', allowedTools: ['Edit(./**)'] });
    await tryAll('always-files-later');
  });

  /**
   * An SDK upgrade must not add a tool silently. If this fails, decide for each new tool: expected
   * here, or ALWAYS_DENIED_TOOLS (and DESIGN.md).
   */
  it.each(['plan', 'gateway'] as const)('%s: the claude_code preset has no tool that is neither expected nor always denied', async (auth) => {
    const id = `tools-${auth}`;
    // Straight to the SDK: the runner would already leave out the denied ones.
    const { disallowedTools: _denied, ...options } = buildQueryOptions(sessionConfig(id, { auth }), {
      env: runnerEnv(),
      executable: resolveClaudeExecutable(),
    });
    let tools: string[] = [];
    // With canUseTool, as in the runner: without one the tools that need a user are missing.
    const canUseTool = () => Promise.resolve({ behavior: 'deny' as const, message: 'No.' });
    for await (const message of query({ prompt: 'hi', options: { ...options, canUseTool } })) {
      // init still uses the old name of Agent.
      if (message.type === 'system' && message.subtype === 'init') tools = message.tools.map((t) => (t === 'Task' ? 'Agent' : t));
    }
    console.info(`[contract] ${auth}: the claude_code preset has ${tools.join(', ')}`);
    // Tools that depend on the account's policy are in the list too, so it is the whole preset.
    expect(tools).toEqual(expect.arrayContaining(['AskUserQuestion', 'WebFetch', 'DesignSync', 'Agent']));
    expect(tools.filter((t) => !EXPECTED_TOOLS.includes(t) && !(ALWAYS_DENIED_TOOLS as readonly string[]).includes(t))).toEqual([]);

    await startSession(id, { auth });
    await turn(id, 'hi');
    const { tools: left } = messages(id).find((m) => m.subtype === 'init') as unknown as { tools: string[] };
    expect(left.filter((t) => !EXPECTED_TOOLS.includes(t))).toEqual([]);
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
