import type { Logger } from 'pino';
import { RPC_ERROR, RpcError } from '@harness/shared';
import type { UsageSummary } from '@harness/shared';
import { HttpError } from '../http-error.ts';
import { asSdkMessage, turnOutcome } from '../sessions/messages.ts';
import type { TurnOutcome } from '../sessions/messages.ts';
import { UsageTracker } from '../sessions/usage-tracker.ts';
import type { ModelCatalog } from './model-catalog.ts';
import type { HealthService } from './health.ts';
import { readRateLimit } from './plan-limits.ts';
import type { PlanLimitsService } from './plan-limits.ts';
import type { RunnerHub } from './runner-hub.ts';
import type { SettingsService } from './settings.ts';
import type { UsageService } from './usage.ts';

/** The cheapest family. */
const MODEL = 'haiku';
/** Longer than the runner waits for Claude, so its own error arrives. */
const TIMEOUT_MS = 60_000;

export type LimitRefreshDeps = {
  settings: Pick<SettingsService, 'get'>;
  models: Pick<ModelCatalog, 'resolve'>;
  runner: Pick<RunnerHub, 'request'>;
  planLimits: Pick<PlanLimitsService, 'record'>;
  usage: Pick<UsageService, 'record' | 'summary'>;
  health: Pick<HealthService, 'reportSession'>;
  log: Logger;
};

/**
 * Asks for the plan limits now, because usage outside the harness reaches app only with the next
 * answer from Claude. Costs one small request, so only the user starts it, never a timer.
 */
export class LimitRefreshService {
  readonly #deps: LimitRefreshDeps;
  #inflight: Promise<UsageSummary> | null = null;

  constructor(deps: LimitRefreshDeps) {
    this.#deps = deps;
  }

  /** A second call while one runs gets the same answer. */
  refresh(): Promise<UsageSummary> {
    if (this.#deps.settings.get('claude.auth_mode') !== 'subscription') {
      return Promise.reject(new HttpError(409, 'not_subscription', 'Only the subscription mode has plan limits.'));
    }
    return (this.#inflight ??= this.#run().finally(() => {
      this.#inflight = null;
    }));
  }

  async #run(): Promise<UsageSummary> {
    const { health, log, planLimits, usage } = this.#deps;
    const model = this.#deps.models.resolve(MODEL);
    const tracker = new UsageTracker();
    let updated = false;
    let authFailed = false;
    let outcome: TurnOutcome | null = null;
    for (const message of (await this.#ask(model)).map(asSdkMessage)) {
      if (!message) continue;
      const tracked = tracker.read(message);
      if (tracked) {
        const call = { taskId: null, sessionId: null, kind: 'limits_check', source: 'sdk', provider: 'anthropic', reportedModel: tracked.model, sessionModel: model, tokens: tracked.tokens } as const;
        tracked.rowId = usage.record(call, tracked.rowId);
      }
      if (message.type === 'rate_limit_event') {
        planLimits.record(message.rate_limit_info);
        updated ||= (readRateLimit(message.rate_limit_info)?.windows.size ?? 0) > 0;
      } else if (message.type === 'assistant' && message.error === 'authentication_failed') authFailed = true;
      else if (message.type === 'result') outcome = turnOutcome(message, authFailed);
    }

    const failure = outcome?.kind === 'error' ? outcome : null;
    const refused = failure?.code === 'auth_failed';
    if (outcome?.kind === 'success') health.reportSession('subscription', null);
    else if (refused) health.reportSession('subscription', failure.message);
    // A call that was refused because the plan is used up still says so.
    if (updated) return usage.summary();
    const reason = failure?.message ?? 'The answer had no plan limits.';
    log.warn({ reason }, 'could not refresh the plan limits');
    throw new HttpError(502, refused ? 'limits_auth_failed' : 'limits_unavailable', reason);
  }

  async #ask(model: string): Promise<unknown[]> {
    try {
      return (await this.#deps.runner.request('limits.check', { model, effort: 'low' }, { timeoutMs: TIMEOUT_MS })).messages;
    } catch (error) {
      if (error instanceof RpcError && error.code === RPC_ERROR.NOT_CONNECTED) throw new HttpError(503, 'runner_offline', error.message);
      const reason = error instanceof Error ? error.message : String(error);
      this.#deps.log.warn({ reason }, 'could not refresh the plan limits');
      throw new HttpError(502, 'limits_unavailable', reason);
    }
  }
}
