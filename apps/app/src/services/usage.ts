import { and, asc, eq, gte, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { costUsd } from '@harness/shared';
import type { ModelEntry, Provider, UsageSource, UsageSummary, UsageTokens } from '@harness/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.ts';
import { planLimits, usage } from '../db/schema.ts';
import type { EventsHub } from './events-hub.ts';
import type { ModelsService } from './models.ts';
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

/**
 * The models.yaml entry that prices a call: the model the response names, then the longest
 * id that is a prefix of it (a dated id, which ends in -20261101 for example), then the
 * session's own model.
 */
export function findPricedModel(
  models: readonly ModelEntry[],
  reported: string | null,
  sessionModel: string,
): { entry: ModelEntry | null; matchedReported: boolean } {
  if (reported) {
    const exact = models.find((m) => m.id === reported);
    if (exact) return { entry: exact, matchedReported: true };
    const prefixes = models.filter((m) => reported.startsWith(m.id)).sort((a, b) => b.id.length - a.id.length);
    if (prefixes[0]) return { entry: prefixes[0], matchedReported: true };
  }
  return { entry: models.find((m) => m.id === sessionModel) ?? null, matchedReported: false };
}

export type UsageKind = (typeof usage.$inferInsert)['kind'] & string;

export type UsageRecord = {
  taskId: string | null;
  sessionId: string | null;
  kind: UsageKind;
  source: UsageSource;
  provider: Provider;
  /** The model the response names, or null when it names none. */
  reportedModel: string | null;
  sessionModel: string;
  tokens: UsageTokens;
};

export type UsageDeps = {
  db: Db;
  settings: Pick<SettingsService, 'get'>;
  models: Pick<ModelsService, 'load'>;
  events: Pick<EventsHub, 'broadcast'>;
  log: Logger;
  now?: () => Date;
};

/** The usage ledger: prices and stores calls, sums them for the caps and the rail's meters. */
export class UsageService {
  readonly #deps: UsageDeps;
  readonly #now: () => Date;

  constructor(deps: UsageDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  /** Stores one API call and returns its row. With `rowId`, that row gets the new counts and cost instead. */
  record(call: UsageRecord, rowId: number | null = null): number {
    const { models, web_search_per_1000 } = this.#deps.models.load();
    const { entry, matchedReported } = findPricedModel(models, call.reportedModel, call.sessionModel);
    if (!entry && call.provider === 'anthropic') {
      this.#deps.log.warn({ model: call.reportedModel, sessionModel: call.sessionModel }, 'no price in models.yaml, cost stored as $0');
    }
    const cost = entry ? costUsd(call.tokens, entry, web_search_per_1000) : 0;
    const { db } = this.#deps;
    if (rowId !== null) db.update(usage).set({ ...call.tokens, costUsd: cost }).where(eq(usage.id, rowId)).run();
    const id =
      rowId ??
      db
        .insert(usage)
        .values({
          taskId: call.taskId,
          sessionId: call.sessionId,
          kind: call.kind,
          source: call.source,
          provider: call.provider,
          // The models.yaml id where there is one, so dated ids group with their model.
          model: entry && matchedReported ? entry.id : (call.reportedModel ?? call.sessionModel),
          ...call.tokens,
          costUsd: cost,
          createdAt: this.#now().getTime(),
        })
        .returning({ id: usage.id })
        .get().id;
    this.#deps.events.broadcast({ type: 'usage.updated', taskId: call.taskId });
    return id;
  }

  /** Both sources. */
  sessionTotal(sessionId: string): number {
    return this.#sum(eq(usage.sessionId, sessionId));
  }

  /** Both sources, including calls of no session (the Planner). */
  taskTotal(taskId: string): number {
    return this.#sum(eq(usage.taskId, taskId));
  }

  /**
   * Today's spend: only calls the gateway metered. The API-equivalent cost of subscription
   * sessions is not money spent, so it never counts towards the daily cap.
   */
  dayTotal(): number {
    return this.#sum(and(eq(usage.source, 'gateway'), gte(usage.createdAt, startOfLocalDay(this.#now()).getTime())));
  }

  summary(): UsageSummary {
    const limits = this.#deps.db.select().from(planLimits).orderBy(asc(planLimits.window)).all();
    return {
      authMode: this.#deps.settings.get('claude.auth_mode'),
      today: {
        date: localDateString(this.#now()),
        costUsd: this.dayTotal(),
        capUsd: this.#deps.settings.get('budget.daily_usd'),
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

  #sum(where: SQL | undefined): number {
    const row = this.#deps.db
      .select({ cost: sql<number>`coalesce(sum(${usage.costUsd}), 0)` })
      .from(usage)
      .where(where)
      .get();
    return row?.cost ?? 0;
  }
}
