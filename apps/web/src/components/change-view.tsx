import type { Change } from '@/lib/tools.ts';

/** Removed and added lines. Told apart by − and +, because status colours stay off text. */
export function ChangeView({ removed, added }: Change) {
  return (
    <pre tabIndex={0} className="code-block max-h-80 overflow-y-auto">
      {removed.map((line, i) => (
        <span key={`-${i}`} className="block text-muted">
          − {line}
        </span>
      ))}
      {added.map((line, i) => (
        <span key={`+${i}`} className="block">
          + {line}
        </span>
      ))}
    </pre>
  );
}

export const changeCount = (changes: readonly Change[]) =>
  `+${changes.reduce((n, c) => n + c.added.length, 0)} −${changes.reduce((n, c) => n + c.removed.length, 0)}`;
