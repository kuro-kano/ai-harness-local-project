import { SAVED_OUTPUT_PATH } from '@harness/shared';
import { createContext } from 'react';
import type { TranscriptItem } from './transcript.ts';

/**
 * Tool output that was too long for the model: Claude Code saves it to a file in the session's own
 * folder and gives the agent the path. The transcript shows a chip instead, which opens the file
 * through app (DESIGN.md "ผลลัพธ์ที่ยาวเกิน"). Only for files of the session that is shown: app
 * serves no others, so a path into another session stays text.
 */

/** The session whose transcript is on screen, and the sizes its tool results name, by path. */
export type SavedOutputs = { sessionId: string; sizes: Record<string, string> };
export const SavedOutputsContext = createContext<SavedOutputs | null>(null);

type Part = string | { path: string };

/** The text in order, with each path of a saved output on its own. */
export function splitSaved(text: string, sessionId: string): Part[] {
  // Most texts have none, and this runs for each of them.
  if (!text.includes('/tool-results/')) return [text];
  const parts: Part[] = [];
  let end = 0;
  // From the session's folder on, and then back to where the path starts: the other way round, a
  // long text without spaces would be read again from each of its characters. A name ends before
  // the full stop of a sentence, and `a.txt.bak` is another file.
  for (const match of text.matchAll(new RegExp(`/${escape(sessionId)}${SAVED_OUTPUT_PATH}(?!\\.?[\\w-])`, 'g'))) {
    let start = match.index;
    while (start > end && /[\w.@+/-]/.test(text[start - 1]!)) start--;
    // The folder is a full path: what stands in front of its first slash is not part of it.
    start = text.indexOf('/', start);
    if (start > end) parts.push(text.slice(end, start));
    end = match.index + match[0].length;
    parts.push({ path: text.slice(start, end) });
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The paths of saved outputs in a text, each once. */
export const savedPaths = (text: string, sessionId: string): string[] => [...new Set(splitSaved(text, sessionId).flatMap((part) => (typeof part === 'string' ? [] : [part.path])))];

export const SAVED_LABEL = 'ผลลัพธ์เต็ม';

/** The text with the label in the place of each path, for where a link cannot be. */
export const withSavedLabels = (text: string, sessionId: string): string =>
  splitSaved(text, sessionId)
    .map((part) => (typeof part === 'string' ? part : SAVED_LABEL))
    .join('');

export const savedUrl = (path: string, sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/tool-result?path=${encodeURIComponent(path)}`;

/** What Claude Code writes in front of the path. With the size of the file, or of as much as it saved. */
const SAVED_TO = /(?:Output too large \(([\d.]+) ?(bytes|[KMG]B)\)\. Full output|only the first ([\d.]+) ?(bytes|[KMG]B) were|Output has been) saved to:? $/;
/** It says so at the start of the result, or at the end of one it cut itself. */
const EDGE = 1000;

/** The file that the output of a call was saved to, from the words of its result. */
export function savedOutputOf(result: string, sessionId: string): { path: string; size: string | null } | null {
  const parts = splitSaved(result.length > 2 * EDGE ? `${result.slice(0, EDGE)}\n${result.slice(-EDGE)}` : result, sessionId);
  for (const [i, part] of parts.entries()) {
    const before = parts[i - 1];
    if (typeof part === 'string' || typeof before !== 'string') continue;
    const said = SAVED_TO.exec(before);
    if (!said) continue;
    const number = said[1] ?? said[3];
    const unit = said[2] ?? said[4];
    return { path: part.path, size: number ? `${unit === 'MB' || unit === 'GB' ? number : Math.round(Number(number))} ${unit}` : null };
  }
  return null;
}

export function savedSizes(items: readonly TranscriptItem[], sessionId: string): Record<string, string> {
  const sizes: Record<string, string> = {};
  for (const item of items) {
    const saved = item.kind === 'tool' && item.result ? savedOutputOf(item.result.text, sessionId) : null;
    if (saved?.size) sizes[saved.path] = saved.size;
  }
  return sizes;
}

type HtmlNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HtmlNode[] };

/**
 * A rehype plugin: the paths of saved outputs in an agent's Markdown become links, which
 * components/markdown.tsx draws as chips. A path alone in `code` loses the code around it. Code
 * blocks are left to CodeBlock, and the text of a link to its link.
 */
export function linkSavedOutputs(sessionId: string) {
  const link = (path: string): HtmlNode => ({ type: 'element', tagName: 'a', properties: { href: path }, children: [{ type: 'text', value: SAVED_LABEL }] });
  const visit = (node: HtmlNode): void => {
    if (!node.children || node.tagName === 'pre' || node.tagName === 'a') return;
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text') return splitSaved(child.value ?? '', sessionId).map((part) => (typeof part === 'string' ? { type: 'text', value: part } : link(part.path)));
      visit(child);
      return child.tagName === 'code' && child.children?.length === 1 && child.children[0]!.type === 'element' ? child.children : [child];
    });
  };
  return visit;
}
