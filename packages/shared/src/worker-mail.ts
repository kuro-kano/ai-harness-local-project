import type { Report } from './plan.ts';

/**
 * What main and its workers read from each other (DESIGN.md "Worker, คิว และ write lock"): reports and
 * questions, each in a block that its content cannot close, because app escapes these tags inside it
 * (`dataBlock()` in apps/app). app writes the blocks and the web reads them back from the stored text,
 * so both use what is here.
 */

export const REPORT_TAG = 'worker_report';
export const QUESTION_TAG = 'worker_question';
/** The lists below the summary of a report, as main reads it. */
export const REPORT_ARTIFACTS = 'Artifacts';
export const REPORT_OPEN_ISSUES = 'Open issues';
/** The first open issue of a report that app wrote because the worker did not hand one in. */
export const HARNESS_WROTE_REPORT = 'The worker did not hand in a report, so the harness wrote this one.';

export type ReportStatus = Report['status'];
export type WorkerBlock = { tag: typeof REPORT_TAG; key: string; status: ReportStatus; content: string } | { tag: typeof QUESTION_TAG; key: string; content: string };
/** A message in the order of its text: blocks, and whatever stands between them. */
export type WorkerMailPart = { kind: 'text'; text: string } | { kind: 'block'; block: WorkerBlock };

const STATUSES: readonly string[] = ['done', 'partial', 'blocked'] satisfies ReportStatus[];
// Lazy: a block ends at the first closing tag of its kind, and its content has none (see above).
const BLOCK = new RegExp(`<(${REPORT_TAG}|${QUESTION_TAG})((?: [a-z_]+="[^"]*")*)>\\n([\\s\\S]*?)\\n</\\1>`, 'gu');
const ATTRIBUTE = /([a-z_]+)="([^"]*)"/gu;

/** The blocks of a message, and the text around them, in order. A text without blocks is one part. */
export function splitWorkerMail(text: string): WorkerMailPart[] {
  const parts: WorkerMailPart[] = [];
  let at = 0;
  const between = (to: number) => {
    const piece = text.slice(at, to).trim();
    if (piece) parts.push({ kind: 'text', text: piece });
  };
  for (const match of text.matchAll(BLOCK)) {
    const [whole, tag, attributes = '', content = ''] = match;
    const values = Object.fromEntries([...attributes.matchAll(ATTRIBUTE)].map(([, name, value]) => [name, value]));
    const key = values.key ?? '';
    const block: WorkerBlock | null =
      tag === QUESTION_TAG ? { tag, key, content } : STATUSES.includes(values.status ?? '') ? { tag: REPORT_TAG, key, status: values.status as ReportStatus, content } : null;
    // Not one that app wrote: it stays text.
    if (!block || !key) continue;
    between(match.index);
    parts.push({ kind: 'block', block });
    at = match.index + whole.length;
  }
  between(text.length);
  return parts;
}

export type ReportParts = { summary: string; artifacts: string[]; openIssues: string[]; byHarness: boolean };

/**
 * The content of a report block, back in its parts. The lists stand at the end, each after an empty
 * line, so they are taken from there: a heading inside the summary stays in the summary.
 */
export function reportParts(content: string): ReportParts {
  let rest = content;
  const take = (heading: string): string[] => {
    const marker = `${heading}:\n`;
    const at = rest.lastIndexOf(marker);
    if (at < 0 || (at > 0 && !rest.slice(0, at).endsWith('\n\n'))) return [];
    const lines = rest.slice(at + marker.length).split('\n');
    if (!lines[0]?.startsWith('- ') || !lines.every((line) => line.startsWith('- ') || line.startsWith('  '))) return [];
    rest = rest.slice(0, at).replace(/\n\n$/u, '');
    const items: string[] = [];
    for (const line of lines) {
      if (line.startsWith('- ')) items.push(line.slice(2));
      else items[items.length - 1] += `\n${line.slice(2)}`;
    }
    return items;
  };
  const openIssues = take(REPORT_OPEN_ISSUES);
  const artifacts = take(REPORT_ARTIFACTS);
  return { summary: rest.trim(), artifacts, openIssues, byHarness: openIssues[0]?.startsWith(HARNESS_WROTE_REPORT) ?? false };
}

/** The lists of a report as main reads them: an item on several lines goes on indented. */
export function reportList(heading: string, items: readonly string[]): string[] {
  return items.length > 0 ? [`${heading}:\n${items.map((item) => `- ${item.trim().replace(/\r?\n/gu, '\n  ')}`).join('\n')}`] : [];
}
