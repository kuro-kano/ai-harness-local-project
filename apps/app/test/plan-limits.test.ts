import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordBroadcasts, startHarness } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 7, 12);
const inHours = (hours: number) => NOW / 1000 + hours * 3600;
const ms = (seconds: number) => seconds * 1000;

let h: TestHarness;
let clock: number;
beforeEach(async () => {
  clock = NOW;
  h = await startHarness({ now: () => new Date(clock) });
});
afterEach(() => h.dispose());

const record = (info: object) => h.ctx.planLimits.record(info);
const windows = () => Object.fromEntries(h.ctx.usage.summary().planLimits.map(({ window, updatedAt: _, ...rest }) => [window, rest]));

describe('plan limits', () => {
  it('stores the window an event names, in milliseconds', () => {
    const sent = recordBroadcasts(h);
    expect(record({ status: 'allowed_warning', rateLimitType: 'seven_day_sonnet', utilization: 0.8, resetsAt: inHours(50) })).toBeNull();
    expect(windows()).toEqual({ seven_day_sonnet: { status: 'allowed_warning', utilization: 0.8, resetsAt: ms(inHours(50)) } });
    expect(sent).toEqual([{ type: 'usage.updated', taskId: null }]);
  });

  it('stores both windows of unifiedWindows, which know more than the event itself', () => {
    record({
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAt: inHours(2),
      unifiedWindows: {
        five_hour: { status: 'allowed_warning', utilization: 0.9, resetsAt: inHours(2) },
        seven_day: { utilization: 0.31, resetsAt: inHours(70) },
      },
    });
    expect(windows()).toEqual({
      five_hour: { status: 'allowed_warning', utilization: 0.9, resetsAt: ms(inHours(2)) },
      seven_day: { status: 'allowed', utilization: 0.31, resetsAt: ms(inHours(70)) },
    });
  });

  it('keeps the utilization it knows until the window resets', () => {
    record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5, resetsAt: inHours(2) });
    record({ status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: inHours(2) });
    expect(windows().five_hour).toMatchObject({ status: 'allowed_warning', utilization: 0.5 });
    record({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: inHours(7) });
    expect(windows().five_hour).toMatchObject({ status: 'allowed', utilization: null, resetsAt: ms(inHours(7)) });
  });

  it.each(['overage', 'seven_day_overage_included', 'something_new'])('does not store the window %s', (rateLimitType) => {
    expect(record({ status: 'allowed', rateLimitType, utilization: 0.1, resetsAt: inHours(1) })).toBeNull();
    expect(windows()).toEqual({});
  });

  it('cannot read an event without a known status, and ignores broken fields', () => {
    expect(record({ status: 'maybe' })).toBeUndefined();
    expect(record(null as unknown as object)).toBeUndefined();
    expect(record({ status: 'allowed', rateLimitType: 'five_hour', utilization: 'x', unifiedWindows: 7 })).toBeNull();
    expect(windows().five_hour).toEqual({ status: 'allowed', utilization: null, resetsAt: null });
  });

  it('says which limit was hit and when the session can go on', () => {
    expect(record({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: inHours(9) })).toEqual({ window: 'seven_day_opus', resetsAt: ms(inHours(9)), extraUsage: false });
    expect(record({ status: 'rejected' })).toEqual({ window: null, resetsAt: null, extraUsage: false });
    // Named after the extra usage, but the plan's own windows are what has to reset.
    const full = (hours: number) => ({ status: 'rejected', utilization: 1, resetsAt: inHours(hours) });
    expect(
      record({ status: 'rejected', rateLimitType: 'overage', resetsAt: inHours(600), isUsingOverage: true, unifiedWindows: { five_hour: full(2), seven_day: full(30) } }),
    ).toEqual({ window: 'seven_day', resetsAt: ms(inHours(30)), extraUsage: true });
  });
});

describe("Fable's share of the plan", () => {
  const FABLE = 'claude-fable-9';
  const share = (info: object, model = FABLE) => h.ctx.planLimits.record({ status: 'allowed', ...info }, model);
  const window = (values: object) => ({ unifiedWindows: { seven_day_overage_included: values } });
  const claimed = (values: object) => ({ usageScopes: { claimed: { usage_scope: 'x', ...values }, others: [] } });
  const usedUp = { window: 'fable_share', resetsAt: ms(inHours(20)), extraUsage: false };

  it.each([
    ['the window', window({ utilization: 1, resetsAt: inHours(20) })],
    ['the window by its status', window({ status: 'rejected', utilization: 0.99, resetsAt: inHours(20) })],
    ['the scope', claimed({ at_limit: true, utilization: 0.98, resets_at: inHours(20) })],
    ['one of both', { ...window({ utilization: 0.4, resetsAt: inHours(9) }), ...claimed({ at_limit: true, resets_at: inHours(20) }) }],
  ])('is used up when %s says so, before anything is refused, until the reset', async (_, info) => {
    expect(share(info)).toEqual(usedUp);
    expect(h.ctx.planLimits.fableUsedUpUntil()).toBe(ms(inHours(20)));
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect(h.ctx.planLimits.fableUsedUpUntil()).toBeNull();
    await h.ctx.settings.update({ 'claude.auth_mode': 'subscription' });
    clock = ms(inHours(20));
    expect(h.ctx.planLimits.fableUsedUpUntil()).toBeNull();
  });

  it('stops only Fable, and what is not used up, is not known or is about another model stops nothing', () => {
    expect(share(window({ utilization: 1, resetsAt: inHours(20) }), 'claude-opus-9')).toBeNull();
    clock = ms(inHours(21));
    for (const info of [window({ utilization: 0.99, resetsAt: inHours(40) }), claimed({ at_limit: false, utilization: 0.5 }), { usageScopes: { others: [{ at_limit: true, utilization: 1 }] } }, { usageScopes: 7 }, {}]) {
      expect(share(info), JSON.stringify(info)).toBeNull();
    }
    expect(share(claimed({ at_limit: true, resets_at: inHours(50) }), 'claude-opus-9')).toBeNull();
    expect(h.ctx.planLimits.fableUsedUpUntil()).toBeNull();
  });

  it('is named in the log once for each field, without its numbers', async () => {
    const lines: { msg: string; field?: string }[] = [];
    await h.dispose();
    h = await startHarness({ now: () => new Date(clock), log: pino({ level: 'info' }, { write: (line: string) => void lines.push(JSON.parse(line)) }) });
    for (let i = 0; i < 3; i++) share(window({ utilization: 0.123, resetsAt: inHours(20) }));
    share(claimed({ utilization: 0.123 }));
    const said = lines.filter((l) => l.field);
    expect(said.map((l) => l.field)).toEqual(['unifiedWindows.seven_day_overage_included', 'usageScopes.claimed']);
    expect(JSON.stringify(said)).not.toContain('0.123');
  });
});

describe('holdNewWorkers', () => {
  const use = (utilization: number, extra: object = {}) => record({ status: 'allowed', rateLimitType: 'five_hour', utilization, resetsAt: inHours(2), ...extra });
  const hold = () => h.ctx.planLimits.holdNewWorkers();

  it('compares the 5-hour window with the setting', async () => {
    expect(hold()).toBe(false);
    use(0.84);
    expect(hold()).toBe(false);
    use(0.85);
    expect(hold()).toBe(true);
    await h.ctx.settings.update({ 'limits.five_hour_pause_pct': 90 });
    expect(hold()).toBe(false);
  });

  it('holds while the window is used up, whatever the percentage says, and not after its reset', () => {
    use(0.1, { status: 'rejected' });
    expect(hold()).toBe(true);
    clock = ms(inHours(2));
    expect(hold()).toBe(false);
  });

  it('looks at the 5-hour window only, and only in subscription mode', async () => {
    record({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.99, resetsAt: inHours(9) });
    expect(hold()).toBe(false);
    use(0.99);
    await h.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    expect(hold()).toBe(false);
  });
});
