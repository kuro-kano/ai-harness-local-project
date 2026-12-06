export type BackoffOptions = {
  baseMs?: number;
  maxMs?: number;
  /** ± fraction of the delay, so restarts do not reconnect in lockstep. */
  jitter?: number;
  random?: () => number;
};

/** Exponential backoff: base · 2^attempt, capped at max, with jitter. attempt starts at 0. */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const { baseMs = 500, maxMs = 30_000, jitter = 0.2, random = Math.random } = options;
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  const spread = exp * jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(Math.min(maxMs, exp + spread)));
}
