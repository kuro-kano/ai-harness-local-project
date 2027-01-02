import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { HarnessModelEvent, PlanWorker, TaskDetail, WsEvent } from '@harness/shared';
import { events, plans, sessions, usage, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { IDLE, browser, connectRunner, insertUsage, login, modelRow, recordBroadcasts, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/** Another model in a session that exists (DESIGN.md "เลือก model ได้อิสระ", decisions 51 to 57), with a fake runner. */

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
/** Without effort, and without the auto mode that auto-accept needs. */
const HAIKU = 'claude-haiku-5-5';
const FABLE = 'claude-fable-5-2';
const MODELS = [
  modelRow('default', OPUS),
  modelRow('opus', OPUS),
  modelRow('sonnet', SONNET, { efforts: ['low', 'medium', 'high'] }),
  modelRow('fable', FABLE),
  modelRow('haiku', HAIKU, { efforts: [], autoMode: false }),
];

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
let sent: WsEvent[];
afterEach(() => h.dispose());

const agentMd = (name: string, { role = 'both', effort = 'high', tools = '[Read, Edit]' } = {}) =>
  `---\nname: ${name}\ndescription: Tests\nrole: ${role}\nmodel: opus\neffort: ${effort}\nmax_turns: 10\ntools: ${tools}\npermission_mode: acceptEdits\nsystem_prompt: custom\n---\nTest.\n`;

type Boot = Parameters<typeof startHarness>[0];
async function boot(options: Boot = {}, runnerOptions: FakeRunnerOptions = {}) {
  h = await startHarness(options);
  h.ctx.agents.save('coder', agentMd('coder'));
  h.ctx.agents.save('thinker', agentMd('thinker', { effort: 'xhigh' }));
  // Cannot write, so its turns need no lock.
  h.ctx.agents.save('lead', agentMd('lead', { tools: '[Read]' }));
  cookie = await login(h);
  sent = recordBroadcasts(h);
  runner = await connectRunner(h, { models: () => MODELS, ...runnerOptions });
  await h.ctx.catalog.refresh();
}
/** The runner comes back, with `app` after a restart of app. */
async function reconnect({ app = false, ...options }: FakeRunnerOptions & { app?: boolean } = {}) {
  if (app) {
    await h.close();
    h = await startHarness({ root: h.root });
    cookie = await login(h);
  } else {
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
  }
  runner = await connectRunner(h, { models: () => MODELS, ...options });
  await settle();
}
async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) {
  const res = await h.publicServer.inject({ method, url: `/api${url}`, headers: { ...browser(), cookie }, ...(payload && { payload }) });
  const error = res.json().error as { code: string; message: string } | undefined;
  return { status: res.statusCode, body: res.json(), code: error?.code, message: error?.message };
}
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}

const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
const TOO_MANY = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, terminal_reason: 'api_error', result: "API Error: 429 You've hit your limit" };
const limit = (rateLimitType: string, inSeconds = 3600) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType, resetsAt: Math.round(Date.now() / 1000) + inSeconds } });
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
const begin = (id: string, more: object = {}) => play(id, { type: 'system', subtype: 'init', session_id: `sdk-${id}`, ...more });
const end = (id: string, ...list: object[]) => play(id, ...list, SUCCESS, IDLE);
async function closes(id: string) {
  runner.live.delete(id);
  runner.peer.notify('session.ended', { id, subtype: 'success', reason: 'idle_timeout', error: null });
  await settle();
}

const workspace = () => {
  const id = newId();
  h.ctx.db.insert(workspaces).values({ id, name: `ws-${id.slice(-8)}` }).run();
  return id;
};
/** A session in its first turn. */
async function start(body: object = {}) {
  const res = await call('POST', '/tasks', { request: 'Do it', workspaceId: workspace(), skipPlanner: true, agent: 'coder', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const { taskId, sessionId: id } = res.body as { taskId: string; sessionId: string };
  await begin(id);
  return { taskId, id };
}
/** A session between two turns. */
async function atRest(body: object = {}) {
  const ids = await start(body);
  await end(ids.id);
  return ids;
}
const setModel = (id: string, model: string) => call('PUT', `/sessions/${id}/model`, { model });
const say = (id: string, text = 'Next') => call('POST', `/sessions/${id}/messages`, { text });

const row = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const dto = async (taskId: string, id: string) => ((await call('GET', `/tasks/${taskId}`)).body as TaskDetail).sessions.find((s) => s.id === id)!;
const stored = (id: string) => h.ctx.db.select().from(events).where(eq(events.sessionId, id)).orderBy(events.seq).all();
const switches = (id: string) => stored(id).filter((e) => e.type === 'harness.model').map((e) => e.payloadJson as HarnessModelEvent);
/** The transcript as far as it is app's: who said what, and where the model changed. */
const lines = (id: string) => stored(id).flatMap((e) => (e.type === 'harness.model' ? [(e.payloadJson as HarnessModelEvent).to] : e.type === 'harness.message' ? [(e.payloadJson as { text: string }).text] : []));
const methods = (id: string) => runner.calls.filter((c) => c.id === id).map((c) => c.method.replace('session.', ''));
const asked = () => runner.calls.flatMap((c) => (c.method === 'session.setModel' ? [c.model] : []));
const modes = () => runner.calls.flatMap((c) => (c.method === 'session.setPermissionMode' ? [c.mode] : []));
const starts = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.start' && c.id === id ? [c.config] : []));
const sends = (id: string) => runner.calls.flatMap((c) => (c.method === 'session.send' && c.id === id ? [c.message] : []));

const WORKER: PlanWorker = { key: 'w1', agent: 'lead', model: OPUS, effort: 'low', budget_usd: 0.5, brief: 'Read.', depends_on: [], run: 'auto' };
/** A main session in a turn, whose plan has this worker. */
async function withWorker(worker: Partial<PlanWorker> = {}, autoAccept: string[] = []) {
  const ids = await start({ agent: 'lead' });
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, ids.taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: [{ ...WORKER, ...worker }] }, autoAcceptJson: autoAccept }).where(eq(plans.id, plan.id)).run();
  return { taskId: ids.taskId, main: ids.id };
}
const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
async function spawn(main: string) {
  await use(main, 'spawn_worker', { key: 'w1' });
  await settle();
  return h.ctx.db.select().from(sessions).where(eq(sessions.key, 'w1')).get()!.id;
}
const REPORT = { status: 'done', summary: 'Read it.', artifacts: [], open_issues: [] };

describe('between two turns', () => {
  it('asks the open process at once, and the next message runs there on the new model', async () => {
    await boot();
    const { taskId, id } = await atRest();
    expect(row(id)).toMatchObject({ model: OPUS, effort: 'high' });
    const before = sent.length;
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(asked()).toEqual([SONNET]);
    // Everything that goes by the model has the new one.
    expect(row(id)).toMatchObject({ model: SONNET, nextModel: null, effort: 'high', status: 'idle', configJson: { model: SONNET, effort: 'high' } });
    expect(await dto(taskId, id)).toMatchObject({ model: SONNET, nextModel: null });
    expect(switches(id)).toEqual([{ from: OPUS, to: SONNET, effort: { from: 'high', to: 'high' }, autoAcceptOff: null }]);
    expect(sent.slice(before)).toContainEqual({ type: 'session.updated', taskId, sessionId: id });
    expect(sent.slice(before)).toContainEqual(expect.objectContaining({ type: 'session.event', sessionId: id, eventType: 'harness.model' }));
    expect((await say(id)).status).toBe(200);
    expect(methods(id)).toEqual(['start', 'send', 'setModel', 'send']);
    // The same again is nothing new.
    await end(id);
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect([asked().length, switches(id).length]).toEqual([1, 1]);
  });

  it('the next message waits until Claude Code has answered', async () => {
    let answer = () => {};
    await boot({}, { setModel: () => new Promise<void>((resolve) => (answer = resolve)) });
    const { id } = await atRest();
    const switching = setModel(id, 'sonnet');
    await waitUntil(() => asked().length === 1);
    const saying = say(id);
    await settle();
    expect(sends(id)).toHaveLength(1);
    // Not before Claude Code has taken it.
    expect([row(id).model, switches(id)]).toEqual([OPUS, []]);
    answer();
    expect([(await switching).status, (await saying).status]).toEqual([200, 200]);
    expect(row(id).model).toBe(SONNET);
    expect(lines(id)).toEqual(['Do it', SONNET, 'Next']);
  });

  it('a refusal reaches the user at once, and the session stays as it was', async () => {
    await boot({}, {
      setModel: () => {
        throw new RpcError(RPC_ERROR.MODEL_REFUSED, `Model '${SONNET}' not found`);
      },
    });
    const { id } = await atRest();
    const before = row(id);
    expect(await setModel(id, 'sonnet')).toMatchObject({ status: 409, code: 'model_refused', message: `Claude Code did not take Sonnet 5.5: Model '${SONNET}' not found` });
    expect(row(id)).toEqual(before);
    expect(switches(id)).toEqual([]);
    expect((await say(id)).status).toBe(200);
    expect(methods(id)).toEqual(['start', 'send', 'setModel', 'send']);
  });

  it('a closed session gets it with its next start', async () => {
    await boot();
    const { id } = await atRest();
    await closes(id);
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(asked()).toEqual([]);
    expect(row(id)).toMatchObject({ model: SONNET, nextModel: null });
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET, effort: 'high' });
    expect(lines(id)).toEqual(['Do it', SONNET, 'Next']);
  });

  it('so does one that closed a moment ago', async () => {
    await boot();
    const { id } = await atRest();
    runner.live.delete(id);
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET });
  });

  it.each([new RpcError(RPC_ERROR.TIMEOUT, 'no answer'), new Error('boom')])('no clear answer (%s): the process is closed, so the page never names a model that does not run', async (error) => {
    await boot({}, {
      setModel: () => {
        throw error;
      },
    });
    const { id } = await atRest();
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(methods(id)).toEqual(['start', 'send', 'setModel', 'close']);
    expect(row(id)).toMatchObject({ model: SONNET, nextModel: null, status: 'idle' });
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET });
  });

  it.each([false, true])('the connection is lost during the check (app restarts: %s): the pick waits, and the next turn begins on it in a new process', async (app) => {
    await boot({}, { setModel: () => new Promise(() => {}) });
    const { taskId, id } = await atRest();
    const switching = setModel(id, 'sonnet');
    await waitUntil(() => asked().length === 1);
    await reconnect({ app, liveSessionIds: [id] });
    expect((await switching).status).toBe(200);
    expect(await dto(taskId, id)).toMatchObject({ model: OPUS, nextModel: SONNET, status: 'idle' });
    expect(switches(id)).toEqual([]);
    // Claude Code may have taken it or not.
    expect((await say(id)).status).toBe(200);
    expect(methods(id)).toEqual(['close', 'start', 'send']);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET });
    expect(lines(id)).toEqual(['Do it', SONNET, 'Next']);
  });

  it('taking such a pick back needs a new process too', async () => {
    await boot({}, { setModel: () => new Promise(() => {}) });
    const { id } = await atRest();
    const switching = setModel(id, 'sonnet');
    await waitUntil(() => asked().length === 1);
    await reconnect({ liveSessionIds: [id] });
    await switching;
    expect((await setModel(id, 'opus')).status).toBe(200);
    expect(row(id)).toMatchObject({ model: OPUS, nextModel: null });
    await say(id);
    expect(methods(id)).toEqual(['close', 'start', 'send']);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: OPUS });
    expect(switches(id)).toEqual([]);
  });
});

describe('the effort', () => {
  it('a process keeps its effort, so one that needs another is replaced; what the session began with comes back', async () => {
    await boot();
    const { id } = await atRest({ agent: 'thinker' });
    const go = async (model: string) => {
      expect((await setModel(id, model)).status).toBe(200);
      await say(id);
      await begin(id);
      await end(id);
    };
    await go('sonnet');
    expect(asked()).toEqual([]);
    expect(methods(id)).toEqual(['start', 'send', 'close', 'start', 'send']);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET, effort: 'high' });
    expect(row(id)).toMatchObject({ effort: 'high', configJson: { effort: 'high' } });
    await go('haiku');
    expect(starts(id).at(-1)!.model).toBe(HAIKU);
    expect(starts(id).at(-1)).not.toHaveProperty('effort');
    expect(row(id).effort).toBeNull();
    await go('opus');
    expect(starts(id).at(-1)).toMatchObject({ model: OPUS, effort: 'xhigh' });
    expect(switches(id).map((s) => [s.effort.from, s.effort.to])).toEqual([['xhigh', 'high'], ['high', null], [null, 'xhigh']]);
    expect(asked()).toEqual([]);
  });
});

describe('during a turn', () => {
  it('waits for the next one: a message that joins stays on the model that runs, and so do usage and the page', async () => {
    await boot();
    const { taskId, id } = await start();
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(await dto(taskId, id)).toMatchObject({ model: OPUS, nextModel: SONNET, status: 'running' });
    await say(id, 'And this');
    expect(sends(id)).toEqual(['Do it', 'And this']);
    await end(id);
    // No turn begins, so nothing changes yet.
    expect(row(id)).toMatchObject({ model: OPUS, nextModel: SONNET, status: 'idle', configJson: { model: OPUS } });
    expect(asked()).toEqual([]);

    await say(id);
    expect(methods(id)).toEqual(['start', 'send', 'send', 'setModel', 'send']);
    expect(row(id)).toMatchObject({ model: SONNET, nextModel: null, configJson: { model: SONNET } });
    expect(lines(id)).toEqual(['Do it', 'And this', SONNET, 'Next']);
    expect(switches(id)).toHaveLength(1);
  });

  it('the newest pick counts, and picking the model that runs takes it back', async () => {
    await boot();
    const { id } = await start();
    await setModel(id, 'sonnet');
    await setModel(id, 'haiku');
    expect(row(id).nextModel).toBe(HAIKU);
    await setModel(id, 'opus');
    expect(row(id).nextModel).toBeNull();
    await end(id);
    await say(id);
    expect([asked(), switches(id), row(id).model]).toEqual([[], [], OPUS]);
  });

  it('it survives a restart of app, also in the middle of the turn', async () => {
    await boot();
    const { taskId, id } = await start();
    await setModel(id, 'sonnet');
    await reconnect({ app: true, liveSessionIds: [id], turns: { inTurn: [id], unclear: [] } });
    expect(await dto(taskId, id)).toMatchObject({ model: OPUS, nextModel: SONNET, status: 'running' });
    await say(id, 'And this');
    expect(methods(id)).toEqual(['send']);
    await end(id);
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET });
    expect(lines(id)).toEqual(['Do it', 'And this', SONNET, 'Next']);
  });

  it('whoever begins the next turn: here the report of a worker', async () => {
    await boot();
    const { main } = await withWorker();
    const w1 = await spawn(main);
    await begin(w1);
    await setModel(main, 'sonnet');
    await end(main);
    expect(asked()).toEqual([]);
    await use(w1, 'submit_report', REPORT);
    await settle();
    expect(asked()).toEqual([SONNET]);
    expect(methods(main)).toEqual(['start', 'send', 'setModel', 'send']);
    expect(row(main)).toMatchObject({ model: SONNET, nextModel: null, status: 'running' });
    // The worker stays on its own model.
    expect(row(w1).model).toBe(OPUS);
  });

  it('whoever begins the next turn: here the reset of a limit', async () => {
    await boot({ limitResumeDelayMs: 20 });
    const { id } = await start();
    await setModel(id, 'sonnet');
    await play(id, limit('seven_day', -1), TOO_MANY, IDLE);
    await waitUntil(() => sends(id).length === 2);
    await settle();
    expect(row(id)).toMatchObject({ model: SONNET, nextModel: null, status: 'running' });
    // The limit was one of the whole plan, so nobody could be asked about the model.
    expect(methods(id)).toEqual(['start', 'send', 'close', 'start', 'send']);
    expect(lines(id)).toEqual(['Do it', SONNET, 'The plan usage limit has reset. Continue where you left off.']);
  });

  it('a message whose turn needs a new process gets that one on the pick', async () => {
    await boot({ config: { anthropicApiKey: 'sk-ant-test' } });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    const { id } = await start();
    await setModel(id, 'sonnet');
    // The gateway refuses this turn from now on, so the next message begins again in another process.
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    expect((await say(id, 'And this')).status).toBe(200);
    expect(methods(id)).toEqual(['start', 'send', 'close', 'start', 'send']);
    expect(starts(id).at(-1)).toMatchObject({ auth: 'plan', model: SONNET, resume: `sdk-${id}` });
    expect(lines(id)).toEqual(['Do it', SONNET, 'And this']);
  });

  it('a session on Fable whose switch went off goes on with another model', async () => {
    await boot();
    await call('PUT', '/settings', { 'models.fable_included': true });
    const { id } = await start({ model: 'fable' });
    await call('PUT', '/settings', { 'models.fable_included': false });
    await setModel(id, 'sonnet');
    // The turn that runs is still one on Fable.
    expect(await say(id)).toMatchObject({ status: 409, code: 'fable_off' });
    await end(id);
    expect((await say(id)).status).toBe(200);
    expect(row(id)).toMatchObject({ model: SONNET, status: 'running' });
    expect(lines(id)).toEqual(['Do it', SONNET, 'Next']);
  });

  it('Claude Code refuses it when the next turn begins: the message does not go out, and the pick stays until another one', async () => {
    let refuse = true;
    await boot({}, {
      setModel: () => {
        if (refuse) throw new RpcError(RPC_ERROR.MODEL_REFUSED, 'API error: 529 Overloaded · model not changed');
      },
    });
    const { id } = await start();
    await setModel(id, 'sonnet');
    await end(id);
    expect(await say(id)).toMatchObject({ status: 409, code: 'model_refused' });
    expect(row(id)).toMatchObject({ model: OPUS, nextModel: SONNET, status: 'idle' });
    expect([sends(id), lines(id)]).toEqual([['Do it'], ['Do it']]);
    refuse = false;
    expect((await say(id)).status).toBe(200);
    expect(lines(id)).toEqual(['Do it', SONNET, 'Next']);
    expect(methods(id)).toEqual(['start', 'send', 'setModel', 'setModel', 'send']);
  });

  it('a turn that nobody asked for shows such a refusal on the session, and another pick lets it go on', async () => {
    await boot({}, {
      setModel: (model) => {
        if (model === SONNET) throw new RpcError(RPC_ERROR.MODEL_REFUSED, 'not found');
      },
    });
    const { taskId, main } = await withWorker();
    const w1 = await spawn(main);
    await begin(w1);
    await setModel(main, 'sonnet');
    await end(main);
    await use(w1, 'submit_report', REPORT);
    await settle();
    expect(await dto(taskId, main)).toMatchObject({ status: 'error', lastError: { code: 'model_refused', message: 'Claude Code did not take Sonnet 5.5: not found' }, model: OPUS, nextModel: SONNET });
    expect(sends(main)).toHaveLength(1);
    expect((await setModel(main, 'opus')).status).toBe(200);
    expect((await call('POST', `/sessions/${main}/resume`)).status).toBe(200);
    await settle();
    expect(sends(main).join('\n')).toContain('Read it.');
    expect(row(main)).toMatchObject({ model: OPUS, nextModel: null, status: 'running' });
  });
});

describe('a worker in the queue', () => {
  it('starts on the model that the user picked while it waited', async () => {
    await boot();
    await h.ctx.settings.update({ 'sessions.max_concurrent': 1 });
    const { taskId, main } = await withWorker();
    const w1 = await spawn(main);
    expect(row(w1)).toMatchObject({ status: 'queued', model: OPUS });
    expect((await setModel(w1, 'sonnet')).status).toBe(200);
    expect(await dto(taskId, w1)).toMatchObject({ status: 'queued', model: SONNET, nextModel: null });
    await end(main);
    expect(starts(w1)).toMatchObject([{ model: SONNET, effort: 'low' }]);
    expect(asked()).toEqual([]);
  });

  it('one that waits because Fable is off begins as soon as it has another model', async () => {
    await boot();
    await call('PUT', '/settings', { 'models.fable_included': true, 'sessions.max_concurrent': 1 });
    const { main } = await withWorker({ model: FABLE });
    const w1 = await spawn(main);
    await call('PUT', '/settings', { 'models.fable_included': false });
    await end(main);
    expect(row(w1)).toMatchObject({ status: 'queued', model: FABLE });
    expect((await setModel(w1, 'sonnet')).status).toBe(200);
    await settle();
    expect(row(w1).status).toBe('running');
    expect(starts(w1)).toMatchObject([{ model: SONNET }]);
  });
});

describe('a plan limit', () => {
  const resumed = (id: string) => sends(id).length > 2;

  it('of the old model\'s family: the session no longer waits for it, and the user goes on', async () => {
    await boot({ limitResumeDelayMs: 250 });
    const { taskId, id } = await atRest();
    await say(id);
    await play(id, limit('seven_day_opus', -1), TOO_MANY, IDLE);
    expect((await dto(taskId, id)).status).toBe('limited');
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(asked()).toEqual([SONNET]);
    expect(row(id)).toMatchObject({ status: 'interrupted', model: SONNET });
    // The reset of the old limit does nothing any more.
    await new Promise((r) => setTimeout(r, 400));
    expect(resumed(id)).toBe(false);
    expect((await call('POST', `/sessions/${id}/resume`)).status).toBe(200);
    // Claude Code tells of a limit only once. That one says nothing about the model that runs now.
    await begin(id);
    await play(id, TOO_MANY, IDLE);
    expect(row(id).status).toBe('error');
    // Back on that family the check could not get through, so that is a new process, which hears of the limit again.
    await setModel(id, 'opus');
    expect([asked(), methods(id).at(-1)]).toEqual([[SONNET], 'close']);
    await say(id, 'Again');
    await play(id, limit('seven_day_opus'), TOO_MANY, IDLE);
    expect(row(id).status).toBe('limited');
  });

  it('of the old model\'s family, in a turn that a pick waits for: it takes effect as soon as the user goes on', async () => {
    await boot();
    const { taskId, id } = await start();
    await setModel(id, 'sonnet');
    await play(id, limit('seven_day_opus'), TOO_MANY, IDLE);
    expect(await dto(taskId, id)).toMatchObject({ status: 'limited', model: OPUS, nextModel: SONNET });
    expect((await call('POST', `/sessions/${id}/resume`)).status).toBe(200);
    expect(methods(id)).toEqual(['start', 'send', 'setModel', 'send']);
    expect(row(id)).toMatchObject({ status: 'running', model: SONNET, nextModel: null });
  });

  it('of the whole plan: nobody could ask about the model, so the process is closed, and it goes on by itself on the new one', async () => {
    await boot({ limitResumeDelayMs: 250 });
    const { id } = await atRest();
    await say(id);
    await play(id, limit('five_hour', -1), TOO_MANY, IDLE);
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect([asked(), methods(id).at(-1), row(id).status]).toEqual([[], 'close', 'limited']);
    await waitUntil(() => resumed(id));
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET });
  });
});

describe("Fable's share of the plan, used up", () => {
  const used = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: Math.round(Date.now() / 1000) + 3600 } } } };
  const ABORTED = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['x'] };

  it('nothing switches to Fable, and a session on it goes on with another model', async () => {
    await boot();
    await call('PUT', '/settings', { 'models.fable_included': true });
    const other = await atRest();
    const { id } = await start({ model: 'fable' });
    await play(id, used, ABORTED, IDLE);
    expect(row(id)).toMatchObject({ status: 'limited', model: FABLE });
    expect(await setModel(other.id, 'fable')).toMatchObject({ status: 409, code: 'fable_used_up' });
    expect(row(other.id)).toMatchObject({ model: OPUS, nextModel: null });

    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(row(id)).toMatchObject({ status: 'interrupted', model: SONNET });
    expect((await call('POST', `/sessions/${id}/resume`)).status).toBe(200);
    // The old process had told of that limit and would not do it again, so it was replaced.
    expect(methods(id).slice(-3)).toEqual(['close', 'start', 'send']);
    expect(starts(id).at(-1)).toMatchObject({ resume: `sdk-${id}`, model: SONNET });
  });
});

describe('through the gateway', () => {
  it('Claude Code is asked only while the gateway would let its question through', async () => {
    await boot({ config: { anthropicApiKey: 'sk-ant-test' } });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    const { taskId, id } = await atRest();
    await setModel(id, 'sonnet');
    expect(asked()).toEqual([SONNET]);
    // Stopped: its token is refused.
    await say(id);
    await call('POST', `/sessions/${id}/interrupt`);
    await play(id, IDLE);
    await setModel(id, 'opus');
    expect([asked().length, methods(id).at(-1), row(id).model]).toEqual([1, 'close', OPUS]);
    await say(id);
    await begin(id);
    await end(id);
    // Nothing left of its budget.
    insertUsage(h, { taskId, sessionId: id, costUsd: 99 });
    await setModel(id, 'sonnet');
    expect([asked().length, methods(id).at(-1), row(id).model]).toEqual([1, 'close', SONNET]);
  });

  it('a process that was opened under another auth mode is replaced anyway', async () => {
    await boot({ config: { anthropicApiKey: 'sk-ant-test' } });
    const { id } = await atRest();
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    await setModel(id, 'sonnet');
    expect([asked(), methods(id).at(-1)]).toEqual([[], 'close']);
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ auth: 'gateway', model: SONNET });
  });
});

describe('auto-accept', () => {
  const inMode = (permissionMode: string) => ({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: 'sdk-1' });
  const turnOn = (id: string, enabled = true) => call('PUT', `/sessions/${id}/auto-accept`, { enabled });
  const changes = (id: string) => stored(id).filter((e) => e.type === 'harness.auto_accept').map((e) => e.payloadJson);

  it('goes off with a model that has no auto mode, with the reason in the line of the switch, and does not come back by itself', async () => {
    await boot();
    const { taskId, id } = await atRest({ model: 'sonnet' });
    await turnOn(id);
    await setModel(id, 'opus');
    expect([row(id).autoAccept, switches(id)[0]!.autoAcceptOff]).toEqual([true, null]);
    await setModel(id, 'haiku');
    expect(row(id)).toMatchObject({ model: HAIKU, autoAccept: false });
    expect(switches(id)[1]).toMatchObject({ to: HAIKU, autoAcceptOff: 'no_auto_mode' });
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ model: HAIKU, permissionMode: 'acceptEdits' });
    await begin(id, { permissionMode: 'acceptEdits' });
    await end(id);
    await setModel(id, 'opus');
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ model: OPUS, permissionMode: 'acceptEdits' });
    expect(await dto(taskId, id)).toMatchObject({ autoAccept: false, permissionMode: 'acceptEdits' });
    // One line for each switch, and none besides.
    expect(switches(id)).toHaveLength(3);
    expect(changes(id)).toEqual([{ enabled: true, refused: null }]);
  });

  it('an open process goes to the mode of its agent, not to the one that Claude Code falls back to', async () => {
    const models = MODELS.map((m) => (m.value === 'sonnet' ? { ...m, autoMode: false } : m));
    // Claude Code leaves `auto` by itself before it answers, for `default`. That is no change to put right.
    await boot({}, { models: () => models, setModel: (_model, id) => void runner.peer.notify('session.event', { id, message: inMode('default') }) });
    const { taskId, id } = await atRest();
    await turnOn(id);
    await setModel(id, 'sonnet');
    await settle();
    expect(methods(id)).toEqual(['start', 'send', 'setPermissionMode', 'setModel', 'setPermissionMode']);
    expect(modes()).toEqual(['auto', 'acceptEdits']);
    expect(await dto(taskId, id)).toMatchObject({ autoAccept: false, permissionMode: 'acceptEdits' });
    expect(changes(id)).toHaveLength(1);
  });

  it('when that mode cannot be set, the process is closed', async () => {
    const models = MODELS.map((m) => (m.value === 'sonnet' ? { ...m, autoMode: false } : m));
    let broken = false;
    await boot({}, { models: () => models, permissionMode: (mode) => { if (broken) throw new Error('boom'); return mode; } });
    const { id } = await atRest();
    await turnOn(id);
    broken = true;
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect(methods(id).slice(-3)).toEqual(['setModel', 'setPermissionMode', 'close']);
    await say(id);
    expect(starts(id).at(-1)).toMatchObject({ model: SONNET, permissionMode: 'acceptEdits' });
  });

  it('cannot be turned on for such a model, and a session of a plan that asks for it says why it is off', async () => {
    await boot();
    const { taskId, main } = await withWorker({ model: HAIKU }, ['w1']);
    const id = await spawn(main);
    const why = 'Haiku 5.5 has no auto mode, which auto-accept needs.';
    expect(starts(id)).toMatchObject([{ model: HAIKU, permissionMode: 'acceptEdits' }]);
    expect(await dto(taskId, id)).toMatchObject({ autoAccept: false });
    expect(changes(id)).toEqual([{ enabled: false, refused: why }]);
    expect(await turnOn(id)).toMatchObject({ status: 409, code: 'auto_accept_no_mode', message: why });
    expect(modes()).toEqual([]);
    // Off is what it is already.
    expect((await turnOn(id, false)).status).toBe(200);
  });
});

describe('what cannot be switched', () => {
  it('only Claude to Claude, by the rules of New task, and not while the end of a turn is unclear', async () => {
    await boot();
    const { id } = await atRest();
    const refused = async (model: string) => {
      const { status, code } = await setModel(id, model);
      return [status, code];
    };
    const inNewTask = async (model: string) => {
      const { status, code } = await call('POST', '/tasks', { request: 'x', workspaceId: workspace(), skipPlanner: true, agent: 'coder', model });
      return [status, code];
    };
    expect(await refused('ollama:qwen3:8b')).toEqual([409, 'model_switch_unavailable']);
    for (const model of ['fable', FABLE, 'claude-made-up-1']) expect(await refused(model), model).toEqual(await inNewTask(model));
    expect(await refused('fable')).toEqual([400, 'fable_off']);
    expect((await call('PUT', `/sessions/${id}/model`, { model: 'sonnet', effort: 'max' })).code).toBe('invalid_request');
    expect((await call('PUT', '/sessions/nope/model', { model: 'sonnet' })).status).toBe(404);
    expect([asked(), row(id).model, row(id).nextModel, switches(id)]).toEqual([[], OPUS, null, []]);

    h.ctx.db.update(sessions).set({ provider: 'ollama' }).where(eq(sessions.id, id)).run();
    expect(await refused('sonnet')).toEqual([409, 'model_switch_unavailable']);
    h.ctx.db.update(sessions).set({ provider: 'anthropic' }).where(eq(sessions.id, id)).run();

    await say(id);
    await begin(id);
    runner.peer.notify('session.turnUnclear', { id });
    await settle();
    expect(await refused('sonnet')).toEqual([409, 'turn_unclear']);
  });

  it('like a message, it needs the runner', async () => {
    await boot();
    const { id } = await atRest();
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect((await setModel(id, 'sonnet')).code).toBe('runner_offline');
    expect(row(id)).toMatchObject({ model: OPUS, nextModel: null });
  });

  it('until the runner has said who is in a turn, the pick waits', async () => {
    await boot();
    const { id } = await atRest();
    await reconnect({ liveSessionIds: [id], turns: null });
    expect((await setModel(id, 'sonnet')).status).toBe(200);
    expect([asked(), row(id).model, row(id).nextModel]).toEqual([[], OPUS, SONNET]);
  });
});

describe('how much another model reads again', () => {
  const api = (id: string, tokens: object) => ({ type: 'assistant', message: { id, model: OPUS, content: [{ type: 'text', text: 'Hi' }], usage: { input_tokens: 0, output_tokens: 700, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...tokens } } });
  const BOUNDARY = { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 50_300, post_tokens: 2_000 } };
  const RESET = { type: 'conversation_reset', trigger: 'clear' };
  const tokens = async (taskId: string, id: string) => (await dto(taskId, id)).contextTokens;

  it('is what the last request held, and nothing before the first one', async () => {
    await boot();
    const { taskId, id } = await start();
    expect(await tokens(taskId, id)).toBeNull();
    await end(id, api('m1', { input_tokens: 20_000 }), api('m2', { input_tokens: 300, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 30_000 }));
    expect(await tokens(taskId, id)).toBe(50_300);
    // What Claude Code asked beside the conversation does not count.
    h.ctx.db.insert(usage).values({ taskId, sessionId: id, kind: 'helper', source: 'gateway', provider: 'anthropic', model: HAIKU, input: 9 }).run();
    expect(await tokens(taskId, id)).toBe(50_300);
    // The number is the session's, not the model's.
    await setModel(id, 'sonnet');
    expect(await tokens(taskId, id)).toBe(50_300);
  });

  it.each([['a compaction', BOUNDARY], ['/clear', RESET]])('nobody knows it from %s to the next request', async (_, shortened) => {
    await boot();
    const { taskId, id } = await start();
    await end(id, api('m1', { input_tokens: 50_300 }), shortened);
    expect(await tokens(taskId, id)).toBeNull();
    await say(id);
    await begin(id);
    expect(await tokens(taskId, id)).toBeNull();
    await end(id, api('m2', { input_tokens: 8_000 }));
    expect(await tokens(taskId, id)).toBe(8_000);
    // Other events of the system say nothing about it.
    await play(id, { type: 'system', subtype: 'status', status: null });
    expect(await tokens(taskId, id)).toBe(8_000);
  });
});
