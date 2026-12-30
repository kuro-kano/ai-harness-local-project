import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { PlanLimitStatus, PlanLimitWindow, isFable, toPercent } from '@harness/shared';
import type { SessionLimit } from '@harness/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.ts';
import { planLimits } from '../db/schema.ts';
import type { EventsHub } from './events-hub.ts';
import type { SettingsService } from './settings.ts';

const maybe = <T extends z.ZodType>(type: T) => type.optional().catch(undefined);
const WindowInfo = z.object({ status: maybe(PlanLimitStatus), utilization: maybe(z.number()), resetsAt: maybe(z.number()) });
type WindowInfo = z.infer<typeof WindowInfo>;

/**
 * `rate_limit_info` of the SDK's rate_limit_event (checked against SDK 0.3.358). Its own fields
 * describe the window named by rateLimitType; `unifiedWindows` is not in the SDK's types.
 */
const RateLimitInfo = WindowInfo.extend({
  status: PlanLimitStatus,
  rateLimitType: maybe(z.string()),
  isUsingOverage: maybe(z.boolean()),
  unifiedWindows: maybe(z.object({ five_hour: maybe(WindowInfo), seven_day: maybe(WindowInfo), seven_day_overage_included: maybe(WindowInfo) })),
  usageScopes: maybe(z.object({ claimed: maybe(z.object({ utilization: maybe(z.number()), resets_at: maybe(z.number()), at_limit: maybe(z.boolean()) })) })),
});

/** How much of Fable's share of the plan is used, and which field said so. */
type FableShare = { field: 'unifiedWindows.seven_day_overage_included' | 'usageScopes.claimed'; usedUp: boolean; utilization: number | undefined; resetsAt: number | undefined };

/**
 * The one place that reads it (DESIGN.md "เลือก model ได้อิสระ", decision 13). Which of the two fields Anthropic
 * sends shows only with a real login. `claimed` is the limit that the answer itself counted toward, so it is
 * Fable's only when a Fable model answered.
 */
function fableShare({ unifiedWindows, usageScopes }: z.infer<typeof RateLimitInfo>, model: string): FableShare | null {
  const window = unifiedWindows?.seven_day_overage_included;
  const scope = isFable(model) ? usageScopes?.claimed : undefined;
  const read: FableShare[] = [];
  if (window) read.push({ field: 'unifiedWindows.seven_day_overage_included', usedUp: window.status === 'rejected' || (window.utilization ?? 0) >= 1, utilization: window.utilization, resetsAt: window.resetsAt });
  if (scope) read.push({ field: 'usageScopes.claimed', usedUp: scope.at_limit === true || (scope.utilization ?? 0) >= 1, utilization: scope.utilization, resetsAt: scope.resets_at });
  // When both came: the one that says that it is used up.
  return read.find((share) => share.usedUp) ?? read[0] ?? null;
}

/** With one of these the session would go on and could cost money, so app stops it. A used-up window of the plan itself ends the turn. */
export const mustStop = (limit: SessionLimit | null): boolean => limit !== null && (limit.extraUsage || limit.window === 'fable_share');

const toMs = (seconds: number | undefined) => (seconds === undefined ? null : seconds * 1000);

/** What a rate_limit_event says about the plan's windows, and the limit the session has hit, if any. */
export function readRateLimit(raw: unknown, model = ''): { windows: Map<PlanLimitWindow, WindowInfo>; limit: SessionLimit | null; fable: FableShare | null } | null {
  const parsed = RateLimitInfo.safeParse(raw);
  if (!parsed.success) return null;
  const info = parsed.data;
  const { status, utilization, resetsAt } = info;
  const named = PlanLimitWindow.safeParse(info.rateLimitType).data ?? null;
  const windows = new Map<PlanLimitWindow, WindowInfo>();
  if (named) windows.set(named, { status, utilization, resetsAt });
  for (const window of ['five_hour', 'seven_day'] as const) {
    const unified = info.unifiedWindows?.[window];
    if (unified) windows.set(window, { ...windows.get(window), ...defined(unified) });
  }
  const fable = fableShare(info, model);
  if (fable) windows.set('fable_share', { status: fable.usedUp ? 'rejected' : 'allowed', utilization: fable.utilization, resetsAt: fable.resetsAt });
  if (status !== 'rejected') {
    // The next message could run on paid credits, so this is a limit before anything is refused.
    const usedUp = fable?.usedUp === true && isFable(model);
    return { windows, limit: usedUp ? { window: 'fable_share', resetsAt: toMs(fable.resetsAt), extraUsage: false } : null, fable };
  }

  // The event may name an overage window. The session can go on when the plan's own windows have reset.
  const full = [...windows].filter(([, w]) => w.status === 'rejected').sort(([, a], [, b]) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  return {
    windows,
    limit: { window: full?.[0] ?? named, resetsAt: toMs(full?.[1].resetsAt ?? resetsAt), extraUsage: info.isUsingOverage ?? false },
    fable,
  };
}

export type PlanLimitsDeps = {
  db: Db;
  settings: Pick<SettingsService, 'get'>;
  events: Pick<EventsHub, 'broadcast'>;
  log: Logger;
  now?: () => Date;
};

/** The plan's 5-hour and weekly windows, as the last session reported them (DESIGN.md "Plan limits"). */
export class PlanLimitsService {
  readonly #deps: PlanLimitsDeps;
  readonly #now: () => number;
  /** Fields of Fable's share that the log has named already. */
  readonly #seen = new Set<string>();

  constructor(deps: PlanLimitsDeps) {
    this.#deps = deps;
    this.#now = () => (deps.now?.() ?? new Date()).getTime();
  }

  /** Stores what a rate_limit_event says, in a session on `model`. Returns the limit the session has hit, or undefined when the event cannot be read. */
  record(raw: unknown, model = ''): SessionLimit | null | undefined {
    const read = readRateLimit(raw, model);
    if (!read) return undefined;
    if (read.fable && !this.#seen.has(read.fable.field)) {
      this.#seen.add(read.fable.field);
      this.#deps.log.info({ field: read.fable.field }, "Claude Code says how much of Fable's share of the plan is used");
    }
    this.#deps.db.transaction(() => {
      for (const [window, values] of read.windows) this.#store(window, values);
    });
    if (read.windows.size > 0) this.#deps.events.broadcast({ type: 'usage.updated', taskId: null });
    return read.limit;
  }

  /** True when the 5-hour window is too full to start another worker. The queue of P3 asks this. */
  holdNewWorkers(): boolean {
    const { db, settings } = this.#deps;
    if (settings.get('claude.auth_mode') !== 'subscription') return false;
    const row = db.select().from(planLimits).where(eq(planLimits.window, 'five_hour')).get();
    if (!row || (row.resetsAt !== null && row.resetsAt <= this.#now())) return false;
    return row.status === 'rejected' || (toPercent(row.utilization) ?? 0) >= settings.get('limits.five_hour_pause_pct');
  }

  /**
   * When Fable's share of the plan is used up and has not reset: the time of the reset. Nothing starts a turn on
   * Fable until then. Null also when nobody said when it resets, because then app could never know that it has.
   */
  fableUsedUpUntil(): number | null {
    const { db, settings } = this.#deps;
    if (settings.get('claude.auth_mode') !== 'subscription') return null;
    const row = db.select().from(planLimits).where(eq(planLimits.window, 'fable_share')).get();
    return row?.status === 'rejected' && row.resetsAt !== null && row.resetsAt > this.#now() ? row.resetsAt : null;
  }

  /** When a window resets, as the last session reported it. Null when nobody knows. */
  resetsAt(window: PlanLimitWindow): number | null {
    return this.#deps.db.select({ resetsAt: planLimits.resetsAt }).from(planLimits).where(eq(planLimits.window, window)).get()?.resetsAt ?? null;
  }

  #store(window: PlanLimitWindow, { status, utilization, resetsAt }: WindowInfo): void {
    const { db } = this.#deps;
    const before = db.select().from(planLimits).where(eq(planLimits.window, window)).get();
    // What an event leaves out is still true while the window has not reset.
    const known = before && (resetsAt === undefined || before.resetsAt === toMs(resetsAt)) ? before : null;
    const values = {
      status: status ?? known?.status ?? 'allowed',
      utilization: utilization ?? known?.utilization ?? null,
      resetsAt: toMs(resetsAt) ?? known?.resetsAt ?? null,
      updatedAt: this.#now(),
    };
    db.insert(planLimits).values({ window, ...values }).onConflictDoUpdate({ target: planLimits.window, set: values }).run();
  }
}

const defined = (values: WindowInfo): WindowInfo => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
