import type { Change, DiffLine } from '@/lib/tools.ts';
import { cn } from '@/lib/utils.ts';

const SIGN: Record<DiffLine['type'], string> = { add: '+', del: '-', context: '', hunk: '' };

/**
 * A diff: the signs carry the meaning, the soft background only helps the eye. A new file has no
 * background, or it would be one green block. Signs and hunk lines are not copied with the code.
 * `wrap` is for prose, such as a prompt, whose lines are whole paragraphs.
 */
export function ChangeView({ lines, isNew, wrap = false }: Change & { wrap?: boolean }) {
  return (
    <pre tabIndex={0} className={cn('code-block max-h-80 overflow-y-auto px-0', wrap && '[overflow-wrap:anywhere] whitespace-pre-wrap')}>
      {/* As wide as the longest line, so that the background of every line reaches the end. */}
      <code className={cn('block font-mono', !wrap && 'w-max min-w-full')}>
        {lines.map(({ type, text }, i) => (
          <span
            key={i}
            data-line={type}
            className={cn(
              'block px-3.5 text-ink',
              // What wraps stays to the right of the signs.
              wrap && type !== 'hunk' && 'pl-[calc(0.875rem+2ch)] -indent-[2ch]',
              type === 'add' && !isNew && 'bg-diff-add-bg',
              type === 'del' && 'bg-diff-del-bg',
              type === 'context' && 'text-muted',
              type === 'hunk' && 'text-[12px] text-muted select-none',
            )}
          >
            <span data-sign="" className={cn('inline-block w-[2ch] indent-0 select-none', type === 'add' && 'text-diff-add-sign', type === 'del' && 'text-diff-del-sign')}>
              {SIGN[type]}
            </span>
            {/* The newline does not show, but without it a copy loses the empty lines. */}
            {`${text}\n`}
          </span>
        ))}
      </code>
    </pre>
  );
}

const count = (changes: readonly Change[], type: DiffLine['type']) => changes.reduce((n, c) => n + c.lines.filter((l) => l.type === type).length, 0);
export const changeCount = (changes: readonly Change[]) => `+${count(changes, 'add')} −${count(changes, 'del')}`;
