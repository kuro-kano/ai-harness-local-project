import { describe, expect, it } from 'vitest';
import { MODEL_FAMILIES, familyOf, isFable, limitStops } from '../src/index.ts';

describe('the family of a model', () => {
  it('is in its name, whatever version it is', () => {
    for (const family of MODEL_FAMILIES) {
      for (const model of [family, `claude-${family}-5-5`, `claude-${family}-5-20261101`, `claude-${family}-5[1m]`]) expect(familyOf(model), model).toBe(family);
    }
    expect(familyOf('claude-3-5-haiku-20241022')).toBe('haiku');
    for (const model of ['claude-next-6', 'claude-opusculum-1', 'ollama:qwen3:8b', 'mock']) expect(familyOf(model), model).toBeNull();
    expect([isFable('claude-fable-5-1'), isFable('fable'), isFable('claude-opus-5-5')]).toEqual([true, true, false]);
  });
});

describe('a limit of the plan', () => {
  it('stops the models of its own family, or all of them', () => {
    const stops = (window: Parameters<typeof limitStops>[0]['window']) => ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'].map((model) => limitStops({ window }, model));
    expect(stops('seven_day_opus')).toEqual([true, false, false, false]);
    expect(stops('seven_day_sonnet')).toEqual([false, true, false, false]);
    expect(stops('fable_share')).toEqual([false, false, false, true]);
    // Of the whole plan, and one that app does not know: never say that another model helps when that is not certain.
    for (const window of ['five_hour', 'seven_day', null] as const) expect(stops(window), String(window)).toEqual([true, true, true, true]);
  });
});
