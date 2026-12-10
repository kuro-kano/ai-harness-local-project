import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { canAddBudget } from '@harness/shared';
import type { PendingApproval, SettingsPatch } from '@harness/shared';
import { approvals, sessions, tasks } from '../src/db/schema.ts';
import { insertSession, insertUsage, recordBroadcasts, startHarness } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

let h: TestHarness;
afterEach(() => h.dispose());

const send = (token: string, url = '/v1/messages') =>
  h.internalServer.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${token}` },
    payload: { model: 'mock-model', max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] },
  });
const set = (patch: SettingsPatch) => h.ctx.settings.update(patch);
const sessionRow = (id: string) => h.ctx.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
const taskRow = (id: string) => h.ctx.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

function budgetCard(taskId: string) {
  const cards = h.ctx.approvals.pendingForTask(taskId);
  expect(cards).toHaveLength(1);
  return cards[0] as Extract<PendingApproval, { kind: 'budget' }>;
}

describe('budget at the gateway', () => {
  it('lets a session spend up to its cap, then refuses with an Anthropic-style error and a card', async () => {
    h = await startHarness();
    const s = insertSession(h, { budgetUsd: 0.5 });
    insertUsage(h, { ...s, costUsd: 0.4999 });
    expect((await send(s.token)).statusCode).toBe(200);

    insertUsage(h, { ...s, costUsd: 0.0201 });
    const events = recordBroadcasts(h);
    const res = await send(s.token);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'HARNESS_BUDGET_EXCEEDED: session budget $0.5 reached ($0.52 used)' },
    });
    const card = budgetCard(s.taskId);
    expect(card).toMatchObject({ kind: 'budget', sessionId: s.sessionId, taskId: s.taskId });
    expect(card.request.exceeded).toEqual([{ scope: 'session', capUsd: 0.5, usedUsd: expect.closeTo(0.52, 10) }]);
    expect(sessionRow(s.sessionId).status).toBe('waiting');
    expect(taskRow(s.taskId).status).toBe('waiting');
    expect(h.ctx.tasks.get(s.taskId)?.pendingApprovals).toEqual([card]);
    expect(events).toEqual([
      { type: 'approval.created', approvalId: card.id, taskId: s.taskId, sessionId: s.sessionId, kind: 'budget' },
      { type: 'session.updated', taskId: s.taskId, sessionId: s.sessionId },
      { type: 'task.updated', taskId: s.taskId },
    ]);
  });

  it('shows each session its own cost and the task the sum', async () => {
    h = await startHarness();
    const a = insertSession(h);
    const b = insertSession(h, { taskId: a.taskId, key: 'w1' });
    insertSession(h, { taskId: a.taskId, key: 'w2' });
    insertUsage(h, { ...a, costUsd: 0.25 });
    insertUsage(h, { ...a, costUsd: 0.5 });
    insertUsage(h, { ...b, costUsd: 0.125 });
    const detail = h.ctx.tasks.get(a.taskId)!;
    expect(Object.fromEntries(detail.sessions.map((s) => [s.key, s.costUsd]))).toEqual({ main: 0.75, w1: 0.125, w2: 0 });
    expect(detail.costUsd).toBe(0.875);
  });

  it('counts every session of the task towards the task cap, and names each exceeded cap', async () => {
    h = await startHarness();
    const a = insertSession(h, { taskBudgetUsd: 1, budgetUsd: 0.6 });
    const b = insertSession(h, { taskId: a.taskId, key: 'w1', budgetUsd: 0.6 });
    insertUsage(h, { ...a, costUsd: 0.7 });
    insertUsage(h, { ...b, costUsd: 0.3 });
    expect((await send(b.token)).json()).toMatchObject({
      error: { message: 'HARNESS_BUDGET_EXCEEDED: task budget $1 reached ($1 used)' },
    });
    expect((await send(a.token)).json()).toMatchObject({
      error: { message: 'HARNESS_BUDGET_EXCEEDED: session budget $0.6 reached ($0.7 used); task budget $1 reached ($1 used)' },
    });
  });

  it('keeps one card per session and updates it when another cap is reached', async () => {
    h = await startHarness();
    const s = insertSession(h, { budgetUsd: 1, taskBudgetUsd: 2 });
    insertUsage(h, { ...s, costUsd: 1 });
    await send(s.token);
    const first = budgetCard(s.taskId);
    const events = recordBroadcasts(h);
    await send(s.token);
    expect(events).toEqual([]);

    insertUsage(h, { ...s, costUsd: 1 });
    await send(s.token);
    const second = budgetCard(s.taskId);
    expect(second.id).toBe(first.id);
    expect(second.request.exceeded.map((e) => e.scope)).toEqual(['session', 'task']);
  });

  it('refuses a stopped session without bringing a card back', async () => {
    h = await startHarness();
    const s = insertSession(h, { budgetUsd: 1 });
    insertUsage(h, { ...s, costUsd: 1 });
    h.ctx.db.update(sessions).set({ status: 'interrupted' }).where(eq(sessions.id, s.sessionId)).run();
    // Refused for its status before the budget is checked (DESIGN.md "อายุของ token").
    expect((await send(s.token)).statusCode).toBe(403);
    expect(h.ctx.approvals.pendingForTask(s.taskId)).toEqual([]);
    expect(sessionRow(s.sessionId).status).toBe('interrupted');
  });

  it('does not check budgets for count_tokens', async () => {
    h = await startHarness();
    const s = insertSession(h, { budgetUsd: 1 });
    insertUsage(h, { ...s, costUsd: 5 });
    expect((await send(s.token, '/v1/messages/count_tokens')).statusCode).toBe(200);
    expect(h.ctx.approvals.pendingForTask(s.taskId)).toEqual([]);
  });
});

describe('daily cap', () => {
  const NOON = new Date(2026, 11, 7, 12);

  it('applies in api_key mode only, across tasks, and never to Ollama', async () => {
    h = await startHarness({ now: () => NOON });
    const other = insertSession(h);
    insertUsage(h, { ...other, costUsd: 5, at: NOON });
    const s = insertSession(h);
    const local = insertSession(h, { provider: 'ollama' });
    expect(h.ctx.budget.check(s.sessionId)).toEqual([]);
    expect((await send(s.token)).statusCode).toBe(200);

    await set({ 'claude.auth_mode': 'api_key' });
    expect((await send(s.token)).json()).toMatchObject({ error: { message: 'HARNESS_BUDGET_EXCEEDED: day budget $5 reached ($5 used)' } });
    expect(h.ctx.budget.check(local.sessionId)).toEqual([]);

    await set({ 'budget.daily_usd': 6 });
    expect((await send(s.token)).statusCode).toBe(200);
  });

  it('gives a card without "add", and the server refuses "add" for it', async () => {
    h = await startHarness({ now: () => NOON });
    await set({ 'claude.auth_mode': 'api_key' });
    const s = insertSession(h, { budgetUsd: 5, taskBudgetUsd: 100 });
    insertUsage(h, { ...s, costUsd: 5, at: NOON });
    await send(s.token);
    const card = budgetCard(s.taskId);
    expect(card.request.exceeded.map((e) => e.scope)).toEqual(['session', 'day']);
    expect(canAddBudget(card.request)).toBe(false);
    expect(() => h.ctx.budget.decide(card, { kind: 'budget', decision: 'add', amountUsd: 1 })).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'budget_add_not_allowed' }),
    );
    expect(budgetCard(s.taskId).id).toBe(card.id);
    expect(sessionRow(s.sessionId).budgetUsd).toBe(5);
  });

  it('starts again at local midnight', async () => {
    let now = new Date(2026, 11, 7, 23, 59, 59);
    h = await startHarness({ now: () => now });
    await set({ 'claude.auth_mode': 'api_key' });
    const s = insertSession(h, { budgetUsd: 100, taskBudgetUsd: 100 });
    insertUsage(h, { ...s, costUsd: 5, at: new Date(2026, 11, 7, 0, 0, 0) });
    expect((await send(s.token)).statusCode).toBe(400);
    expect(h.ctx.usage.summary().today).toEqual({ date: '2026-12-07', costUsd: 5, capUsd: 5 });
    now = new Date(2026, 11, 8, 0, 0, 0);
    expect((await send(s.token)).statusCode).toBe(200);
    expect(h.ctx.usage.summary().today).toEqual({ date: '2026-12-08', costUsd: 0, capUsd: 5 });
  });

  it('follows TZ', async () => {
    const before = process.env.TZ;
    process.env.TZ = 'Asia/Bangkok';
    try {
      // 00:30 on 8 December in Bangkok, still 7 December in UTC.
      h = await startHarness({ now: () => new Date('2026-12-07T17:30:00Z') });
      const s = insertSession(h);
      insertUsage(h, { ...s, costUsd: 3, at: new Date('2026-12-07T16:59:59Z') });
      insertUsage(h, { ...s, costUsd: 0.25, at: new Date('2026-12-07T17:00:00Z') });
      expect(h.ctx.usage.summary().today).toMatchObject({ date: '2026-12-08', costUsd: 0.25 });
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('counts only gateway rows, while session and task caps count both sources', async () => {
    h = await startHarness({ now: () => NOON });
    await set({ 'claude.auth_mode': 'api_key' });
    const s = insertSession(h, { budgetUsd: 100, taskBudgetUsd: 100 });
    insertUsage(h, { ...s, costUsd: 50, source: 'sdk', at: NOON });
    expect((await send(s.token)).statusCode).toBe(200);
    expect(h.ctx.usage.summary().today.costUsd).toBe(0);

    insertUsage(h, { ...s, costUsd: 50, source: 'gateway', at: NOON });
    expect(h.ctx.usage.summary().today.costUsd).toBe(50);
    await send(s.token);
    expect(budgetCard(s.taskId).request.exceeded).toEqual([
      { scope: 'session', capUsd: 100, usedUsd: 100 },
      { scope: 'task', capUsd: 100, usedUsd: 100 },
      { scope: 'day', capUsd: 5, usedUsd: 50 },
    ]);
  });
});

describe('answering the budget card', () => {
  async function overBudget() {
    h = await startHarness();
    const s = insertSession(h, { budgetUsd: 1, taskBudgetUsd: 1.5 });
    insertUsage(h, { ...s, costUsd: 1.6 });
    await send(s.token);
    return { ...s, card: budgetCard(s.taskId) };
  }

  it('"add" raises every exceeded cap by the amount; too little gives a new card', async () => {
    const { card, sessionId, taskId, token } = await overBudget();
    h.ctx.budget.decide(card, { kind: 'budget', decision: 'add', amountUsd: 0.25 });
    expect(sessionRow(sessionId).budgetUsd).toBe(1.25);
    expect(taskRow(taskId).budgetCapUsd).toBe(1.75);
    expect(h.ctx.approvals.pendingForTask(taskId)).toEqual([]);

    expect((await send(token)).statusCode).toBe(400);
    const next = budgetCard(taskId);
    expect(next.id).not.toBe(card.id);
    expect(next.request.exceeded.map((e) => e.scope)).toEqual(['session']);
    h.ctx.budget.decide(next, { kind: 'budget', decision: 'add', amountUsd: 1 });
    expect(taskRow(taskId).budgetCapUsd).toBe(1.75);
    expect((await send(token)).statusCode).toBe(200);
  });

  it('"stop" interrupts the session and leaves the task idle', async () => {
    const { card, sessionId, taskId } = await overBudget();
    h.ctx.budget.decide(card, { kind: 'budget', decision: 'stop' });
    expect(sessionRow(sessionId)).toMatchObject({ status: 'interrupted', budgetUsd: 1 });
    expect(taskRow(taskId).status).toBe('idle');
  });

  it('answers a card only once, with an answer of its own kind', async () => {
    const { card, sessionId } = await overBudget();
    const { approvals: cards } = h.ctx;
    expect(() => cards.resolve(card.id, { kind: 'tool', decision: 'deny' })).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'wrong_decision_kind' }),
    );
    expect(() => cards.resolve('nope', { kind: 'budget', decision: 'stop' })).toThrow(
      expect.objectContaining({ statusCode: 404, code: 'approval_not_found' }),
    );
    h.ctx.budget.decide(card, { kind: 'budget', decision: 'add', amountUsd: 1 });
    expect(() => h.ctx.budget.decide(card, { kind: 'budget', decision: 'add', amountUsd: 1 })).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'approval_already_decided' }),
    );
    expect(sessionRow(sessionId).budgetUsd).toBe(2);
  });
});

describe('expiring cards', () => {
  it('closes only the named kinds of one session and answers 409 afterwards', async () => {
    h = await startHarness();
    const a = insertSession(h);
    const b = insertSession(h, { taskId: a.taskId, key: 'w1' });
    const request = {
      toolUseId: 'toolu_1',
      toolName: 'Bash',
      input: { command: 'npm init -y' },
      title: null,
      description: null,
      decisionReason: null,
      blockedPath: null,
      alwaysRules: null,
      defaultToNo: false,
    };
    const tool = h.ctx.approvals.create(a.sessionId, 'tool', request);
    const budget = h.ctx.approvals.create(a.sessionId, 'budget', { exceeded: [{ scope: 'task', capUsd: 1, usedUsd: 1 }] });
    const other = h.ctx.approvals.create(b.sessionId, 'tool', request);
    const events = recordBroadcasts(h);

    expect(h.ctx.approvals.expirePending(a.sessionId, ['tool', 'question']).map((c) => c.id)).toEqual([tool]);
    expect(events).toEqual([{ type: 'approval.resolved', approvalId: tool }]);
    expect(h.ctx.approvals.pendingForTask(a.taskId).map((c) => c.id)).toEqual([budget, other]);
    expect(() => h.ctx.approvals.resolve(tool, { kind: 'tool', decision: 'allow_once' })).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'approval_expired' }),
    );
    expect(h.ctx.db.select().from(approvals).where(eq(approvals.id, tool)).get()?.decidedAt).toEqual(expect.any(Number));
  });
});
