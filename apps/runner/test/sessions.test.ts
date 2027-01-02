import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HARNESS_TOOLS, JsonRpcPeer, RPC_ERROR, appApi, harnessToolId, runnerApi } from '@harness/shared';
import type { HarnessCallParams, HarnessCallResult, HarnessToolName, PermissionRequestParams, PermissionResult, RunnerTurnsParams, SessionConfig } from '@harness/shared';
import { AppChannel } from '../src/app-channel.ts';
import type { RunnerPeer } from '../src/connection.ts';
import { SessionService } from '../src/sessions.ts';
import type { SessionServiceDeps } from '../src/sessions.ts';
import { until } from './fake-app.ts';
import type { AppPeer } from './fake-app.ts';
import { fakeQuery, lifecycle, sessionConfig, sessionState } from './fake-query.ts';
import type { FakeQuery } from './fake-query.ts';

const log = pino({ level: 'silent' });
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'harness-sessions-'));
  mkdirSync(path.join(root, 'demo'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

type Note = [method: string, params: Record<string, unknown>];

function setup({ ignoreInputEnd, setMode, setModel, ...deps }: Parameters<typeof fakeQuery>[0] & Partial<SessionServiceDeps> = {}) {
  const { query: fake, queries } = fakeQuery({ ignoreInputEnd, setMode, setModel });
  const channel = new AppChannel({ log });
  const notes: Note[] = [];
  /** What app heard after each connect. */
  const turns: RunnerTurnsParams[] = [];
  const asks: { params: PermissionRequestParams; answer: (r: PermissionResult) => void; fail: (e: Error) => void }[] = [];
  const calls: { params: HarnessCallParams; answer: (r: HarnessCallResult) => void; fail: (e: Error) => void }[] = [];
  /** Connects a new pair of peers, as after a reconnect. */
  const connect = () => {
    const runnerPeer: RunnerPeer = new JsonRpcPeer({ local: runnerApi, remote: appApi, send: (text) => void appPeer.receive(text) });
    const appPeer: AppPeer = new JsonRpcPeer({ local: appApi, remote: runnerApi, send: (text) => void runnerPeer.receive(text) });
    for (const method of ['session.event', 'session.turnOver', 'session.turnUnclear', 'session.ended', 'permission.cancelled'] as const) {
      appPeer.on(method, (params) => void notes.push([method, params]));
    }
    appPeer.on('runner.turns', (params) => void turns.push(params));
    appPeer.handle('permission.request', (params) => new Promise((answer, fail) => asks.push({ params, answer, fail })));
    appPeer.handle('harness.call', (params) => new Promise((answer, fail) => calls.push({ params, answer, fail })));
    channel.attach(runnerPeer, sessions.turns);
    return () => {
      runnerPeer.close();
      channel.detach();
    };
  };
  const sessions = new SessionService({
    query: fake,
    channel,
    workspacesDir: root,
    sessionsDir: '/sessions',
    claudeExecutable: () => '/fake/claude',
    env: { PATH: '/usr/bin' },
    log,
    exitGraceMs: 1000,
    ...deps,
  });
  const disconnect = connect();
  const start = (overrides: Partial<SessionConfig> = {}) => sessions.start(sessionConfig({ cwd: path.join(root, 'demo'), ...overrides }));
  const ended = () => notes.filter(([m]) => m === 'session.ended').map(([, p]) => p);
  return { sessions, queries, notes, turns, asks, calls, start, ended, connect, disconnect };
}

const RESULT = { type: 'result', subtype: 'success' };
/** The end of a turn as Claude Code tells it: every message it was sent is done, then `idle`. */
const finish = (q: FakeQuery) => [RESULT, ...q.ids.map((id) => lifecycle(id, 'completed')), sessionState('idle')].forEach(q.emit);
const flush = () => new Promise((r) => setImmediate(r));
const notLive = { code: RPC_ERROR.SESSION_NOT_LIVE };

describe('SessionService', () => {
  it('feeds messages to one query() and forwards every SDK message in order', async () => {
    const { sessions, queries, notes, start } = setup();
    await start();
    expect(sessions.liveIds).toEqual(['s1']);
    sessions.send('s1', 'one');
    sessions.send('s1', 'two', true);
    sessions.send('s1', 'three', false);
    await until(() => queries[0]!.received.length === 3);
    expect(queries[0]!.received).toEqual(['one', 'two', 'three']);
    expect(queries[0]!.synthetic).toEqual(['two']);
    const sent = [{ type: 'system', subtype: 'init' }, { type: 'stream_event', event: {} }, { type: 'rate_limit_event', rate_limit_info: {} }, RESULT];
    sent.forEach(queries[0]!.emit);
    await until(() => notes.length === 4);
    expect(notes).toEqual(sent.map((message) => ['session.event', { id: 's1', message }]));
    expect(queries).toHaveLength(1);
  });

  it('does not pass on again what it took last, also after the process has ended, unless the session starts from the beginning', async () => {
    const { sessions, queries, start } = setup();
    await start();
    expect(sessions.send('s1', 'one, two', false, ['1', '2'])).toEqual({});
    // App may have put the same two together as one, or send them one by one.
    expect([sessions.send('s1', 'one', false, ['1']), sessions.send('s1', 'two', false, ['2'])]).toEqual([{ again: { inTurn: true } }, { again: { inTurn: true } }]);
    expect(sessions.send('s1', 'two, three', false, ['2', '3'])).toEqual({});
    await flush();
    finish(queries[0]!);
    await flush();
    expect(sessions.send('s1', 'three', false, ['3'])).toEqual({ again: { inTurn: false } });
    // Without ids it is always a new one.
    expect([sessions.send('s1', 'x'), sessions.send('s1', 'x')]).toEqual([{}, {}]);
    expect(sessions.send('s1', 'four', true, ['4'])).toEqual({});
    await until(() => queries[0]!.received.length === 5);
    expect(queries[0]!.received).toEqual(['one, two', 'two, three', 'x', 'x', 'four']);

    await sessions.close('s1');
    await start({ resume: 'sdk-1' });
    expect(sessions.send('s1', 'four', true, ['4'])).toEqual({ again: { inTurn: false } });
    await start({ sessionId: 's2' });
    expect(sessions.send('s2', 'four', false, ['4'])).toEqual({});
    await sessions.close('s1');
    await start();
    expect(sessions.send('s1', 'four', false, ['4'])).toEqual({});
  });

  it('refuses a cwd that is not a real folder directly under the workspaces root, and starts no process', async () => {
    const { queries, start } = setup();
    mkdirSync(path.join(root, 'demo', 'sub'));
    writeFileSync(path.join(root, 'file'), '');
    symlinkSync('/etc', path.join(root, 'link'));
    const bad = [root, '/etc', 'demo', path.join(root, 'demo', 'sub'), `${root}/demo/../demo`, `${root}/demo/`, `${root}/missing`, `${root}/file`, `${root}/link`];
    for (const cwd of bad) await expect(start({ cwd }), cwd).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    expect(queries).toEqual([]);
  });

  it('refuses a second start of an open session, and calls for one that is not open', async () => {
    const { sessions, start } = setup();
    await start();
    await expect(start()).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    expect(() => sessions.send('other', 'x')).toThrow(expect.objectContaining(notLive));
    await expect(sessions.interrupt('other')).rejects.toMatchObject(notLive);
    await expect(sessions.close('other')).rejects.toMatchObject(notLive);
  });

  it('interrupts the query and keeps the session open', async () => {
    const { sessions, queries, start } = setup();
    await start();
    await sessions.interrupt('s1');
    expect(queries[0]!.interrupts).toBe(1);
    expect(sessions.liveIds).toEqual(['s1']);
  });

  it('changes the permission mode, and answers with the one now in effect', async () => {
    const answers = [{ mode: 'auto' }, { mode: 'default' }, undefined];
    const { sessions, queries, start } = setup({ setMode: () => answers.shift() });
    await start();
    expect(await sessions.setPermissionMode('s1', 'auto')).toBe('auto');
    expect(await sessions.setPermissionMode('s1', 'acceptEdits')).toBe('default');
    expect(await sessions.setPermissionMode('s1', 'dontAsk')).toBeNull();
    expect(queries[0]!.modes).toEqual(['auto', 'acceptEdits', 'dontAsk']);
    expect(sessions.liveIds).toEqual(['s1']);
  });

  it('a mode Claude Code refuses, one for a session that is not open or just ended, and auto on Ollama each have their own error', async () => {
    const refuse = () => {
      throw new Error('auto mode unavailable for this model');
    };
    const { sessions, start } = setup({ setMode: refuse });
    await start();
    await expect(sessions.setPermissionMode('s1', 'auto')).rejects.toMatchObject({ code: RPC_ERROR.MODE_REFUSED, message: 'auto mode unavailable for this model' });
    await expect(sessions.setPermissionMode('other', 'auto')).rejects.toMatchObject(notLive);

    const ending = setup({
      setMode: (_mode, fake) => {
        fake.exit();
        void ending.sessions.close('s1');
        throw new Error('Query closed before response received');
      },
    });
    await ending.start();
    await expect(ending.sessions.setPermissionMode('s1', 'auto')).rejects.toMatchObject(notLive);

    const local = setup();
    const ollama = { model: 'ollama:qwen3', auth: 'gateway', env: { ANTHROPIC_BASE_URL: 'http://app:3001', ANTHROPIC_AUTH_TOKEN: 'hst_1' } } as const;
    await expect(local.start({ ...ollama, permissionMode: 'auto' })).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    await local.start(ollama);
    await expect(local.sessions.setPermissionMode('s1', 'auto')).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    expect(local.queries.flatMap((q) => q.modes)).toEqual([]);
    expect(await local.sessions.setPermissionMode('s1', 'default')).toBe('default');
  });

  it('changes the model, and from then on goes by the new one', async () => {
    const { sessions, queries, start } = setup();
    // The one rule that the runner has about a model: no auto mode on Ollama.
    await start({ model: 'ollama:qwen3', auth: 'gateway', env: { ANTHROPIC_BASE_URL: 'http://app:3001', ANTHROPIC_AUTH_TOKEN: 'hst_1' } });
    await expect(sessions.setPermissionMode('s1', 'auto')).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    await sessions.setModel('s1', 'claude-sonnet-5-5');
    expect(queries[0]!.models).toEqual(['claude-sonnet-5-5']);
    expect(await sessions.setPermissionMode('s1', 'auto')).toBe('auto');
    expect(sessions.turns).toEqual({ inTurn: [], unclear: [] });
  });

  it('a model that Claude Code refuses leaves the session on the one it had; one that is not open or just ended has its own error', async () => {
    const { sessions, start } = setup({
      setModel: () => {
        throw new Error("Model 'claude-x' not found");
      },
    });
    await start({ model: 'ollama:qwen3', auth: 'gateway', env: { ANTHROPIC_BASE_URL: 'http://app:3001', ANTHROPIC_AUTH_TOKEN: 'hst_1' } });
    await expect(sessions.setModel('s1', 'claude-x')).rejects.toMatchObject({ code: RPC_ERROR.MODEL_REFUSED, message: "Model 'claude-x' not found" });
    await expect(sessions.setPermissionMode('s1', 'auto')).rejects.toMatchObject({ code: RPC_ERROR.INVALID_PARAMS });
    await expect(sessions.setModel('other', 'claude-x')).rejects.toMatchObject(notLive);

    const ending = setup({
      setModel: (_model, fake) => {
        fake.exit();
        void ending.sessions.close('s1');
        throw new Error('Query closed before response received');
      },
    });
    await ending.start();
    await expect(ending.sessions.setModel('s1', 'claude-x')).rejects.toMatchObject(notLive);
  });

  it('never passes on a command that changes the model or writes credentials to a file, whoever sent it, and the next message goes out', async () => {
    const { sessions, queries, start } = setup();
    await start();
    expect(() => sessions.send('s1', '/model haiku', false, ['1'])).toThrow(expect.objectContaining({ code: RPC_ERROR.INVALID_PARAMS, message: expect.stringContaining('begins with /model') }));
    for (const text of ['/code-review max src', '/heapdump']) expect(() => sessions.send('s1', text, true, ['2']), text).toThrow(expect.objectContaining({ code: RPC_ERROR.INVALID_PARAMS }));
    expect(sessions.turns.inTurn).toEqual([]);
    // Not taken, so the same message in other words is no repeat.
    expect(sessions.send('s1', 'What does /model haiku do?', false, ['1'])).toEqual({});
    await until(() => queries[0]!.received.length === 1);
    expect(queries[0]!.received).toEqual(['What does /model haiku do?']);
  });

  it('closes on request, then allows a resume', async () => {
    const { sessions, queries, start, ended } = setup();
    await start();
    await sessions.close('s1');
    expect(queries[0]!.closed).toBe(true);
    expect(ended()).toEqual([{ id: 's1', subtype: null, reason: 'closed', error: null }]);
    expect(() => sessions.send('s1', 'x')).toThrow(expect.objectContaining(notLive));
    await start({ resume: 'sdk-1' });
    expect(queries[1]!.options.resume).toBe('sdk-1');
  });

  it('reports a process that fails or exits on its own', async () => {
    const { queries, start, ended } = setup();
    await start();
    queries[0]!.exit(new Error('Claude Code process exited with code 1'));
    await until(() => ended().length === 1);
    await start();
    queries[1]!.emit({ type: 'result', subtype: 'error_max_turns' });
    queries[1]!.exit();
    await until(() => ended().length === 2);
    expect(ended()).toEqual([
      { id: 's1', subtype: null, reason: 'error', error: 'Claude Code process exited with code 1' },
      { id: 's1', subtype: 'error_max_turns', reason: 'exited', error: null },
    ]);
  });
});

/** The real query(), with a script in the place of Claude Code. */
describe('a process that fails to start', () => {
  const gateway = { auth: 'gateway', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: 'hst_fake' } } as const;
  const run = async (script: string | null, overrides: Partial<SessionConfig>) => {
    const executable = path.join(root, 'claude');
    if (script) writeFileSync(executable, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const { start, ended } = setup({ query, claudeExecutable: () => executable, oauthToken: 'plan-token' });
    await start(overrides);
    await until(() => ended().length === 1);
    return ended()[0]!;
  };

  // The token starts plan sessions through the runner's own spawn, so both ways must report the same.
  it.each([{ auth: 'plan' } as const, gateway])('reports what it wrote to stderr ($auth)', async (overrides) => {
    await expect(run('echo "cannot load" >&2; echo "libfoo" >&2; exit 3', overrides)).resolves.toEqual({
      id: 's1',
      subtype: null,
      reason: 'error',
      error: 'Claude Code process exited with code 3. stderr: cannot load\nlibfoo',
    });
  });

  it.each([{ auth: 'plan' } as const, gateway])('does not wait for a program that keeps stderr open ($auth)', async (overrides) => {
    const { error } = await run('echo "gone" >&2; sleep 5 >/dev/null & exit 3', overrides);
    expect(error).toContain('exited with code 3. stderr: gone');
  });

  it.each([{ auth: 'plan' } as const, gateway])('reports a missing binary ($auth)', async (overrides) => {
    await expect(run(null, overrides)).resolves.toMatchObject({ reason: 'error', error: expect.stringMatching(/not found|ENOENT/) });
  });
});

describe('the end of a turn', () => {
  const told = (notes: Note[]) => notes.flatMap(([method]) => (method === 'session.event' ? [] : [method]));

  it('is the `idle` at which every message has an end, not the one of the turn before', async () => {
    const { sessions, queries, notes, start } = setup();
    await start();
    expect(sessions.turns).toEqual({ inTurn: [], unclear: [] });
    sessions.send('s1', 'one');
    expect(sessions.turns.inTurn).toEqual(['s1']);
    await flush();
    const fake = queries[0]!;
    const [one] = fake.ids as [string];
    [sessionState('running'), lifecycle(one, 'queued'), lifecycle(one, 'started'), RESULT].forEach(fake.emit);
    await flush();
    // It crosses with the end of the first turn.
    sessions.send('s1', 'two');
    [lifecycle(one, 'completed'), sessionState('idle'), sessionState('running')].forEach(fake.emit);
    await flush();
    expect([told(notes), sessions.turns.inTurn]).toEqual([[], ['s1']]);
    [lifecycle(fake.ids[1]!, 'started'), RESULT, lifecycle(fake.ids[1]!, 'cancelled'), sessionState('idle')].forEach(fake.emit);
    await flush();
    expect(new Set(fake.ids).size).toBe(2);
    // Last, so that app has read the whole turn.
    expect(notes.at(-1)).toEqual(['session.turnOver', { id: 's1' }]);
    expect([told(notes), sessions.turns.inTurn]).toEqual([['session.turnOver'], []]);
    // Claude Code's word about one message is not for the transcript.
    expect(JSON.stringify(notes)).not.toContain('command_lifecycle');
  });

  it('a turn that Claude Code starts by itself is one too', async () => {
    const { sessions, queries, notes, start } = setup();
    await start();
    queries[0]!.emit(sessionState('running'));
    await flush();
    expect(sessions.turns.inTurn).toEqual(['s1']);
    queries[0]!.emit(sessionState('idle'));
    await flush();
    expect([told(notes), sessions.turns.inTurn]).toEqual([['session.turnOver'], []]);
  });

  type Fake = { fake: FakeQuery; sessions: SessionService };
  it.each<[string, (s: Fake) => void | Promise<void>]>([
    ['a message has no end', ({ fake }) => [sessionState('running'), RESULT, sessionState('idle')].forEach(fake.emit)],
    ['a message has no end after an interrupt', async ({ fake, sessions }) => {
      fake.emit(sessionState('running'));
      await flush();
      await sessions.interrupt('s1');
      fake.emit(sessionState('idle'));
    }],
    ['an idle Claude Code does not start on a message', async ({ fake, sessions }) => {
      [sessionState('running'), lifecycle(fake.ids[0]!, 'completed'), sessionState('idle')].forEach(fake.emit);
      await flush();
      sessions.send('s1', 'lost');
    }],
  ])('when %s, app hears of it after a while, and the turn is not over, however long it takes', async (_, act) => {
    const { sessions, queries, notes, turns, start, connect, disconnect } = setup({ endDueMs: 1000 });
    await start({ idleTimeoutMs: 5000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sessions.send('s1', 'one');
    await flush();
    await act({ fake: queries[0]!, sessions });
    await flush();
    notes.length = 0;
    vi.advanceTimersByTime(999);
    expect(notes).toEqual([]);
    vi.advanceTimersByTime(1);
    await flush();
    expect(notes).toEqual([['session.turnUnclear', { id: 's1' }]]);
    vi.advanceTimersByTime(86_400_000);
    await flush();
    expect(sessions.turns).toEqual({ inTurn: ['s1'], unclear: ['s1'] });
    expect([queries[0]!.inputEnded, queries[0]!.closed, notes.length]).toEqual([false, false, 1]);

    // App may have restarted meanwhile.
    disconnect();
    connect();
    await flush();
    expect(turns).toEqual([{ inTurn: [], unclear: [] }, { inTurn: ['s1'], unclear: ['s1'] }]);
    await sessions.close('s1');
    expect(sessions.turns).toEqual({ inTurn: [], unclear: [] });
  });

  it('that comes late is the end all the same', async () => {
    const { sessions, queries, notes, start } = setup({ endDueMs: 1000 });
    await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sessions.send('s1', 'one');
    await flush();
    [sessionState('running'), sessionState('idle')].forEach(queries[0]!.emit);
    await flush();
    vi.advanceTimersByTime(1000);
    queries[0]!.emit(lifecycle(queries[0]!.ids[0]!, 'completed'));
    await flush();
    expect(told(notes)).toEqual(['session.turnUnclear', 'session.turnOver']);
    expect(sessions.turns).toEqual({ inTurn: [], unclear: [] });
  });

  it('nothing is said about a Claude Code that is at work, or that is still starting, however long it takes', async () => {
    // The real 30 seconds.
    const { sessions, queries, notes, start } = setup();
    await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = queries[0]!;
    const anHourAfter = async (...list: Record<string, unknown>[]) => {
      list.forEach(fake.emit);
      await flush();
      vi.advanceTimersByTime(3_600_000);
      await flush();
      expect([told(notes), sessions.turns]).toEqual([[], { inTurn: ['s1'], unclear: [] }]);
    };
    sessions.send('s1', 'one');
    await flush();
    const [one] = fake.ids as [string];
    await anHourAfter();
    await anHourAfter(lifecycle(one, 'queued'), sessionState('running'), lifecycle(one, 'started'));
    // It compacts the conversation in the middle of the turn.
    await anHourAfter({ type: 'system', subtype: 'status', status: 'compacting' });
    await anHourAfter({ type: 'system', subtype: 'compact_boundary' });
    // A message that joined the turn has its end long before the turn has.
    sessions.send('s1', 'two');
    await flush();
    await anHourAfter(lifecycle(fake.ids[1]!, 'started'), lifecycle(fake.ids[1]!, 'completed'));
    // Nothing is in line any more, and it still works: it compacts behind the result.
    await anHourAfter(RESULT, lifecycle(one, 'completed'), { type: 'system', subtype: 'status', status: 'compacting' });
    await sessions.interrupt('s1');
    await anHourAfter();
    fake.emit(sessionState('idle'));
    await flush();
    expect([told(notes), sessions.turns.inTurn]).toEqual([['session.turnOver'], []]);
  });

  it('a message to an idle Claude Code has those seconds to start, and then as long as it takes', async () => {
    // The real 30 seconds here too.
    const { sessions, queries, notes, start } = setup();
    await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = queries[0]!;
    sessions.send('s1', 'one');
    await flush();
    finish(fake);
    await flush();
    notes.length = 0;
    sessions.send('s1', 'two');
    await flush();
    vi.advanceTimersByTime(29_999);
    fake.emit(sessionState('running'));
    await flush();
    vi.advanceTimersByTime(3_600_000);
    await flush();
    expect(told(notes)).toEqual([]);
    // From the moment it is idle, not from when it was sent. The end of another message changes nothing.
    sessions.send('s1', 'three');
    fake.emit(sessionState('idle'));
    await flush();
    vi.advanceTimersByTime(29_999);
    fake.emit(lifecycle(fake.ids[1]!, 'completed'));
    await flush();
    expect(told(notes)).toEqual([]);
    vi.advanceTimersByTime(1);
    await flush();
    expect(told(notes)).toEqual(['session.turnUnclear']);
  });
});

describe('idle close', () => {
  const useFakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  it('closes the input after the idle timeout that follows a result', async () => {
    const { sessions, queries, start, ended } = setup();
    await start({ idleTimeoutMs: 5000 });
    useFakeTimers();
    sessions.send('s1', 'work');
    vi.advanceTimersByTime(60_000);
    expect(queries[0]!.inputEnded).toBe(false);
    await flush();
    finish(queries[0]!);
    await flush();
    vi.advanceTimersByTime(4999);
    await flush();
    expect(sessions.liveIds).toEqual(['s1']);
    vi.advanceTimersByTime(1);
    expect(() => sessions.send('s1', 'late')).toThrow(expect.objectContaining(notLive));
    await flush();
    await flush();
    expect(ended()).toEqual([{ id: 's1', subtype: 'success', reason: 'idle_timeout', error: null }]);
    expect(queries[0]!.closed).toBe(false);
  });

  it('does not close while a queued message runs another turn', async () => {
    const { sessions, queries, start } = setup();
    await start({ idleTimeoutMs: 5000 });
    useFakeTimers();
    sessions.send('s1', 'one');
    sessions.send('s1', 'two');
    await flush();
    const fake = queries[0]!;
    [sessionState('running'), RESULT, lifecycle(fake.ids[0]!, 'completed'), { type: 'system', subtype: 'init' }].forEach(fake.emit);
    await flush();
    vi.advanceTimersByTime(3_600_000);
    await flush();
    expect(fake.inputEnded).toBe(false);
    finish(fake);
    // Not part of a turn, so the timer goes on.
    fake.emit({ type: 'rate_limit_event' });
    await flush();
    vi.advanceTimersByTime(5000);
    await flush();
    expect(queries[0]!.inputEnded).toBe(true);
  });

  it('does not close during a turn that Claude Code started by itself', async () => {
    const { queries, start } = setup();
    useFakeTimers();
    await start({ idleTimeoutMs: 5000 });
    queries[0]!.emit(sessionState('running'));
    await flush();
    vi.advanceTimersByTime(3_600_000);
    await flush();
    expect(queries[0]!.inputEnded).toBe(false);
    queries[0]!.emit(sessionState('idle'));
    await flush();
    vi.advanceTimersByTime(5000);
    await flush();
    expect(queries[0]!.inputEnded).toBe(true);
  });

  it('closes a session that never got a message', async () => {
    const { queries, start } = setup();
    useFakeTimers();
    await start({ idleTimeoutMs: 5000 });
    vi.advanceTimersByTime(5000);
    await flush();
    expect(queries[0]!.inputEnded).toBe(true);
  });

  it('kills a process that does not exit, and a restart waits for it', async () => {
    const { queries, start, ended } = setup({ ignoreInputEnd: true });
    useFakeTimers();
    await start({ idleTimeoutMs: 5000 });
    vi.advanceTimersByTime(5000);
    await flush();
    const restart = start({ resume: 'sdk-1' });
    await flush();
    expect(queries).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    await restart;
    expect(queries[0]!.closed).toBe(true);
    expect(ended()).toMatchObject([{ reason: 'idle_timeout' }]);
    expect(queries).toHaveLength(2);
  });
});

describe('canUseTool', () => {
  const ask = (q: ReturnType<typeof setup>['queries'][number], toolName: string, input: Record<string, unknown>, more = {}) =>
    q.options.canUseTool!(toolName, input, { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'r1', ...more });
  const suggestions = [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' },
  ];

  it('sends the call with its hints to app and returns the answer', async () => {
    const { queries, asks, start } = setup();
    await start();
    const hints = { title: 'T', description: 'D', decisionReason: 'R', blockedPath: '/etc', suppressAlwaysAllowRule: true, defaultToNo: true };
    const answer = ask(queries[0]!, 'Bash', { command: 'npm test' }, { ...hints, suggestions });
    await until(() => asks.length === 1);
    expect(asks[0]!.params).toEqual({ id: 's1', toolName: 'Bash', input: { command: 'npm test' }, toolUseId: 'toolu_1', suggestions, ...hints });
    asks[0]!.answer({ behavior: 'deny', message: 'No.', interrupt: true });
    expect(await answer).toEqual({ behavior: 'deny', message: 'No.', interrupt: true });
  });

  it('rewrites the destination of every rule to the session', async () => {
    const { queries, asks, start } = setup();
    await start();
    const answer = ask(queries[0]!, 'Bash', { command: 'npm test' }, { suggestions });
    await until(() => asks.length === 1);
    asks[0]!.answer({ behavior: 'allow', updatedPermissions: [...suggestions, { ...suggestions[0], destination: 'userSettings' }] });
    expect(await answer).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'npm test' },
      updatedPermissions: Array(2).fill({ ...suggestions[0], destination: 'session' }),
    });
  });

  it('carries question answers back in updatedInput', async () => {
    const { queries, asks, start } = setup();
    await start();
    const questions = [{ question: 'Which?', header: 'Pick', multiSelect: true, options: [] }];
    const answer = ask(queries[0]!, 'AskUserQuestion', { questions });
    await until(() => asks.length === 1);
    const updatedInput = { questions, answers: { 'Which?': 'A, B' } };
    asks[0]!.answer({ behavior: 'allow', updatedInput });
    expect(await answer).toEqual({ behavior: 'allow', updatedInput });
  });

  it('asks again after a reconnect, with the same toolUseId', async () => {
    const { queries, asks, start, connect, disconnect } = setup();
    await start();
    const answer = ask(queries[0]!, 'Bash', { command: 'x' });
    await until(() => asks.length === 1);
    disconnect();
    await flush();
    connect();
    await until(() => asks.length === 2);
    expect(asks[1]!.params).toEqual(asks[0]!.params);
    asks[1]!.answer({ behavior: 'allow' });
    expect(await answer).toEqual({ behavior: 'allow', updatedInput: { command: 'x' } });
  });

  it('tells app when the SDK gives up on a call, also after a reconnect', async () => {
    const { queries, asks, notes, start, connect, disconnect } = setup();
    await start();
    const controller = new AbortController();
    const answer = ask(queries[0]!, 'Bash', { command: 'x' }, { signal: controller.signal });
    await until(() => asks.length === 1);
    disconnect();
    controller.abort();
    expect(await answer).toMatchObject({ behavior: 'deny' });
    expect(notes).toEqual([]);
    connect();
    await until(() => notes.length === 1);
    expect(notes).toEqual([['permission.cancelled', { id: 's1', toolUseId: 'toolu_1' }]]);
    expect(asks).toHaveLength(1);
  });

  it('cancels waiting approvals before session.ended when the process dies', async () => {
    const { queries, asks, notes, start } = setup();
    await start();
    void ask(queries[0]!, 'Bash', { command: 'x' });
    await until(() => asks.length === 1);
    queries[0]!.exit(new Error('killed'));
    await until(() => notes.length === 2);
    expect(notes.map(([method]) => method)).toEqual(['permission.cancelled', 'session.ended']);
  });

  it('denies the call when app answers with an error', async () => {
    const { queries, asks, start } = setup();
    await start();
    const answer = ask(queries[0]!, 'Bash', { command: 'x' });
    await until(() => asks.length === 1);
    asks[0]!.fail(new Error('boom'));
    expect(await answer).toEqual({ behavior: 'deny', message: 'The harness could not ask the user for approval.' });
  });
});

describe('harness tools', () => {
  type Fake = ReturnType<typeof setup>['queries'][number];

  /** Claude Code's side of the in-process server. */
  async function claude({ options }: Fake) {
    const client = new Client({ name: 'claude', version: '0' });
    const [here, there] = InMemoryTransport.createLinkedPair();
    await (options.mcpServers!.harness as McpSdkServerConfigWithInstance).instance.connect(there);
    await client.connect(here);
    return client;
  }
  const call = (client: Client, name: HarnessToolName, args: Record<string, unknown>, toolUseId = 'toolu_1') =>
    client.callTool({ name, arguments: args, _meta: { 'claudecode/toolUseId': toolUseId } });

  /** As Claude Code does it: every hook first, then the question. */
  async function ask({ options }: Fake, tool: HarnessToolName, input: Record<string, unknown>, { mode, source = 'sdk' }: { mode?: string; source?: string }) {
    const signal = new AbortController().signal;
    const event = { hook_event_name: 'PreToolUse', session_id: 's', transcript_path: 't', cwd: '/workspaces/demo', permission_mode: mode, tool_name: harnessToolId(tool), tool_input: input, tool_use_id: 'toolu_1' } as const;
    for (const { hooks } of options.hooks!.PreToolUse!) for (const hook of hooks) expect(await hook(event, 'toolu_1', { signal })).toEqual({});
    return options.canUseTool!(harnessToolId(tool), input, { signal, toolUseID: 'toolu_1', requestId: 'r1', mcpServer: { name: 'harness', source } });
  }

  it('each role has its own tools, always loaded and without a hint that they only read; a session without a role has none', async () => {
    const { queries, sessions, start } = setup();
    for (const role of ['main', 'worker'] as const) {
      await start({ harness: role, mcpServers: { files: { command: 'mcp-files' }, harness: { command: 'not-this-one' } } });
      const fake = queries.at(-1)!;
      expect(Object.keys(fake.options.mcpServers!)).toEqual(['files', 'harness']);
      // Beside the hook that closes other sessions' folders, not in its place.
      expect(fake.options.hooks!.PreToolUse).toHaveLength(2);
      const { tools } = await (await claude(fake)).listTools();
      expect(tools.map((t) => t.name)).toEqual(Object.keys(HARNESS_TOOLS[role]));
      for (const tool of tools) {
        expect(tool._meta, tool.name).toMatchObject({ 'anthropic/alwaysLoad': true });
        expect(tool.annotations?.readOnlyHint, tool.name).toBeUndefined();
      }
      await sessions.close('s1');
    }
    await start();
    expect(queries.at(-1)!.options.mcpServers).toEqual({});
    expect(queries.at(-1)!.options.hooks!.PreToolUse).toHaveLength(1);
  });

  it('passes a call to app and its answer to the model, an error as an error', async () => {
    const { queries, calls, start } = setup();
    await start({ harness: 'main' });
    const client = await claude(queries[0]!);
    const answers = [call(client, 'spawn_worker', { key: 'w1', brief: 'Do it.' }, 'toolu_a'), call(client, 'list_workers', {}, 'toolu_b')];
    await until(() => calls.length === 2);
    expect(calls.map((c) => c.params)).toEqual([
      { id: 's1', toolUseId: 'toolu_a', tool: 'spawn_worker', args: { key: 'w1', brief: 'Do it.' } },
      { id: 's1', toolUseId: 'toolu_b', tool: 'list_workers', args: {} },
    ]);
    calls[0]!.answer({ content: 'started' });
    calls[1]!.answer({ content: 'No.', isError: true });
    expect(await Promise.all(answers)).toEqual([{ content: [{ type: 'text', text: 'started' }] }, { content: [{ type: 'text', text: 'No.' }], isError: true }]);
  });

  it('wrong input does not reach app', async () => {
    const { queries, calls, start } = setup();
    await start({ harness: 'main' });
    const client = await claude(queries[0]!);
    for (const args of [{}, { key: 'a b' }, { key: 'w1"><x' }, { key: 'w1', brief: 7 }]) {
      expect(await call(client, 'spawn_worker', args), JSON.stringify(args)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Input validation error') }] });
    }
    expect(calls).toEqual([]);
  });

  it('sends the same call again after a reconnect, and the model gets one answer', async () => {
    const { queries, calls, start, connect, disconnect } = setup();
    await start({ harness: 'worker' });
    const answer = call(await claude(queries[0]!), 'ask_parent', { question: 'Which one?' });
    await until(() => calls.length === 1);
    disconnect();
    await flush();
    connect();
    await until(() => calls.length === 2);
    expect(calls[1]!.params).toEqual(calls[0]!.params);
    calls[1]!.answer({ content: 'sent, end your turn' });
    expect(await answer).toEqual({ content: [{ type: 'text', text: 'sent, end your turn' }] });
  });

  it('a call without an id from Claude Code gets one, the same after a reconnect', async () => {
    const { queries, calls, start, connect, disconnect } = setup();
    await start({ harness: 'main' });
    void (await claude(queries[0]!)).callTool({ name: 'list_workers', arguments: {} }).catch(() => {});
    await until(() => calls.length === 1);
    disconnect();
    await flush();
    connect();
    await until(() => calls.length === 2);
    expect(calls[0]!.params.toolUseId).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]!.params).toEqual(calls[0]!.params);
  });

  it('a call of an interrupted turn is given up: it does not reach app again after a reconnect', async () => {
    const { queries, calls, start, connect, disconnect } = setup();
    await start({ harness: 'main' });
    const client = await claude(queries[0]!);
    const turn = new AbortController();
    const gone = client.callTool({ name: 'spawn_worker', arguments: { key: 'w1' } }, undefined, { signal: turn.signal }).catch(() => 'gone');
    await until(() => calls.length === 1);
    turn.abort();
    expect(await gone).toBe('gone');
    await flush();
    disconnect();
    await flush();
    connect();
    // Sent after the reconnect, so the old call would have come before it.
    void call(client, 'list_workers', {}, 'toolu_2');
    await until(() => calls.some((c) => c.params.toolUseId === 'toolu_2'));
    expect(calls.map((c) => c.params.tool)).toEqual(['spawn_worker', 'list_workers']);
  });

  it("the model does not read app's own errors, and nothing waits for app once the process is gone", async () => {
    const { queries, calls, notes, start } = setup();
    await start({ harness: 'main' });
    const client = await claude(queries[0]!);
    const failed = call(client, 'list_workers', {});
    await until(() => calls.length === 1);
    calls[0]!.fail(new Error('SQLITE_BUSY at /data/harness.db'));
    expect(await failed).toEqual({ content: [{ type: 'text', text: 'The harness could not handle this call.' }], isError: true });

    const waiting = call(client, 'list_workers', {});
    await until(() => calls.length === 2);
    queries[0]!.exit(new Error('killed'));
    expect(await waiting).toEqual({ content: [{ type: 'text', text: 'The call was cancelled.' }], isError: true });
    await until(() => notes.length === 1);
    // Not an approval, so there is no card to drop.
    expect(notes.map(([method]) => method)).toEqual(['session.ended']);
  });

  it('allows its own tools when Claude Code asks, in every mode; in plan mode the two that set other sessions to work ask the user', async () => {
    const { queries, asks, start } = setup();
    await start({ harness: 'main' });
    const fake = queries[0]!;
    const allow = { behavior: 'allow', updatedInput: { key: 'w1' } };
    for (const mode of ['default', 'acceptEdits', 'dontAsk', 'auto']) {
      for (const tool of ['spawn_worker', 'message_worker', 'list_workers'] as const) expect(await ask(fake, tool, { key: 'w1' }, { mode }), `${tool} in ${mode}`).toEqual(allow);
    }
    for (const tool of ['list_workers', 'report_progress', 'submit_report', 'ask_parent'] as const) expect(await ask(fake, tool, { key: 'w1' }, { mode: 'plan' }), tool).toEqual(allow);
    expect(asks).toEqual([]);

    // Without a mode the runner does not guess.
    for (const mode of ['plan', undefined]) {
      for (const tool of ['spawn_worker', 'message_worker'] as const) {
        const answer = ask(fake, tool, { key: 'w1' }, { mode });
        await until(() => asks.length === 1);
        const { params, answer: decide } = asks.pop()!;
        // "Always" is not offered: a rule changes nothing in plan mode.
        expect(params).toEqual({ id: 's1', toolName: harnessToolId(tool), input: { key: 'w1' }, toolUseId: 'toolu_1', suppressAlwaysAllowRule: true });
        decide({ behavior: 'deny', message: 'Not yet.' });
        expect(await answer).toEqual({ behavior: 'deny', message: 'Not yet.' });
      }
    }
    // After plan mode they run again.
    expect(await ask(fake, 'spawn_worker', { key: 'w1' }, { mode: 'acceptEdits' })).toEqual(allow);
  });

  it('a tool of another server that has the same name is not one of them', async () => {
    const { queries, asks, start } = setup();
    await start({ harness: 'main' });
    void ask(queries[0]!, 'list_workers', {}, { mode: 'default', source: 'dynamic' });
    await until(() => asks.length === 1);
    expect(asks[0]!.params.suppressAlwaysAllowRule).toBeUndefined();
  });
});
