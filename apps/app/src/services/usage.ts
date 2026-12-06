import { asc, gte, sql } from 'drizzle-orm';
import type { UsageSummary } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { planLimits, usage } from '../db/schema.ts';
import type { SettingsService } from './settings.ts';

/** Start of the local day; the day boundary follows TZ (Asia/Bangkok in compose.yaml). */
export function startOfLocalDay(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function localDateString(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The rail's meters: plan limits (subscription) or today's spend (API key). Full page in P4. */
export class UsageService {
  readonly #db: Db;
  readonly #settings: Pick<SettingsService, 'get'>;
  readonly #now: () => Date;

  constructor(db: Db, settings: Pick<SettingsService, 'get'>, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#settings = settings;
    this.#now = now;
  }

  summary(): UsageSummary {
    const now = this.#now();
    const dayStart = startOfLocalDay(now);
    const today = this.#db
      .select({ cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)` })
      .from(usage)
      .where(gte(usage.createdAt, dayStart.getTime()))
      .get();
    const limits = this.#db.select().from(planLimits).orderBy(asc(planLimits.window)).all();
    return {
      authMode: this.#settings.get('claude.auth_mode'),
      today: {
        date: localDateString(dayStart),
        costUsd: today?.cost ?? 0,
        capUsd: this.#settings.get('budget.daily_usd'),
      },
      planLimits: limits.map((l) => ({
        window: l.window,
        status: l.status,
        utilization: l.utilization,
        resetsAt: l.resetsAt,
        updatedAt: l.updatedAt,
      })),
    };
  }
}
