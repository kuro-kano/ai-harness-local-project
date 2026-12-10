import { PLAN_TITLE_MAX } from './plan.ts';
import type { Plan } from './plan.ts';

/**
 * A task's title until a plan names it: the request's first line, cut at this many characters.
 * The same on the Planner path and the skip path (decided by the user 2026-12-10).
 */
export const REQUEST_TITLE_MAX = 80;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * `text` cut to at most `max` characters. Characters are code points, as validatePlan counts
 * them, but a cut never separates a letter from its marks: a Thai vowel or tone mark goes with
 * its consonant or not at all, so the cut text may be a little shorter than `max`.
 */
export function clipText(text: string, max: number): string {
  if ([...text].length <= max) return text;
  let clipped = '';
  let length = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = [...segment].length;
    if (length + size > max) break;
    clipped += segment;
    length += size;
  }
  return clipped.trimEnd();
}

/** The interim title of a new task: the first line of the request, cut at REQUEST_TITLE_MAX. */
export function titleFromRequest(request: string): string {
  const firstLine = request.trim().split(/\r?\n/u, 1)[0] ?? '';
  return clipText(firstLine.trim(), REQUEST_TITLE_MAX);
}

/** A title from the Planner longer than PLAN_TITLE_MAX is cut, not an error (DESIGN.md "Plan"). */
export function clipPlanTitle(plan: Plan): Plan {
  const title = clipText(plan.title, PLAN_TITLE_MAX);
  return title === plan.title ? plan : { ...plan, title };
}
