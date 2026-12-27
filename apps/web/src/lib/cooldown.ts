import { useLayoutEffect, useState } from 'react';

/**
 * How long a control ignores clicks and keys after a first click did something. Some mice register
 * one click as two, and the second one lands on whatever is under the pointer by then.
 */
export const CLICK_COOLDOWN_MS = 500;

/** Says whether a click now can still be the second half of an earlier one. Nothing on the screen shows it. */
export type Cooldown = { start: () => void; active: () => boolean };

function createCooldown(): Cooldown {
  let startedAt = -Infinity;
  return {
    // Not the Date: a clock that is set back would hold the control.
    start: () => {
      startedAt = performance.now();
    },
    active: () => performance.now() - startedAt < CLICK_COOLDOWN_MS,
  };
}

/** A cooldown of the component's own, the same one for as long as it is mounted. */
export function useCooldown(): Cooldown {
  return useState(createCooldown)[0];
}

/** A cooldown that starts when the component appears: it may have taken the place of what was clicked. */
export function useFreshCooldown(): Cooldown {
  const cooldown = useCooldown();
  useLayoutEffect(() => cooldown.start(), [cooldown]);
  return cooldown;
}

/**
 * One cooldown per key, for controls that share one, such as the approval cards of a session. `every` is for a
 * control that shares one with all of them: it starts them all, and is active while any of them is, also one
 * whose controls have gone.
 */
export function useCooldowns(): { of: (key: string) => Cooldown; every: (keys: string[]) => Cooldown } {
  return useState(() => {
    const all = new Map<string, Cooldown>();
    const of = (key: string) => {
      const known = all.get(key) ?? createCooldown();
      all.set(key, known);
      return known;
    };
    const every = (keys: string[]): Cooldown => ({
      start: () => keys.forEach((key) => of(key).start()),
      active: () => [...all.values()].some((c) => c.active()),
    });
    return { of, every };
  })[0];
}
