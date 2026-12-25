import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanWorker } from '@harness/shared';
import { approvals, events, plans, sessions, workspaces } from '../src/db/schema.ts';
import { newId } from '../src/ids.ts';
import { MailboxService } from '../src/services/mailbox.ts';
import { SessionEventsService } from '../src/services/session-events.ts';
import { Rounds } from '../src/sessions/rounds.ts';
import { IDLE, addReader, browser, connectRunner, insertSession, login, startHarness, tell, waitUntil } from './helpers.ts';
import type { FakeRunner, FakeRunnerOptions, TestHarness } from './helpers.ts';

/**
 * The result of a round of main with a fake runner (DESIGN.md "ผลของงาน"): app records it once the task is at
 * rest, from the state of the task and never from the words, and only once it has finished reacting.
 */

let h: TestHarness;
let runner: FakeRunner;
let cookie: string;
afterEach(() => h.dispose());

async function boot(options: FakeRunnerOptions = {}, root?: string) {
  h = await startHarness({ root, queueCheckMs: 20 });
  addReader(h);
  cookie = await login(h);
  runner = await connectRunner(h, options);
}
/** App stops and starts again on the same data, while the runner keeps its sessions. */
async function restartApp(options: FakeRunnerOptions) {
  const { root } = h;
  await h.close();
  await boot(options, root);
  await settle();
}
/** The runner was started again: what it had open is gone. */
async function restartRunner() {
  runner.socket.terminate();
  await waitUntil(() => h.ctx.runner.hello === null);
  runner = await connectRunner(h);
  await settle();
}
async function post(url: string, payload: object = {}) {
  const res = await h.publicServer.inject({ method: 'POST', url: `/api${url}`, headers: { ...browser(), cookie }, payload });
  return { status: res.statusCode, body: res.json(), code: res.json().error?.code as string | undefined };
}
async function settle() {
  for (let i = 0; i < 8; i++) await h.ctx.runner.request('auth.status', {});
}

const init = (id: string) => ({ type: 'system', subtype: 'init', session_id: `sdk-${id}` });
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, terminal_reason: 'completed', result: 'Done.' };
const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
async function play(id: string, ...list: object[]) {
  tell(runner, id, list);
  await settle();
}
/** A whole turn: what it says, then its end. */
const turn = (id: string, ...list: object[]) => play(id, init(id), ...list, SUCCESS, IDLE);

const WORKER: PlanWorker = { key: 'w1', agent: 'coder', model: 'claude-sonnet-5-5', effort: 'low', budget_usd: 0.5, brief: 'Write the fix.', depends_on: [], run: 'auto' };
/** Main can not write here, so its workers need not wait for it. Its first turn is running. */
async function startTask(workers: Partial<PlanWorker>[] = [{}]) {
  const known = h.ctx.db.select().from(workspaces).get();
  const workspaceId = known?.id ?? newId();
  if (!known) h.ctx.db.insert(workspaces).values({ id: workspaceId, name: 'demo' }).run();
  const res = await post('/tasks', { request: 'Fix the bug', workspaceId, skipPlanner: true, agent: 'orchestrator' });
  expect(res.status).toBe(201);
  const { taskId, sessionId: main } = res.body as { taskId: string; sessionId: string };
  const plan = h.ctx.db.select().from(plans).where(eq(plans.taskId, taskId)).get()!;
  h.ctx.db.update(plans).set({ editedJson: { ...plan.json, workers: workers.map((w) => ({ ...WORKER, ...w })) } }).where(eq(plans.id, plan.id)).run();
  await play(main, init(main));
  return { taskId, main };
}
const use = (id: string, tool: string, args: object = {}) =>
  runner.peer.request('harness.call', { id, toolUseId: newId(), tool, args } as Parameters<typeof runner.peer.request<'harness.call'>>[1]);
async function spawn(main: string, key = 'w1') {
  await use(main, 'spawn_worker', { key });
  await settle();
  return keyed(key).id;
}
const report = (id: string, status = 'done', summary = 'Fixed it.') => use(id, 'submit_report', { status, summary, artifacts: [], open_issues: [] });
/** A worker's turn in which it reports. */
async function reports(id: string, status = 'done') {
  await play(id, init(id));
  await report(id, status);
  await play(id, SUCCESS, IDLE);
}

const keyed = (key: string) => h.ctx.db.select().from(sessions).where(eq(sessions.key, key)).get()!;
const status = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!.status;
const ofType = (id: string, type: string) =>
  h.ctx.db.select().from(events).where(and(eq(events.sessionId, id), eq(events.type, type))).orderBy(events.seq).all();
const results = (id: string) => ofType(id, 'harness.result').map((e) => e.payloadJson);
const messages = (id: string) => ofType(id, 'harness.message').map((e) => e.payloadJson as { origin: string; beginsRound?: boolean; text: string });
/** The seq of the newest text of a session. */
const lastText = (id: string) => ofType(id, 'assistant').at(-1)!.seq;
const FINAL = '# แก้บั๊กแล้ว\n- w1: แก้ `a.ts`\n- w2: ตรวจแล้ว ไม่พบปัญหา';

describe('the result of a round', () => {
  it('is main’s last text once both workers have reported and every turn is over, and only then', async () => {
    await boot();
    const { main } = await startTask([{}, { key: 'w2', agent: 'reader', depends_on: ['w1'] }]);
    const w1 = await spawn(main);
    const w2 = await spawn(main, 'w2');
    await play(main, says('เริ่ม w1 และ w2 แล้ว'), SUCCESS, IDLE);
    // w1 works, and w2 waits for its report: neither is at rest.
    expect([status(w1), status(w2), results(main)]).toEqual(['running', 'queued', []]);

    await reports(w1);
    expect(status(w2)).toBe('running');
    await turn(main, says('w1 แก้เสร็จแล้ว รอ w2 ตรวจ'));
    expect(results(main)).toEqual([]);
    await reports(w2);
    expect(results(main)).toEqual([]);
    await turn(main, says(FINAL));
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
    expect([status(main), status(w1), status(w2)]).toEqual(['idle', 'done', 'done']);

    // Once only, also when app looks again.
    await restartApp({ liveSessionIds: [main] });
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
  });

  it('is recorded only once app has reacted: a worker without a report is reminded first, then app reports for it', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    await turn(w1, says('ทำอยู่'));
    expect(status(w1)).toBe('running');
    await turn(w1, says('อ่านแล้ว'));
    expect(messages(main).at(-1)).toMatchObject({ origin: 'worker', from: [{ status: 'partial' }] });
    expect(results(main)).toEqual([]);
    await turn(main, says('# w1 อ่านแล้ว\n- w1: อ่านแล้ว'));
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
  });

  it('comes after a restart of app that missed the end of main’s turn, once the runner has said so', async () => {
    await boot();
    const { main } = await startTask([]);
    await play(main, says('# เสร็จแล้ว'), SUCCESS);
    expect(results(main)).toEqual([]);
    await restartApp({ liveSessionIds: [main], turns: { inTurn: [] } });
    expect(status(main)).toBe('idle');
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
  });

  it('is in main’s transcript for every tab, and still there after a restart of app', async () => {
    await boot();
    const { main } = await startTask([]);
    await turn(main, says('# เสร็จแล้ว'));
    const seq = lastText(main);
    const read = async () => {
      const res = await h.publicServer.inject({ url: `/api/sessions/${main}/events?after=0`, headers: { ...browser(), cookie } });
      return (res.json() as { events: { type: string; payload: unknown }[] }).events.filter((e) => e.type === 'harness.result').map((e) => e.payload);
    };
    expect(await read()).toEqual([{ seq }]);
    await restartApp({ liveSessionIds: [] });
    expect(await read()).toEqual([{ seq }]);
  });

  it('a task whose coder is blocked gets one, although the reviewer is held, also with a third worker behind it', async () => {
    await boot();
    const { main } = await startTask([{}, { key: 'w2', agent: 'reader', depends_on: ['w1'] }, { key: 'w3', agent: 'reader', depends_on: ['w2'] }]);
    const w1 = await spawn(main);
    const [w2, w3] = [await spawn(main, 'w2'), await spawn(main, 'w3')];
    await play(main, says('เริ่มแล้ว'), SUCCESS, IDLE);
    await reports(w1, 'blocked');
    expect(results(main)).toEqual([]);
    // The report and the notice of the held reviewer, in one turn of main.
    await turn(main, says('# แก้ไม่ได้ เพราะไม่มีสิทธิ์\n- w1: ไม่มีสิทธิ์เขียน'));
    expect([status(w2), status(w3)]).toEqual(['queued', 'queued']);
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
  });

  it('is none while a worker works, and none while a card waits for the user', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    expect(results(main)).toEqual([]);
    await play(w1, init(w1));
    const asked = runner.peer.request('permission.request', { id: w1, toolUseId: 'tu-1', toolName: 'Read', input: { file_path: '/etc/hosts' } } as Parameters<typeof runner.peer.request<'permission.request'>>[1]);
    await settle();
    expect(status(w1)).toBe('waiting');
    expect(results(main)).toEqual([]);
    void asked.catch(() => {});
  });

  it.each([
    ['the runner was started again, which interrupted w1', async () => restartRunner()],
    ['the user stopped w1', async (w1: string) => expect((await post(`/sessions/${w1}/interrupt`)).status).toBe(200)],
  ])('is none when %s, while main had only said that it waits', async (_, stop) => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    await stop(w1);
    await settle();
    expect(status(w1)).toBe('interrupted');
    expect(results(main)).toEqual([]);
  });

  it('is none after a restart of app in the middle of the work', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    await restartApp({ liveSessionIds: [main, w1], turns: { inTurn: [w1] } });
    expect(status(w1)).toBe('running');
    expect(results(main)).toEqual([]);
    // The runner had not said yet who is in a turn: still nothing.
    await restartApp({ liveSessionIds: [main, w1], turns: null });
    await settle();
    expect(results(main)).toEqual([]);
  });

  it.each([
    [
      'Stop',
      async (main: string) => {
        expect((await post(`/sessions/${main}/interrupt`)).status).toBe(200);
        await play(main, { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['x'] }, IDLE);
      },
    ],
    ['an error', async (main: string) => play(main, { ...SUCCESS, subtype: 'error_during_execution', is_error: true, terminal_reason: 'model_error', result: 'Boom.' }, IDLE)],
  ])('is none after %s of main, and comes after Resume, which begins no round', async (_, end) => {
    await boot();
    const { main } = await startTask([]);
    await play(main, says('# ครึ่งทาง'));
    await end(main);
    await settle();
    expect(['interrupted', 'error']).toContain(status(main));
    expect(results(main)).toEqual([]);
    expect((await post(`/sessions/${main}/resume`)).status).toBe(200);
    await turn(main, says('# เสร็จแล้ว'));
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
    expect(messages(main).map((m) => [m.origin, m.beginsRound])).toEqual([
      ['user', true],
      ['harness', undefined],
    ]);
  });

  it('is none when main wrote nothing after the last report', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    await reports(w1);
    // Main answered the report with a tool call only.
    await turn(main, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-9', name: 'Read', input: {} }] } });
    expect(results(main)).toEqual([]);
  });

  it('a worker that failed has been reported by app, so the task gets one', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    await play(w1, init(w1), { ...SUCCESS, is_error: true, api_error_status: 500, terminal_reason: 'api_error', result: 'API Error' }, IDLE);
    expect(status(w1)).toBe('error');
    await turn(main, says('# w1 ล้ม\n- w1: API ล้ม'));
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
  });
});

describe('what the user says to main', () => {
  it('begins a round when the task is at rest, and else belongs to the round that runs', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    expect((await post(`/sessions/${main}/messages`, { text: 'ทำ README ด้วย' })).status).toBe(200);
    await turn(main, says('รับทราบ'));
    await reports(w1);
    await turn(main, says(FINAL));
    const first = lastText(main);
    expect(results(main)).toEqual([{ seq: first }]);
    expect((await post(`/sessions/${main}/messages`, { text: 'ขอบคุณ' })).status).toBe(200);
    await turn(main, says('ยินดีครับ'));
    expect(messages(main).filter((m) => m.origin === 'user').map((m) => [m.text, m.beginsRound])).toEqual([
      ['Fix the bug', true],
      ['ทำ README ด้วย', false],
      ['ขอบคุณ', true],
    ]);
    // Each round has its own.
    expect(results(main)).toEqual([{ seq: first }, { seq: lastText(main) }]);
  });

  it('to a worker leaves main’s result, and what the worker reports then makes main answer again', async () => {
    await boot();
    const { main } = await startTask([{ agent: 'reader' }]);
    const w1 = await spawn(main);
    await turn(main, says('รอ w1'));
    await reports(w1);
    await turn(main, says(FINAL));
    const first = lastText(main);
    expect((await post(`/sessions/${w1}/messages`, { text: 'ดู b.ts ด้วย' })).status).toBe(200);
    await settle();
    expect(messages(w1).at(-1)).not.toHaveProperty('beginsRound');
    await reports(w1);
    // The new report reaches main in the same round: no new result before main has answered it.
    expect(messages(main).at(-1)).toMatchObject({ origin: 'worker' });
    expect(results(main)).toEqual([{ seq: first }]);
    await turn(main, says('# ตรวจ b.ts แล้วด้วย'));
    expect(results(main)).toEqual([{ seq: first }, { seq: lastText(main) }]);
  });
});

describe('at rest', () => {
  /** Main idle with a text, and one worker in the state that `as` gives it. Who is in a turn is up to the test. */
  async function rest(as: { status?: string; sdkSessionId?: string | null; waitsFor?: string[]; holdsMail?: string | null; inTurn?: boolean } = {}) {
    h = await startHarness();
    const { sessionId: main, taskId } = insertSession(h);
    const { sessionId: w1 } = insertSession(h, { taskId, key: 'w1' });
    const db = h.ctx.db;
    db.update(sessions).set({ status: 'idle' }).where(eq(sessions.id, main)).run();
    db.update(sessions).set({ role: 'worker', parentId: main, status: (as.status ?? 'done') as 'done', sdkSessionId: as.sdkSessionId === undefined ? 'sdk-w1' : as.sdkSessionId }).where(eq(sessions.id, w1)).run();
    const log = new SessionEventsService(db, h.ctx.events);
    const mail = new MailboxService(db);
    log.add(main, 'harness.message', { origin: 'user', text: 'Fix it', beginsRound: true });
    log.add(main, 'assistant', says('# เสร็จแล้ว'));
    const rounds = new Rounds({
      db,
      events: log,
      mailbox: mail,
      approvals: h.ctx.approvals,
      ready: () => true,
      inTurn: (id) => id === w1 && (as.inTurn ?? false),
      waitsFor: () => as.waitsFor ?? [],
      holdsMail: () => as.holdsMail ?? null,
    });
    return { rounds, taskId, main, w1, log, mail };
  }

  it('a task whose sessions are idle or done, with nothing on its way, is at rest and gets its result', async () => {
    const { rounds, taskId, main } = await rest();
    expect(rounds.atRest(taskId)).toBe(true);
    rounds.check(taskId);
    expect(results(main)).toEqual([{ seq: lastText(main) }]);
  });

  it.each([
    ['in a turn', { status: 'idle', inTurn: true }],
    ['running', { status: 'running' }],
    ['at a card', { status: 'waiting' }],
    ['waiting for the plan limit to reset', { status: 'limited' }],
    ['queued for a slot, the lock or the 5-hour limit', { status: 'queued' }],
    ['queued, new, for the lock', { status: 'queued', sdkSessionId: null }],
  ])('is not when a worker is %s', async (_, as) => {
    const { rounds, taskId, main } = await rest(as);
    expect(rounds.atRest(taskId)).toBe(false);
    rounds.check(taskId);
    expect(results(main)).toEqual([]);
  });

  it('is when a new worker waits for the report of one that is blocked, or of one that main has not started', async () => {
    const { rounds, taskId } = await rest({ status: 'queued', sdkSessionId: null, waitsFor: ['w0'] });
    expect(rounds.atRest(taskId)).toBe(true);
  });

  it('is not while mail or a message is on its way, unless it waits for a session that the user stopped', async () => {
    const { rounds, taskId, main, w1, log, mail } = await rest();
    mail.add({ taskId, from: main, to: w1, type: 'instruction', body: { text: 'Again.' } });
    expect(rounds.atRest(taskId)).toBe(false);
    const stopped = new Rounds({ db: h.ctx.db, events: log, mailbox: mail, approvals: h.ctx.approvals, ready: () => true, inTurn: () => false, waitsFor: () => [], holdsMail: () => 'stopped' });
    expect(stopped.atRest(taskId)).toBe(true);
    mail.delivered(mail.waiting(w1));
    log.add(main, 'harness.message', { origin: 'harness', text: 'x', unsent: true });
    expect(rounds.atRest(taskId)).toBe(false);
  });

  it('is not while a card waits for the user, also between turns', async () => {
    const { rounds, taskId, main } = await rest();
    h.ctx.db.insert(approvals).values({ id: newId(), sessionId: main, kind: 'budget', requestJson: { exceeded: [{ scope: 'task', capUsd: 1, usedUsd: 1 }] }, createdAt: Date.now() }).run();
    expect(h.ctx.approvals.pendingForTask(taskId)).toHaveLength(1);
    expect(rounds.atRest(taskId)).toBe(false);
  });

  it.each([
    ['interrupted', 'interrupted'],
    ['in error, without a report since', 'error'],
  ])('has no result while a worker is %s', async (_, as) => {
    const { rounds, taskId, main, w1, log } = await rest({ status: as });
    log.add(w1, 'harness.error', { code: 'api_error', message: 'Boom.' });
    expect(rounds.atRest(taskId)).toBe(true);
    rounds.check(taskId);
    expect(results(main)).toEqual([]);
  });

  it('has none before the runner has said who is in a turn', async () => {
    const { taskId, main, log, mail } = await rest();
    new Rounds({ db: h.ctx.db, events: log, mailbox: mail, approvals: h.ctx.approvals, ready: () => false, inTurn: () => false, waitsFor: () => [], holdsMail: () => null }).check(taskId);
    expect(results(main)).toEqual([]);
  });
});
