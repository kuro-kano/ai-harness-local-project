import { isTodoTool, todoList } from './todos.ts';
import { toolArg, toolDescription } from './tools.ts';
import type { Transcript } from './transcript.ts';

/**
 * What a working session does now, in one line: the todo entry in progress, else its newest call in
 * the running turn, by the call's own description or as its row. Empty before the turn's first call.
 */
export function currentActivity({ items, turnFrom, info }: Pick<Transcript, 'items' | 'turnFrom' | 'info'>): string {
  const doing = todoList(items).find((t) => t.status === 'in_progress');
  if (doing) return doing.activeText || doing.text;
  const call = items.slice(turnFrom).findLast((item) => item.kind === 'tool' && !isTodoTool(item.name));
  if (call?.kind !== 'tool') return '';
  return toolDescription(call.name, call.input) || `${call.name} ${toolArg(call.name, call.input, info?.cwd)}`.trim();
}
