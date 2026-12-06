import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../src/backoff.ts';

const mid = () => 0.5; // jitter term (random * 2 - 1) = 0

describe('backoffDelay', () => {
  it('doubles from the base and caps at the max', () => {
    expect([0, 1, 2, 3, 4].map((a) => backoffDelay(a, { random: mid }))).toEqual([500, 1000, 2000, 4000, 8000]);
    expect(backoffDelay(10, { random: mid })).toBe(30_000);
    expect(backoffDelay(10_000, { random: mid })).toBe(30_000);
  });

  it('spreads by ±jitter and never leaves [0, max]', () => {
    expect(backoffDelay(2, { random: () => 0 })).toBe(1600);
    expect(backoffDelay(2, { random: () => 1 })).toBe(2400);
    expect(backoffDelay(20, { random: () => 1 })).toBe(30_000);
    for (let i = 0; i < 200; i++) {
      const d = backoffDelay(i % 12);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(30_000);
    }
  });
});
