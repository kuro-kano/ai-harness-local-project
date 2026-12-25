import { REPORT_TAG, splitWorkerMail } from '@harness/shared';
import type { HarnessResultEvent, WorkerBlock } from '@harness/shared';
import { isShownAsTodo } from './todos.ts';
import type { TranscriptItem } from './transcript.ts';

/**
 * Main's transcript in rounds, and the result of each (DESIGN.md "ผลของงาน"). App records which text of
 * main is a result; what is here only reads the transcript. Pure functions.
 */

type Item = TranscriptItem;
type Message = Extract<Item, { kind: 'message' }>;
/** What the user sent, or the approved plan. */
type UsersMessage = Extract<Message, { origin: 'user' | 'plan' }>;
export type TextItem = Extract<Item, { kind: 'text' }>;
export type ReportBlock = Extract<WorkerBlock, { tag: typeof REPORT_TAG }>;
/** The newest report of a worker in a round, and when it came. */
export type RoundReport = { key: string; block: ReportBlock; at: number };

/** The seq of the event that an item comes from: its key starts with it. */
export const seqOf = (item: Item): number => Number.parseInt(item.key, 10);

const isUsers = (item: Item): item is UsersMessage => item.kind === 'message' && (item.origin === 'user' || item.origin === 'plan');
/** A message from before rounds has no `beginsRound`: each one of the user's began a round then. */
const beginsRound = (item: Item) => isUsers(item) && item.beginsRound !== false;

export type Round = {
  /** The key of the message that began it. */
  key: string;
  /** Its items: from that message up to the next round. */
  from: number;
  to: number;
  /** Main's text that is its result, or null. */
  result: number | null;
};

/** The rounds of main's transcript, and how many items come before the first one. */
export function roundsOf(items: readonly Item[], results: readonly HarnessResultEvent[]): { before: number; rounds: Round[] } {
  const starts = items.flatMap((item, i) => (beginsRound(item) ? [i] : []));
  const recorded = new Set(results.map((r) => r.seq));
  const rounds = starts.map((from, n): Round => {
    const to = starts[n + 1] ?? items.length;
    // A round from before this change, which another round follows: it is over for sure.
    const old = (items[from] as UsersMessage).beginsRound === undefined && n < starts.length - 1;
    return { key: items[from]!.key, from, to, result: resultOf(items, from, to, recorded, old) };
  });
  return { before: starts[0] ?? items.length, rounds };
}

/**
 * A text of main's after the last message that reached it in the round. One that app recorded, or for a
 * round from before this change its last text. A message after it ends it: the late report of a worker
 * makes it an ordinary message again.
 */
function resultOf(items: readonly Item[], from: number, to: number, recorded: ReadonlySet<number>, old: boolean): number | null {
  let last = from;
  for (let i = from + 1; i < to; i++) if (items[i]!.kind === 'message') last = i;
  let newest: number | null = null;
  for (let i = to - 1; i > last; i--) {
    if (items[i]!.kind !== 'text') continue;
    newest ??= i;
    if (recorded.has(seqOf(items[i]!))) return i;
  }
  return old ? newest : null;
}

/** What happened between two messages of the user, in one fold row. */
export type Stretch = { key: string; items: Item[]; workers: string[]; steps: number };
export type FoldedRound = {
  /** The message that began the round, then each stretch and each of the user's messages in between, as they came. */
  start: UsersMessage;
  parts: (({ kind: 'stretch' } & Stretch) | { kind: 'message'; item: UsersMessage })[];
  result: TextItem;
  /** Every worker that reported in the round, in the order of its first report. */
  reports: RoundReport[];
};

/**
 * A round with a result, folded: the user's messages stay where they are and cut the rest into stretches.
 * What comes after the result, such as a change of the to-do list, goes into the last stretch.
 */
export function foldRound(items: readonly Item[], { from, to, result }: Round): FoldedRound {
  const parts: FoldedRound['parts'] = [];
  let stretch: Item[] = [];
  const flush = () => {
    if (stretch.length > 0) parts.push({ kind: 'stretch', ...describe(stretch) });
    stretch = [];
  };
  for (let i = from + 1; i < to; i++) {
    const item = items[i]!;
    if (i === result || (item.kind === 'tool' && isShownAsTodo(item))) continue;
    if (isUsers(item)) {
      flush();
      parts.push({ kind: 'message', item });
    } else stretch.push(item);
  }
  flush();
  return { start: items[from] as UsersMessage, parts, result: items[result!] as TextItem, reports: [...reportsIn(items.slice(from, to)).values()] };
}

function describe(items: Item[]): Stretch {
  return { key: items[0]!.key, items, workers: [...reportsIn(items).keys()], steps: items.length };
}

/** The reports of workers among these items: the newest of each, in the order of the first. */
function reportsIn(items: readonly Item[]): Map<string, RoundReport> {
  const reports = new Map<string, RoundReport>();
  for (const item of items) {
    if (item.kind !== 'message' || item.origin !== 'worker') continue;
    for (const part of splitWorkerMail(item.text)) {
      if (part.kind === 'block' && part.block.tag === REPORT_TAG) reports.set(part.block.key, { key: part.block.key, block: part.block, at: item.at });
    }
  }
  return reports;
}

// --- the text of a result ------------------------------------------------------

export type ResultParts = {
  /** A heading at the start of the text, without its marks. */
  headline: string | null;
  /** Main's line about each worker that has a row, by key, taken out of the text. */
  lines: ReadonlyMap<string, string>;
  /** Everything else, as Markdown. */
  rest: string;
};

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/u;
/** A list item at the left edge: a nested one belongs to the item above it. */
const ITEM = /^(?:[-*+]|\d{1,9}[.)])[ \t]+(.*\S)[ \t]*$/u;
/** A line that cannot go on the item above it, so that item has one line. */
const AFTER_ITEM = /^(?:[ \t]*$| ?(?:[-*+]|\d{1,9}[.)])[ \t]| {0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|>|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$))/u;
/** Anything that Markdown, GFM or the transcript makes a link of. A row is a button, which cannot hold one. */
const LINK = /\]\(|\]\[|\[\^|<[a-z][a-z\d+.-]{1,31}:[^\s<>]*>|<[^\s<>@]+@[^\s<>]+>|\bhttps?:\/\/|\bwww\.|[\w.+-]+@[\w-]+\.[a-z]{2,}|\/tool-results\//iu;
const DEFINITION = /^ {0,3}\[[^\]]+\]:/u;
const MARKS = /\*\*|__|`/gu;

/**
 * Splits main's final message for the page: the headline, the line about each worker, and the rest. A
 * line about a worker is a list item of one line that starts with its key and a colon, maybe in bold and
 * with the agent's name after the key. A line with a link stays in the text, and so does one about a
 * worker without a row. Nothing is lost: what is not taken stays in `rest`.
 */
export function splitResult(text: string, workers: readonly { key: string; agent: string | null }[]): ResultParts {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  const taken = new Set<number>();
  let headline: string | null = null;
  const first = lines.findIndex((line) => line.trim() !== '');
  const heading = first >= 0 ? HEADING.exec(lines[first]!) : null;
  if (heading?.[1]?.trim()) {
    headline = heading[1].trim();
    taken.add(first);
  }
  const references = lines.some((line) => DEFINITION.test(line));
  const found = new Map<string, string>();
  let fence: string | null = null;
  lines.forEach((line, i) => {
    const marks = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marks && marks[0] === fence[0] && marks.length >= fence.length && line.trim() === marks) fence = null;
      return;
    }
    if (marks) {
      fence = marks;
      return;
    }
    const item = taken.has(i) ? null : ITEM.exec(line);
    if (!item || (i + 1 < lines.length && !AFTER_ITEM.test(lines[i + 1]!))) return;
    for (const { key, agent } of workers) {
      const about = found.has(key) ? null : lineAbout(item[1]!, key, agent);
      if (about === null) continue;
      if (!LINK.test(about) && !(references && about.includes('['))) {
        found.set(key, about);
        taken.add(i);
      }
      return;
    }
  });
  return { headline, lines: found, rest: without(lines, taken) };
}

/** The text without the lines taken, and without the empty lines that they leave doubled. All others stay, also in code. */
function without(lines: readonly string[], taken: ReadonlySet<number>): string {
  const kept: string[] = [];
  let removed = false;
  lines.forEach((line, i) => {
    if (taken.has(i)) removed = true;
    else if (!(removed && line.trim() === '' && (kept.length === 0 || kept.at(-1)!.trim() === ''))) {
      kept.push(line);
      removed &&= line.trim() === '';
    }
  });
  // Only empty lines: an indented first line can be code.
  return kept.join('\n').replace(/^(?:[ \t]*\n)+/u, '').trimEnd();
}

/** What a list item says about a worker, after its key and the colon; null when it is about another. */
function lineAbout(content: string, key: string, agent: string | null): string | null {
  const colon = content.search(/[:：]/u);
  if (colon < 0) return null;
  const head = content.slice(0, colon);
  const name = head.replace(MARKS, '').trim().replace(/\s+/gu, ' ');
  if (!(name === key || (agent !== null && (name === `${key} ${agent}` || name === `${key} (${agent})`)))) return null;
  let line = content.slice(colon + 1).trim();
  // `**w1:** …` closes its bold after the colon; `**w1: …**` keeps it over the whole line.
  const open = head.match(/\*\*|__/gu) ?? [];
  if (open.length % 2 === 1) {
    const close = /^(?:\*\*|__)\s*/u.exec(line);
    line = close ? line.slice(close[0].length) : `${open.at(-1)!}${line}`;
  }
  return line.trim() || null;
}
