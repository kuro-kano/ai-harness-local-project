import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { PlanLimitStatus, PlanLimitWindow, toPercent } from '@harness/shared';
import type { SessionLimit } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { planLimits } from '../db/schema.ts';
import type { EventsHub } from './events-hub.ts';
import type { SettingsService } from './settings.ts';

const maybe = <T extends z.ZodType>(type: T) => type.optional().catch(undefined);
const WindowInfo = z.object({ status: maybe(PlanLimitStatus), utilization: maybe(z.number()), resetsAt: maybe(z.number()) });
type WindowInfo = z.infer<typeof WindowInfo>;

/**
 * `rate_limit_info` of the SDK's rate_limit_event (checked against SDK 0.3.337). Its own fields
 * describe the window named by rateLimitType; `unifiedWindows` is not in the SDK's types.
 */
const RateLimitInfo = WindowInfo.extend({
  status: PlanLimitStatus,
  rateLimitType: maybe(z.string()),
  isUsingOverage: maybe(z.boolean()),
  unifiedWindows: maybe(z.object({ five_hour: maybe(WindowInfo), seven_day: maybe(WindowInfo) })),
});

const toMs = (seconds: number | undefined) => (seconds === undefined ? null : seconds * 1000);

/** What a rate_limit_event says about the plan's windows, and the limit the session has hit, if any. */
export function readRateLimit(raw: unknown): { windows: Map<PlanLimitWindow, WindowInfo>; limit: SessionLimit | null } | null {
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
  if (status !== 'rejected') return { windows, limit: null };

  // The event may name an overage window. The session can go on when the plan's own windows have reset.
  const full = [...windows].filter(([, w]) => w.status === 'rejected').sort(([, a], [, b]) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  return {
    windows,
    limit: { window: full?.[0] ?? named, resetsAt: toMs(full?.[1].resetsAt ?? resetsAt), extraUsage: info.isUsingOverage ?? false },
  };
}

export type PlanLimitsDeps = {
  db: Db;
  settings: Pick<SettingsService, 'get'>;
  events: Pick<EventsHub, 'broadcast'>;
  now?: () => Date;
};

/** The plan's 5-hour and weekly windows, as the last session reported them (DESIGN.md "Plan limits"). */
export class PlanLimitsService {
  readonly #deps: PlanLimitsDeps;
  readonly #now: () => number;

  constructor(deps: PlanLimitsDeps) {
    this.#deps = deps;
    this.#now = () => (deps.now?.() ?? new Date()).getTime();
  }

  /** Stores what a rate_limit_event says. Returns the limit the session has hit, or undefined when the event cannot be read. */
  record(raw: unknown): SessionLimit | null | undefined {
    const read = readRateLimit(raw);
    if (!read) return undefined;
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
