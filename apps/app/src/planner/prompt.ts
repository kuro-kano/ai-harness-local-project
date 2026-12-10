import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The Planner's system prompt, a copy of DESIGN.md "Planner system prompt". It ships with the app's assets. */
export const PLANNER_PROMPT_FILE = fileURLToPath(new URL('../../assets/prompts/planner.md', import.meta.url));

/** Read once at start-up: a missing or empty file stops the app instead of the first draft. */
export function loadPlannerPrompt(file = PLANNER_PROMPT_FILE): string {
  const text = readFileSync(file, 'utf8').trim();
  if (text === '') throw new Error(`${file} is empty`);
  return text;
}
