import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import type { Logger } from 'pino';
import type { WebSocket } from 'ws';
import { JsonRpcPeer, RPC_ERROR, RUNNER_CHANNEL_PATH, RpcError, appApi, runnerApi } from '@harness/shared';
import type { AppApi, AuthStatusResult, ListedSnapshot, ModelRow, RestoreResult, RunnerApi, RunnerTurnsParams, SessionConfig, SnapshotChanges, ToolResultFile, WorkspaceCreateResult, WorkspaceScanResult, WsEvent } from '@harness/shared';
import type { AppConfig } from '../src/config.ts';
import { createHarness } from '../src/harness.ts';
import type { Harness } from '../src/harness.ts';
import { sessions as sessionsTable, tasks as tasksTable, usage as usageTable, workspaces as workspacesTable } from '../src/db/schema.ts';
import { newId, sha256Hex } from '../src/ids.ts';

export const TEST_PASSWORD = 'correct horse battery staple';
export const TEST_SESSION_SECRET = 's'.repeat(64);
export const TEST_RUNNER_SECRET = 'r'.repeat(64);
export const OLLAMA_URL = 'http://127.0.0.1:11434';
/** testConfig's anthropicApiUrl points at a closed port; only fakeFetch answers it. */
export const ANTHROPIC_API_URL_FOR_TEST = 'http://127.0.0.1:9';
export const ANTHROPIC_MODELS_URL_FOR_TEST = `${ANTHROPIC_API_URL_FOR_TEST}/v1/models?limit=1`;

export const silentLogger = () => pino({ level: 'silent' });

export function tempDir(prefix = 'harness-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function testConfig(root: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    env: 'test',
    password: TEST_PASSWORD,
    sessionSecret: TEST_SESSION_SECRET,
    runnerSecret: TEST_RUNNER_SECRET,
    anthropicApiKey: undefined,
    anthropicApiUrl: ANTHROPIC_API_URL_FOR_TEST,
    ollamaUrl: OLLAMA_URL,
    host: '127.0.0.1',
    port: 0,
    internalHost: '127.0.0.1',
    internalPort: 0,
    gatewayUrl: 'http://app:3001',
    dataDir: path.join(root, 'data'),
    configDir: path.join(root, 'config'),
    agentsDir: path.join(root, 'agents'),
    webDistDir: path.join(root, 'web-dist'),
    logLevel: 'silent',
    ...overrides,
  };
}

export type FakeOllama = {
  version: string | null;
  models: { name: string; size?: number; details?: { family?: string; parameter_size?: string } }[];
  calls: string[];
};

/**
 * A fetch that answers for the fake Ollama and fails everything else, so no test ever
 * reaches a real Ollama on this machine.
 */
export function fakeFetch(ollama: FakeOllama, others: Record<string, () => Response> = {}): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    ollama.calls.push(url);
    if (url === `${OLLAMA_URL}/api/version`) {
      if (ollama.version === null) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
      return Response.json({ version: ollama.version });
    }
    if (url === `${OLLAMA_URL}/api/tags`) {
      if (ollama.version === null) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
      return Response.json({ models: ollama.models });
    }
    const other = others[url];
    if (other) return other();
    throw new TypeError(`fetch failed: no fake for ${url}`);
  }) as typeof fetch;
}

export type TestHarness = Harness & {
  root: string;
  ollama: FakeOllama;
  dispose: () => Promise<void>;
};

export async function startHarness(
  options: {
    config?: Partial<AppConfig>;
    ollama?: Partial<FakeOllama>;
    fetch?: typeof fetch;
    heartbeatMs?: number;
    now?: () => Date;
    limitResumeDelayMs?: number;
    queueCheckMs?: number;
    log?: Logger;
    /** The folder of an earlier harness that was closed: app restarts on the same data. */
    root?: string;
  } = {},
): Promise<TestHarness> {
  const { dir, cleanup } = options.root ? { dir: options.root, cleanup: () => rmSync(options.root!, { recursive: true, force: true }) } : tempDir();
  const ollama: FakeOllama = { version: '0.14.2', models: [], calls: [], ...options.ollama };
  const harness = await createHarness(testConfig(dir, options.config), {
    log: options.log ?? silentLogger(),
    fetch: options.fetch ?? fakeFetch(ollama),
    runnerHeartbeatMs: options.heartbeatMs,
    now: options.now,
    limitResumeDelayMs: options.limitResumeDelayMs,
    queueCheckMs: options.queueCheckMs,
  });
  return {
    ...harness,
    root: dir,
    ollama,
    dispose: async () => {
      await harness.close();
      cleanup();
    },
  };
}

/** Headers of a same-origin browser request to the public port. */
export const browser = (host = 'localhost:3000') => ({ host, origin: `http://${host}` });

/** Logs in through the API and returns the Cookie header value. */
export async function login(h: Harness, host = 'localhost:3000'): Promise<string> {
  const res = await h.publicServer.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: browser(host),
    payload: { password: TEST_PASSWORD },
  });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  const cookie = res.cookies.find((c) => c.name === 'harness_session');
  if (!cookie) throw new Error('no session cookie');
  return `harness_session=${cookie.value}`;
}

export type FakeRunnerOptions = {
  secret?: string;
  authStatus?: () => AuthStatusResult | Promise<AuthStatusResult>;
  /** The SDK messages that limits.check returns; throw to refuse it. */
  limitsCheck?: (request: { model: string; effort: string }) => unknown[] | Promise<unknown[]>;
  /** What Claude Code offers the login; throw to refuse. Without it: the families at version 5.5. */
  models?: () => ModelRow[] | Promise<ModelRow[]>;
  /** Answers models.check. Without it every ID exists. */
  modelCheck?: (request: { model: string; exists: boolean }) => { row: ModelRow | null; exists: boolean | null; reason: string | null } | Promise<{ row: ModelRow | null; exists: boolean | null; reason: string | null }>;
  workspaceCreate?: (name: string) => WorkspaceCreateResult | Promise<WorkspaceCreateResult>;
  /** Send runner.hello after connecting (default true). */
  hello?: boolean;
  runnerVersion?: string;
  liveSessionIds?: string[];
  /** What runner.turns says after hello. No session is in a turn without this; null sends none. */
  turns?: Partial<RunnerTurnsParams> | null;
  claudeMd?: string;
  /** Changes the result of workspace.scan; throw to refuse it. */
  workspaceScan?: (name: string) => Partial<WorkspaceScanResult>;
  /** The mode Claude Code answers with; the one asked for without this. Throw to refuse it. */
  permissionMode?: (wanted: string, id: string) => string | null;
  /** Runs before session.setModel is answered: Claude Code asks the API for the model. Throw to refuse it. */
  setModel?: (model: string, id: string) => void | Promise<void>;
  /** Answers session.readToolResult; without this there is no such file. */
  toolResult?: (request: { id: string; path: string }) => ToolResultFile;
  /** Runs before snapshot.take is answered, and may give its id; throw to refuse it. */
  onSnapshot?: (workspace: string, sessionId: string) => string | void | Promise<string | void>;
  /** Answers snapshot.list, compare and restore; throw to refuse one. */
  snapshots?: {
    list?: (workspace: string) => ListedSnapshot[];
    compare?: (workspace: string, id: string) => SnapshotChanges;
    restore?: (workspace: string, id: string, paths: string[]) => Partial<RestoreResult> | Promise<Partial<RestoreResult>>;
  };
  /** What each session took last, as the runner remembers it over a lost connection: give the next fake runner the same map. */
  taken?: Map<string, string[]>;
  /** Runs before session.* requests are answered; throw to refuse one. */
  onSession?: (method: SessionCall['method'], id: string) => void | Promise<void>;
};

export type SessionCall =
  | { method: 'session.start'; id: string; config: SessionConfig }
  | { method: 'session.send'; id: string; message: string; synthetic?: true }
  | { method: 'session.setPermissionMode'; id: string; mode: string }
  | { method: 'session.setModel'; id: string; model: string }
  | { method: 'session.interrupt' | 'session.close'; id: string };

export type FakeRunner = {
  /** session.* requests in the order they came. */
  calls: SessionCall[];
  /** snapshot.take requests. `after`: how many session.* requests had come by then. */
  snapshots: { workspace: string; sessionId: string; after: number }[];
  live: Set<string>;
  socket: WebSocket;
  peer: JsonRpcPeer<RunnerApi, AppApi>;
  /** Resolves with the close code the app sent (or the socket ended with). */
  closed: Promise<{ code: number; reason: string }>;
  authStatusCalls: number;
};

/** A row of supportedModels(). */
export const modelRow = (value: string, resolvedModel: string, more: Partial<ModelRow> = {}): ModelRow => ({ value, resolvedModel, displayName: value, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], autoMode: true, ...more });
const DEFAULT_ROWS = [modelRow('sonnet', 'claude-sonnet-5-5'), modelRow('fable', 'claude-fable-5-2'), modelRow('opus', 'claude-opus-5-5'), modelRow('haiku', 'claude-haiku-5-5')];

export const OAUTH_STATUS: AuthStatusResult = {
  loggedIn: true,
  authMethod: 'oauth_token',
  apiProvider: 'firstParty',
  apiKeySource: null,
};

/**
 * A runner in the test process: connects to /internal through injectWS (no real port)
 * and answers the app's JSON-RPC requests with fakes. Nothing spawns `claude`.
 */
export async function connectRunner(h: Harness, options: FakeRunnerOptions = {}): Promise<FakeRunner> {
  await h.internalServer.ready();
  const runner = { authStatusCalls: 0, calls: [], snapshots: [], live: new Set(options.liveSessionIds) } as unknown as FakeRunner;
  const socket = await h.internalServer.injectWS(
    RUNNER_CHANNEL_PATH,
    { headers: { authorization: `Bearer ${options.secret ?? TEST_RUNNER_SECRET}` } },
    {
      onInit: (ws) => {
        const peer: JsonRpcPeer<RunnerApi, AppApi> = new JsonRpcPeer({ local: runnerApi, remote: appApi, send: (text) => ws.send(text) });
        peer.handle('auth.status', () => {
          runner.authStatusCalls++;
          return options.authStatus ? options.authStatus() : OAUTH_STATUS;
        });
        peer.handle('limits.check', async (request) => ({ messages: (await options.limitsCheck?.(request)) ?? [] }));
        peer.handle('models.list', async () => ({ models: options.models ? await options.models() : [modelRow('default', 'claude-opus-5-5'), ...DEFAULT_ROWS] }));
        peer.handle('models.check', ({ model, exists }) => options.modelCheck?.({ model, exists }) ?? { row: modelRow(model, model), exists: exists ? true : null, reason: null });
        peer.handle('workspace.create', ({ name }) =>
          options.workspaceCreate
            ? options.workspaceCreate(name)
            : { name, path: `/workspaces/${name}`, created: true, gitInitialized: true },
        );
        peer.handle('workspace.scan', ({ name }) => ({
          name,
          files: ['a.txt'],
          truncated: false,
          treeHash: 'hash',
          claudeMd: options.claudeMd ?? null,
          claudeMdTruncated: false,
          ...options.workspaceScan?.(name),
        }));
        peer.handle('snapshot.take', async ({ workspace, sessionId }) => {
          runner.snapshots.push({ workspace, sessionId, after: runner.calls.length });
          return { id: (await options.onSnapshot?.(workspace, sessionId)) ?? '1766150000000' };
        });
        peer.handle('snapshot.list', ({ workspace }) => ({ snapshots: options.snapshots?.list?.(workspace) ?? [] }));
        peer.handle('snapshot.compare', ({ workspace, id }) => options.snapshots?.compare?.(workspace, id) ?? { changes: [], total: { deleted: 0, changed: 0, added: 0 } });
        peer.handle('snapshot.restore', async ({ workspace, id, paths }) => ({
          restored: paths.length,
          failed: [],
          savedAs: '1766150000001',
          sessionId: null,
          takenAt: Number(id),
          written: [],
          ...(await options.snapshots?.restore?.(workspace, id, paths)),
        }));
        const take = async (call: SessionCall) => {
          runner.calls.push(call);
          await options.onSession?.(call.method, call.id);
          if (call.method !== 'session.start' && !runner.live.has(call.id)) throw new RpcError(RPC_ERROR.SESSION_NOT_LIVE, 'not open');
          return { ok: true } as const;
        };
        peer.handle('session.start', async ({ config }) => {
          const ok = await take({ method: 'session.start', id: config.sessionId, config });
          if (config.resume === undefined) options.taken?.delete(config.sessionId);
          runner.live.add(config.sessionId);
          return ok;
        });
        peer.handle('session.send', ({ id, message, synthetic, ids = [] }) => {
          const taken = options.taken?.get(id) ?? [];
          if (ids.length > 0 && ids.every((one) => taken.includes(one))) return { ok: true, again: { inTurn: options.turns?.inTurn?.includes(id) ?? false } } as const;
          options.taken?.set(id, ids);
          return take({ method: 'session.send', id, message, ...(synthetic && { synthetic }) });
        });
        peer.handle('session.interrupt', ({ id }) => take({ method: 'session.interrupt', id }));
        peer.handle('session.setPermissionMode', async ({ id, mode }) => {
          await take({ method: 'session.setPermissionMode', id, mode });
          return { mode: options.permissionMode ? options.permissionMode(mode, id) : mode };
        });
        peer.handle('session.setModel', async ({ id, model }) => {
          const ok = await take({ method: 'session.setModel', id, model });
          await options.setModel?.(model, id);
          return ok;
        });
        peer.handle('session.readToolResult', (request) => {
          if (options.toolResult) return options.toolResult(request);
          throw new RpcError(RPC_ERROR.INVALID_PARAMS, 'The session has no such saved tool output.');
        });
        peer.handle('session.close', async ({ id }) => {
          const ok = await take({ method: 'session.close', id });
          runner.live.delete(id);
          peer.notify('session.ended', { id, subtype: null, reason: 'closed', error: null });
          return ok;
        });
        ws.on('message', (data: Buffer) => void peer.receive(data.toString('utf8')));
        runner.peer = peer;
        runner.closed = new Promise((resolve) => {
          ws.on('close', (code: number, reason: Buffer) => {
            peer.close();
            resolve({ code, reason: reason.toString('utf8') });
          });
        });
      },
    },
  );
  runner.socket = socket;
  if (options.hello ?? true) {
    runner.peer.notify('runner.hello', {
      liveSessionIds: [...runner.live],
      runnerVersion: options.runnerVersion ?? '0.0.0-test',
      sdkVersion: '0.0.0-sdk',
      workspacesDir: '/workspaces',
      sessionsDir: '/sessions',
    });
    if (options.turns !== null) runner.peer.notify('runner.turns', { inTurn: [], unclear: [], ...options.turns });
    await waitUntil(() => h.ctx.runner.hello !== null);
  }
  return runner;
}

/** A worker that cannot write, so it needs no write lock. Every worker that comes with the harness can. */
export const addReader = (h: Harness) =>
  h.ctx.agents.save('reader', '---\nname: reader\ndescription: Reads files\nrole: worker\nmodel: claude-sonnet-5-5\neffort: low\nmax_turns: 10\ntools: [Read, Grep]\npermission_mode: default\nsystem_prompt: custom\n---\nRead.\n');

/** Claude Code has nothing more to do: it comes behind the last result of a turn. */
export const IDLE = { type: 'system', subtype: 'session_state_changed', state: 'idle' };
/** What a list of messages is in a test that is not about the end of a turn: one that ends with a result ends the turn. */
export const withEnd = (list: readonly object[]) => ((list.at(-1) as { type?: string } | undefined)?.type === 'result' ? [...list, IDLE] : list);

/** Passes on what Claude Code says in a session, as the runner does: behind `idle` it says that the turn is over. */
export function tell(runner: FakeRunner, id: string, list: readonly object[]): void {
  for (const message of list) {
    runner.peer.notify('session.event', { id, message });
    if (message === IDLE) runner.peer.notify('session.turnOver', { id });
  }
}

export async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil: timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

export type SessionSeed = {
  provider?: 'mock' | 'anthropic' | 'ollama';
  model?: string;
  budgetUsd?: number;
  taskBudgetUsd?: number;
  /** Adds the session to this task instead of a new one. */
  taskId?: string;
  key?: string;
};

const DEFAULT_MODEL = { mock: 'mock-model', anthropic: 'claude-sonnet-5-5', ollama: 'ollama:qwen3:8b' } as const;

/** Inserts a running session (with a workspace and a task unless `taskId` is given) and its gateway token. */
export function insertSession(h: Harness, seed: SessionSeed = {}): { token: string; sessionId: string; taskId: string } {
  const provider = seed.provider ?? 'mock';
  const token = `hst_${randomBytes(24).toString('base64url')}`;
  const taskId = seed.taskId ?? newId();
  if (!seed.taskId) {
    const workspaceId = newId();
    h.ctx.db.insert(workspacesTable).values({ id: workspaceId, name: `ws-${workspaceId.slice(-8)}`, updatedAt: Date.now() }).run();
    h.ctx.db
      .insert(tasksTable)
      .values({
        id: taskId,
        title: 'gateway test',
        request: 'test',
        workspaceId,
        status: 'running',
        budgetCapUsd: seed.taskBudgetUsd ?? 2,
        plannerEffort: 'xhigh',
      })
      .run();
  }
  const sessionId = newId();
  h.ctx.db
    .insert(sessionsTable)
    .values({
      id: sessionId,
      taskId,
      role: 'main',
      key: seed.key ?? 'main',
      agent: 'general',
      provider,
      model: seed.model ?? DEFAULT_MODEL[provider],
      status: 'running',
      budgetUsd: seed.budgetUsd ?? 2,
      tokenHash: sha256Hex(token),
    })
    .run();
  return { token, sessionId, taskId };
}

/** Like insertSession, when only the token matters. */
export function insertGatewaySession(h: Harness, provider: 'mock' | 'anthropic' | 'ollama' = 'mock'): string {
  return insertSession(h, { provider }).token;
}

/** Adds a ledger row that costs exactly `costUsd`. */
export function insertUsage(
  h: Harness,
  row: { taskId: string; sessionId: string; costUsd: number; source?: 'gateway' | 'sdk'; at?: Date },
): void {
  h.ctx.db
    .insert(usageTable)
    .values({
      taskId: row.taskId,
      sessionId: row.sessionId,
      source: row.source ?? 'gateway',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      costUsd: row.costUsd,
      createdAt: (row.at ?? new Date()).getTime(),
    })
    .run();
}

export const usageRows = (h: Harness) => h.ctx.db.select().from(usageTable).all();

/** Collects what app broadcasts to the browser. */
export function recordBroadcasts(h: Harness): WsEvent[] {
  const seen: WsEvent[] = [];
  const broadcast = h.ctx.events.broadcast.bind(h.ctx.events);
  h.ctx.events.broadcast = (event) => {
    seen.push(event);
    broadcast(event);
  };
  return seen;
}
