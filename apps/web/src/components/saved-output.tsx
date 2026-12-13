import { FileText } from 'lucide-react';
import { useContext } from 'react';
import { SAVED_LABEL, SavedOutputsContext, savedUrl, splitSaved } from '@/lib/saved-output.ts';
import { cn } from '@/lib/utils.ts';

/** "ผลลัพธ์เต็ม · 575 KB": opens a saved tool output as plain text in a new tab. Without the size when no result names it. */
export function SavedOutputChip({ path, className }: { path: string; className?: string }) {
  const saved = useContext(SavedOutputsContext);
  if (!saved) return null;
  const size = saved.sizes[path];
  return (
    <a
      href={savedUrl(path, saved.sessionId)}
      target="_blank"
      rel="noreferrer noopener"
      title="เปิดเป็นข้อความใน tab ใหม่"
      className={cn(
        'inline-flex items-center gap-1 rounded-[6px] border border-line-strong bg-surface px-1.5 align-baseline font-sans text-small whitespace-nowrap no-underline transition-colors hover:bg-track hover:text-tool-active focus-visible:bg-track focus-visible:text-tool-active',
        className,
      )}
    >
      <FileText aria-hidden="true" className="size-3.5 flex-none" />
      {size ? `${SAVED_LABEL} · ${size}` : SAVED_LABEL}
    </a>
  );
}

/** Plain text with a chip in the place of each path of a saved output. */
export function SavedText({ text }: { text: string }) {
  const saved = useContext(SavedOutputsContext);
  if (!saved) return text;
  return splitSaved(text, saved.sessionId).map((part, i) => (typeof part === 'string' ? part : <SavedOutputChip key={i} path={part.path} />));
}
