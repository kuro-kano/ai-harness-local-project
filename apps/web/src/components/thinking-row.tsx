import { Brain, ChevronRight } from 'lucide-react';
import { memo, useContext, useId, useState } from 'react';
import { SavedOutputsContext, withSavedLabels } from '@/lib/saved-output.ts';
import { cn } from '@/lib/utils.ts';
import { Markdown } from './markdown.tsx';

/** The first line without its Markdown signs, for the folded row. */
const lead = (text: string) => (text.split('\n').find((line) => line.trim()) ?? '').replace(/^#+\s+|\*\*|`/g, '').trim();

/**
 * What the model thought, on one muted line that lines up with the tool rows; a press shows all of
 * it. The text is a summary that the API writes, or the model's own note on its next step.
 */
export const ThinkingRow = memo(function ThinkingRow({ text, writing = false }: { text: string; writing?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const saved = useContext(SavedOutputsContext);
  return (
    <li className="not-first:mt-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="group flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border border-transparent bg-transparent px-2.5 py-0 text-left text-small text-muted transition-colors hover:border-line-strong hover:bg-track focus-visible:border-line-strong focus-visible:bg-track aria-expanded:border-line-strong aria-expanded:bg-track"
      >
        <span aria-hidden="true" className="size-2 flex-none" />
        <span className="flex w-24 flex-none items-center gap-1.5 sm:w-34">
          <Brain aria-hidden="true" className="size-3.5 flex-none" />
          {writing ? 'กำลังคิด…' : 'คิด'}
        </span>
        <span className="min-w-0 truncate">{saved ? withSavedLabels(lead(text), saved.sessionId) : lead(text)}</span>
        <ChevronRight aria-hidden="true" className={cn('ml-auto size-4 flex-none transition group-hover:text-ink group-focus-visible:text-ink', open && 'rotate-90')} />
      </button>
      {open ? (
        <div id={id} className="py-2 pl-[29px] text-muted [&_.markdown]:text-small">
          <Markdown text={text} />
        </div>
      ) : null}
    </li>
  );
});
