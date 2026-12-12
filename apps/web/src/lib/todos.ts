import type { ToolItem, TranscriptItem } from './transcript.ts';

/**
 * Claude Code's own todo list, read from the calls that change it. `TaskCreate` and `TaskUpdate`
 * change one entry, `TaskList` answers the whole list, and the older `TodoWrite` sends it whole.
 * The 5.x models get none of them unless an AGENT.md names them in `tools` (DESIGN.md "ความต่างของ
 * SDK" row 24).
 */
const TODO_TOOLS: ReadonlySet<string> = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite']);

export type TodoStatus = 'pending' | 'in_progress' | 'completed';
/** `activeText` is the same thing as it is being done ("Running the tests"); the model may leave it out. */
export type Todo = { id: string; text: string; activeText: string; status: TodoStatus };

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const records = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
const statusOf = (v: unknown): TodoStatus | null => (v === 'pending' || v === 'in_progress' || v === 'completed' ? v : null);

export const isTodoTool = (name: string) => TODO_TOOLS.has(name);

/** The checklist shows what these calls did, so they get no row of their own. One that failed keeps it. */
export const isShownAsTodo = (item: ToolItem) => isTodoTool(item.name) && item.result?.isError !== true && !item.notRun;

/** The list as it is now, in the order its entries were made. */
export function todoList(items: readonly TranscriptItem[]): Todo[] {
  let todos: Todo[] = [];
  for (const item of items) {
    // Nothing has changed until the call answered.
    if (item.kind !== 'tool' || !item.result || item.result.isError) continue;
    const { input } = item;
    const output = isRecord(item.result.output) ? item.result.output : {};
    if (item.name === 'TodoWrite') {
      todos = records(input.todos).map((t, i) => ({ id: String(i), text: str(t.content), activeText: str(t.activeForm), status: statusOf(t.status) ?? 'pending' }));
    } else if (item.name === 'TaskCreate') {
      const task = isRecord(output.task) ? output.task : {};
      if (str(task.id)) todos.push({ id: str(task.id), text: str(task.subject) || str(input.subject), activeText: str(input.activeForm), status: 'pending' });
    } else if (item.name === 'TaskUpdate') {
      if (output.success === false) continue;
      const id = str(input.taskId);
      if (input.status === 'deleted') todos = todos.filter((t) => t.id !== id);
      else {
        todos = todos.map((t) =>
          t.id === id ? { ...t, text: str(input.subject) || t.text, activeText: str(input.activeForm) || t.activeText, status: statusOf(input.status) ?? t.status } : t,
        );
      }
    } else if (item.name === 'TaskList' && Array.isArray(output.tasks)) {
      const known = new Map(todos.map((t) => [t.id, t.activeText]));
      todos = records(output.tasks).map((t) => ({ id: str(t.id), text: str(t.subject), activeText: known.get(str(t.id)) ?? '', status: statusOf(t.status) ?? 'pending' }));
    }
  }
  return todos;
}
