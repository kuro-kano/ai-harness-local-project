import { FilePen, Globe, Plug, Search, Terminal, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { HarnessToolName, OTHER_SESSIONS_REFUSAL, OUTSIDE_REFUSAL, UNCHECKED_REFUSAL, harnessRefusal, harnessToolId } from '@harness/shared';
import { isTodoTool } from './todos.ts';
import type { ToolItem, TranscriptItem } from './transcript.ts';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

const HARNESS_LABELS: Record<HarnessToolName, string> = {
  spawn_worker: 'สร้าง worker',
  message_worker: 'ส่งข้อความถึง',
  list_workers: 'ดูรายชื่อ worker',
  report_progress: 'ความคืบหน้า',
  submit_report: 'ส่ง report',
  ask_parent: 'ถาม main',
};
const HARNESS_TOOL = new Map<string, HarnessToolName>(HarnessToolName.options.map((tool) => [harnessToolId(tool), tool]));

/** What a tool is called in the UI: the harness's own ones by what they do, any other by its name. */
export function toolLabel(name: string): string {
  const own = HARNESS_TOOL.get(name);
  return own ? HARNESS_LABELS[own] : name;
}

/** What a call is about, in one line: the command, the file, the pattern. */
export function toolArg(name: string, input: Record<string, unknown>, cwd = ''): string {
  switch (HARNESS_TOOL.get(name) ?? name) {
    case 'spawn_worker':
      // Only a worker outside the plan has its agent in the call.
      return [str(input.key), input.agent ? `(${str(input.agent)})` : ''].filter(Boolean).join(' ');
    case 'message_worker':
      return str(input.key);
    case 'submit_report':
      return str(input.status);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return relative(str(input.file_path), cwd);
    case 'NotebookEdit':
      return relative(str(input.notebook_path), cwd);
    case 'Glob':
    case 'Grep':
      return [str(input.pattern), input.path ? relative(str(input.path), cwd) : ''].filter(Boolean).join(' ใน ');
    case 'Bash':
      return str(input.command);
    case 'Monitor':
      return str(input.command) || (isRecord(input.ws) ? str(input.ws.url) : '');
    default:
      return str(input.url) || str(input.query) || str(input.description) || str(Object.values(input).find((v) => typeof v === 'string'));
  }
}

/**
 * What the model says the call is for ("Run the tests"): Bash and Monitor have a `description` of
 * the call itself. In an MCP tool a field of that name is content, such as the text of an issue.
 */
export const toolDescription = (name: string, input: Record<string, unknown>): string =>
  name.startsWith('mcp__') || isTodoTool(name) ? '' : str(input.description).replace(/\s+/g, ' ').trim();

const firstLine = (text: string) => text.trim().split('\n', 1)[0]!;
const relative = (file: string, cwd: string) => (cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file);

const ASKS: Record<string, string> = {
  Bash: 'ขอรันคำสั่ง',
  Write: 'ขอเขียนไฟล์',
  Edit: 'ขอแก้ไฟล์',
  MultiEdit: 'ขอแก้ไฟล์',
  NotebookEdit: 'ขอแก้ notebook',
  Read: 'ขออ่านไฟล์',
  Glob: 'ขอค้นชื่อไฟล์',
  Grep: 'ขอค้นในไฟล์',
  WebFetch: 'ขอเปิดเว็บ',
  WebSearch: 'ขอค้นเว็บ',
};
/**
 * The title of an approval card. Of the harness's own tools only spawn_worker and message_worker still ask,
 * in plan mode, for a worker that would start or a message (DESIGN.md "Plan delta card", decision 5).
 */
export function askText(toolName: string, input: Record<string, unknown> = {}): string {
  const own = HARNESS_TOOL.get(toolName);
  if (own === 'spawn_worker') return `ขอเริ่ม worker ${str(input.key)}`.trim();
  if (own === 'message_worker') return `ขอส่งข้อความถึง ${str(input.key) || 'worker'}`;
  return ASKS[toolName] ?? `ขอใช้ ${own ? HARNESS_LABELS[own] : toolName}`;
}

const ICONS: Record<string, LucideIcon> = {
  Read: Search,
  Glob: Search,
  Grep: Search,
  Write: FilePen,
  Edit: FilePen,
  MultiEdit: FilePen,
  NotebookEdit: FilePen,
  Bash: Terminal,
  WebSearch: Globe,
  WebFetch: Globe,
};
export const toolIcon = (name: string): LucideIcon => (name.startsWith('mcp__') ? Plug : ((Object.hasOwn(ICONS, name) && ICONS[name]) || Wrench));

/** `hunk` is any line about the diff itself: @@ ... @@, or the missing newline at the end of a file. */
export type DiffLine = { type: 'add' | 'del' | 'context' | 'hunk'; text: string };
/** `isNew`: the whole text is new as far as anyone knows, so there is nothing to compare it with. */
export type Change = { lines: DiffLine[]; isNew: boolean };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const lines = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));
const typed = (type: DiffLine['type'], texts: string[]): DiffLine[] => texts.map((text) => ({ type, text }));

const PATCH_SIGNS: Record<string, DiffLine['type']> = { '+': 'add', '-': 'del', '\\': 'hunk' };

/** The SDK's `structuredPatch`. The position of a hunk only matters when there are several. */
function patchLines(patch: unknown): DiffLine[] {
  const hunks = Array.isArray(patch) ? patch.filter(isRecord) : [];
  return hunks.flatMap((hunk) => {
    const header = `@@ -${Number(hunk.oldStart)},${Number(hunk.oldLines)} +${Number(hunk.newStart)},${Number(hunk.newLines)} @@`;
    const body = (Array.isArray(hunk.lines) ? hunk.lines : []).map(str).map((line): DiffLine => {
      const type = PATCH_SIGNS[line.charAt(0)] ?? 'context';
      return { type, text: type === 'hunk' ? line : line.slice(1) };
    });
    return hunks.length > 1 ? [...typed('hunk', [header]), ...body] : body;
  });
}

/** Old and new text without a patch: what they share at the start and the end is context. */
function compare(before: string, after: string): DiffLine[] {
  const removed = lines(before);
  const added = lines(after);
  const most = Math.min(removed.length, added.length);
  let head = 0;
  while (head < most && removed[head] === added[head]) head++;
  let tail = 0;
  while (tail < most - head && removed.at(-1 - tail) === added.at(-1 - tail)) tail++;
  return [
    ...typed('context', removed.slice(0, head)),
    ...typed('del', removed.slice(head, removed.length - tail)),
    ...typed('add', added.slice(head, added.length - tail)),
    ...typed('context', added.slice(added.length - tail)),
  ];
}

/**
 * What an Edit, Write or NotebookEdit call changes; null for other tools. From the result as data
 * once there is one, and before that (a card, a running or failed call) from the input.
 */
export function changeOf(name: string, input: Record<string, unknown>, result?: unknown): Change | null {
  const output = isRecord(result) ? result : {};
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
    const patch = patchLines(output.structuredPatch);
    if (patch.length > 0) return { lines: patch, isNew: false };
  }
  switch (name) {
    case 'Write':
      // Overwritten with the same text.
      if (output.originalFile === input.content) return { lines: typed('context', lines(str(input.content))), isNew: false };
      // Created, or overwritten without the old content: not run yet, or too large for a patch.
      return { lines: typed('add', lines(str(input.content))), isNew: true };
    case 'Edit':
      return { lines: compare(str(input.old_string), str(input.new_string)), isNew: false };
    case 'MultiEdit':
      return { lines: (Array.isArray(input.edits) ? input.edits : []).filter(isRecord).flatMap((e) => compare(str(e.old_string), str(e.new_string))), isNew: false };
    case 'NotebookEdit': {
      const source = input.edit_mode === 'delete' ? '' : str(input.new_source);
      if (typeof output.old_source === 'string') return { lines: compare(output.old_source, source), isNew: false };
      if (input.edit_mode === 'delete') return null;
      return { lines: typed('add', lines(source)), isNew: input.edit_mode !== 'insert' };
    }
    default:
      return null;
  }
}

export type ChangedFile = { path: string; changes: (Change & { key: string })[] };

/** Files the session has changed, in the order it first touched them. */
export function changedFiles(items: readonly TranscriptItem[], cwd = ''): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const item of items) {
    if (item.kind !== 'tool' || !item.result || item.result.isError) continue;
    const change = changeOf(item.name, item.input, item.result.output);
    if (!change) continue;
    const path = toolArg(item.name, item.input, cwd);
    const file = files.get(path) ?? { path, changes: [] };
    file.changes.push({ ...change, key: item.key });
    files.set(path, file);
  }
  return [...files.values()];
}

/** Why the harness refuses a call. The agent reads it in English. */
const REFUSED: [start: string, text: string][] = [
  [OTHER_SESSIONS_REFUSAL, 'ไฟล์ของ session อื่น'],
  [OUTSIDE_REFUSAL, 'อยู่นอก workspace'],
  [UNCHECKED_REFUSAL, 'ตรวจ path ไม่ได้'],
];

/** The harness's own reason for refusing this call, as the agent got it; null when it did not refuse it. */
export const refusalOf = ({ result }: Pick<ToolItem, 'result'>): string | null => (result?.isError ? harnessRefusal(result.text) : null);

/** The short text at the end of a tool row. */
export function outcomeText(item: ToolItem): string {
  const { name, result, notRun } = item;
  if (notRun) return 'ไม่ได้รัน';
  if (!result) return '';
  // The words app answers a denied card with.
  if (result.isError && result.text.includes('The user denied this call')) return 'ไม่อนุญาต';
  const refusal = refusalOf(item);
  if (refusal !== null) return `ถูกปฏิเสธ: ${REFUSED.find(([start]) => refusal.startsWith(start))?.[1] ?? firstLine(refusal)}`;
  if (result.isError) return firstLine(result.text.replace(/<\/?tool_use_error>/g, '')) || 'ผิดพลาด';
  return name === 'Read' ? `${lines(result.text).length} บรรทัด` : '';
}
