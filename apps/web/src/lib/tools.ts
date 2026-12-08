import type { ToolItem, TranscriptItem } from './transcript.ts';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** What a call is about, in one line: the command, the file, the pattern. */
export function toolArg(name: string, input: Record<string, unknown>, cwd = ''): string {
  switch (name) {
    case 'Read':
    case 'Write':
    case 'Edit':
      return relative(str(input.file_path), cwd);
    case 'NotebookEdit':
      return relative(str(input.notebook_path), cwd);
    case 'Glob':
    case 'Grep':
      return [str(input.pattern), input.path ? relative(str(input.path), cwd) : ''].filter(Boolean).join(' ใน ');
    case 'Bash':
      return str(input.command);
    default:
      return str(input.url) || str(input.query) || str(input.description) || str(Object.values(input).find((v) => typeof v === 'string'));
  }
}

const relative = (file: string, cwd: string) => (cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file);

const ASKS: Record<string, string> = {
  Bash: 'ขอรันคำสั่ง',
  Write: 'ขอเขียนไฟล์',
  Edit: 'ขอแก้ไฟล์',
  NotebookEdit: 'ขอแก้ notebook',
  Read: 'ขออ่านไฟล์',
  Glob: 'ขอค้นชื่อไฟล์',
  Grep: 'ขอค้นในไฟล์',
  WebFetch: 'ขอเปิดเว็บ',
  WebSearch: 'ขอค้นเว็บ',
};
export const askText = (toolName: string) => ASKS[toolName] ?? `ขอใช้ ${toolName}`;

export type Change = { removed: string[]; added: string[] };

const lines = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

/** What an Edit, Write or NotebookEdit call changes, from its input. Null for other tools. */
export function changeOf(name: string, input: Record<string, unknown>): Change | null {
  if (name === 'Write') return { removed: [], added: lines(str(input.content)) };
  if (name === 'NotebookEdit') return { removed: [], added: lines(str(input.new_source)) };
  if (name !== 'Edit') return null;
  const removed = lines(str(input.old_string));
  const added = lines(str(input.new_string));
  // The agent quotes unchanged lines around an edit to make it unique.
  while (removed.length > 0 && added.length > 0 && removed[0] === added[0]) {
    removed.shift();
    added.shift();
  }
  while (removed.length > 0 && added.length > 0 && removed.at(-1) === added.at(-1)) {
    removed.pop();
    added.pop();
  }
  return { removed, added };
}

export type ChangedFile = { path: string; changes: (Change & { key: string })[] };

/** Files the session has changed, in the order it first touched them. */
export function changedFiles(items: readonly TranscriptItem[], cwd = ''): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const item of items) {
    if (item.kind !== 'tool' || !item.result || item.result.isError) continue;
    const change = changeOf(item.name, item.input);
    if (!change) continue;
    const path = toolArg(item.name, item.input, cwd);
    const file = files.get(path) ?? { path, changes: [] };
    file.changes.push({ ...change, key: item.key });
    files.set(path, file);
  }
  return [...files.values()];
}

/** The short text at the end of a tool row. */
export function outcomeText({ name, result, notRun }: ToolItem): string {
  if (notRun) return 'ไม่ได้รัน';
  if (!result) return '';
  // The words app answers a denied card with.
  if (result.isError && result.text.includes('The user denied this call')) return 'ไม่อนุญาต';
  if (result.isError) return result.text.replace(/<\/?tool_use_error>/g, '').trim().split('\n', 1)[0] || 'ผิดพลาด';
  return name === 'Read' ? `${lines(result.text).length} บรรทัด` : '';
}
