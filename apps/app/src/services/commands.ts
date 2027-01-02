import { commandRefusal, refusedCommand } from '@harness/shared';
import { HttpError } from '../http-error.ts';

/** Refuses a text of the user that begins with a command of Claude Code which app never sends (DESIGN.md "เลือก model ได้อิสระ", decision 58). */
export function requireNoCommand(text: string): void {
  const command = refusedCommand(text);
  if (command) throw new HttpError(400, 'command_refused', commandRefusal('The message', command));
}
