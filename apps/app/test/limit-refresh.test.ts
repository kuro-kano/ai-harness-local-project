import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageSummary } from '@harness/shared';
import { browser, connectRunner, login, startHarness, usageRows } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 9, 12);
const RESET = NOW / 1000 + 3600;

let h: TestHarness;
let cookie: string;
beforeEach(async () => {
  h = await startHarness({ now: () => new Date(NOW) });
  cookie = await login(h);
});
afterEach(() => h.dispose());

const refresh = async () => {
  const res = await h.publicServer.inject({ method: 'POST', url: '/api/usage/refresh', headers: { ...browser(), cookie } });
  return { status: res.statusCode, body: res.json<UsageSummary & { error?: { code: string; message: string } }>() };
};
const limitEvent = (status: string, utilization: number) => ({
  type: 'rate_limit_event',
  rate_limit_info: { status, rateLimitType: 'five_hour', resetsAt: RESET, unifiedWindows: { five_hour: { utilization, resetsAt: RESET }, seven_day: { utilization: 0.31, resetsAt: RESET } } },
});
const answer = { type: 'assistant', message: { id: 'msg_1', model: 'claude-haiku-5-5', usage: { input_tokens: 400, output_tokens: 4 } } };
const success = { type: 'result', subtype: 'success', is_error: false };
const failure = (status: number, result: string) => ({ type: 'result', subtype: 'success', is_error: true, api_error_status: status, result });
const claude = async () => (await h.ctx.health.check({ force: true })).claude;

describe('POST /api/usage/refresh', () => {
  it('makes one request on Haiku and returns the new limits with their time', async () => {
    const limitsCheck = vi.fn(() => [answer, limitEvent('allowed', 0.4), success]);
    await connectRunner(h, { limitsCheck });
    await h.ctx.catalog.refresh();
    h.ctx.health.reportSession('subscription', 'an old refusal');
    const { status, body } = await refresh();
    expect(status).toBe(200);
    expect(body.planLimits).toMatchObject([
      { window: 'five_hour', utilization: 0.4, resetsAt: RESET * 1000, updatedAt: NOW },
      { window: 'seven_day', utilization: 0.31, updatedAt: NOW },
    ]);
    expect(limitsCheck.mock.calls).toEqual([[{ model: 'claude-haiku-5-5', effort: 'low' }]]);
    // In the ledger like every other call, for no task. It is not money spent today.
    expect(usageRows(h)).toMatchObject([{ taskId: null, sessionId: null, source: 'sdk', model: 'claude-haiku-5-5', input: 400, output: 4 }]);
    expect(body.today.costUsd).toBe(0);
    expect(await claude()).toMatchObject({ state: 'ok' });
  });

  it('shares one request between clicks in two windows', async () => {
    const limitsCheck = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return [limitEvent('allowed', 0.4), success];
    });
    await connectRunner(h, { limitsCheck });
    expect((await Promise.all([refresh(), refresh()])).map((r) => r.status)).toEqual([200, 200]);
    expect(limitsCheck).toHaveBeenCalledTimes(1);
    await refresh();
    expect(limitsCheck).toHaveBeenCalledTimes(2);
  });

  it('counts a call that was refused because the plan is used up', async () => {
    await connectRunner(h, { limitsCheck: () => [limitEvent('rejected', 1), failure(429, 'Over the limit')] });
    const { status, body } = await refresh();
    expect(status).toBe(200);
    expect(body.planLimits[0]).toMatchObject({ window: 'five_hour', status: 'rejected', utilization: 1 });
  });

  it('a refused token is an error and turns Claude health red', async () => {
    await connectRunner(h, { limitsCheck: () => [{ type: 'assistant', error: 'authentication_failed' }, failure(401, 'Invalid bearer token')] });
    expect(await refresh()).toMatchObject({ status: 502, body: { error: { code: 'limits_auth_failed', message: 'Invalid bearer token' } } });
    expect(await claude()).toMatchObject({ state: 'error', code: 'session_auth_failed' });
  });

  it.each([
    ['an answer without limits', () => [answer, success], 'no plan limits'],
    ['an API error', () => [failure(529, 'Overloaded')], 'Overloaded'],
    [
      'a runner that fails',
      () => {
        throw new Error('No answer from Claude within 45 s');
      },
      'within 45 s',
    ],
  ])('%s is an error and changes no limit', async (_what, limitsCheck, message) => {
    await connectRunner(h, { limitsCheck });
    expect(await refresh()).toMatchObject({ status: 502, body: { error: { code: 'limits_unavailable', message: expect.stringContaining(message) } } });
    expect(h.ctx.usage.summary().planLimits).toEqual([]);
    // The next click tries again.
    expect((await refresh()).status).toBe(502);
  });

  it('needs a runner and the subscription mode', async () => {
    expect(await refresh()).toMatchObject({ status: 503, body: { error: { code: 'runner_offline' } } });
    const limitsCheck = vi.fn(() => []);
    await connectRunner(h, { limitsCheck });
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect(await refresh()).toMatchObject({ status: 409, body: { error: { code: 'not_subscription' } } });
    expect(limitsCheck).not.toHaveBeenCalled();
  });
});
