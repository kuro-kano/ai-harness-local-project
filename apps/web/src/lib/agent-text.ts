import { providerOf } from '@harness/shared';
import type { Effort } from '@harness/shared';

/**
 * The `model:` and `effort:` lines of an AGENT.md as text, for the picker of the Agents page (DESIGN.md "เลือก model
 * ได้อิสระ", decision 28). Only these two lines are ever written, so comments, order, line ends and what else is
 * typed stay. A line that is not a plain `field: value` is left alone, with the reason for the page.
 */

/** Null for a field without a value, and for an `effort:` line that is not there. */
export type AgentModel = { model: string | null; effort: string | null };

type Field = { line: number; value: string | null };
type Found = { lines: string[]; model: Field; effort: Field | null };

/** Name and colon, the space before the value, its quote, the value, then spaces and a comment, and a CR. */
const PLAIN = /^((?:model|effort)[ \t]*:)(?:([ \t]+)(["']?)([A-Za-z0-9][\w./:@+-]*)\3)?([ \t]+#.*|[ \t]*)(\r?)$/;

/** The two lines in the front matter, or why they cannot be read. App reads the block with the same limits (agents/parse.ts). */
function find(text: string): Found | string {
  const lines = text.split('\n');
  const end = lines.findIndex((line, i) => i > 0 && line.startsWith('---'));
  if (end === -1 || !/^\uFEFF?---\s*(ya?ml)?\s*$/i.test(lines[0]!)) return 'ไม่มี front matter ระหว่างบรรทัด --- สองบรรทัด';

  const field = (name: string): Field | null | string => {
    const at = lines.flatMap((line, i) => (i > 0 && i < end && new RegExp(`^${name}[ \\t]*:(?=\\s|$)`).test(line) ? [i] : []));
    if (at.length === 0) return null;
    if (at.length > 1) return `มีบรรทัด ${name}: มากกว่าหนึ่งบรรทัด`;
    const plain = PLAIN.exec(lines[at[0]!]!);
    // An indented line below it belongs to the value.
    const goesOn = at[0]! + 1 < end && /^[ \t]+[^\s#]/.test(lines[at[0]! + 1]!);
    return plain && !goesOn ? { line: at[0]!, value: plain[4] ?? null } : `ค่าของ ${name}: ไม่ใช่ชื่อเดียวในบรรทัดเดียว`;
  };
  const model = field('model');
  if (model === null) return 'ไม่มีบรรทัด model:';
  const effort = field('effort');
  if (typeof model === 'string') return model;
  return typeof effort === 'string' ? effort : { lines, model, effort };
}

export function readAgentModel(text: string): AgentModel | { problem: string } {
  const found = find(text);
  return typeof found === 'string' ? { problem: found } : { model: found.model.value, effort: found.effort?.value ?? null };
}

/**
 * The text with another model or effort. AGENT.md wants an effort for a Claude model and none for an Ollama model
 * (`AgentFrontmatter`), so a new model may add or remove the `effort:` line. It never changes an effort that is there.
 */
export function writeAgentModel(text: string, pick: { model: string } | { effort: Effort }): string {
  const found = find(text);
  if (typeof found === 'string') return text;
  const { lines, model, effort } = found;
  const setEffort = (value: Effort) => {
    if (effort) lines[effort.line] = withValue(lines[effort.line]!, value);
    else lines.splice(model.line + 1, 0, `effort: ${value}${lines[model.line]!.endsWith('\r') ? '\r' : ''}`);
  };
  if ('effort' in pick) setEffort(pick.effort);
  else {
    lines[model.line] = withValue(lines[model.line]!, pick.model);
    if (providerOf(pick.model) === 'ollama') {
      if (effort) lines.splice(effort.line, 1);
    } else if (!effort?.value) setEffort('medium');
  }
  return lines.join('\n');
}

/** A comment behind the value stays in its column while there is room. */
function withValue(line: string, value: string): string {
  const [, name, space = ' ', quote = '', , rest = '', cr = ''] = PLAIN.exec(line)!;
  const start = `${name}${space}${quote}${value}${quote}`;
  const comment = rest.trimStart();
  if (!comment) return `${start}${rest}${cr}`;
  const column = line.length - cr.length - comment.length;
  return `${start}${' '.repeat(Math.max(1, column - start.length))}${comment}${cr}`;
}

/** A text as the editor holds it: Monaco keeps a BOM aside and has one kind of line end for the whole text. */
export const editorText = (text: string, eol = '\n'): string => text.replace(/^\uFEFF/, '').replace(/\r\n|\r|\n/g, eol);

/** Whether two texts differ in nothing but that, which is no edit. */
export const sameText = (a: string, b: string): boolean => a === b || editorText(a) === editorText(b);

/** What to replace in `before` to get `after`: everything between what both begin and end with. */
export function changedSpan(before: string, after: string): { from: number; to: number; text: string } {
  const max = Math.min(before.length, after.length);
  let from = 0;
  while (from < max && before[from] === after[from]) from++;
  let same = 0;
  while (same < max - from && before[before.length - 1 - same] === after[after.length - 1 - same]) same++;
  return { from, to: before.length - same, text: after.slice(from, after.length - same) };
}
