import { ChevronRight } from 'lucide-react';
import { createElement, memo, useContext, useId, useState } from 'react';
import { SavedOutputsContext, savedOutputOf, savedPaths, withSavedLabels } from '@/lib/saved-output.ts';
import { changeOf, outcomeText, refusalOf, toolArg, toolDescription, toolIcon, toolLabel } from '@/lib/tools.ts';
import type { ToolItem } from '@/lib/transcript.ts';
import { cn } from '@/lib/utils.ts';
import { ChangeView } from './change-view.tsx';
import { Lamp } from './lamp.tsx';
import { SavedOutputChip, SavedText } from './saved-output.tsx';

/**
 * One call on one line; a press shows its input and output. The lamp only appears when the call
 * waits for the user or failed (docs/ui States.dc.html): a call that the user or the harness refused
 * did not fail. A long output that was saved to a file is a chip next to the row, because a link
 * cannot be inside a button; the line itself says a label instead of the path.
 */
export const ToolRow = memo(function ToolRow({ item, waiting, working, cwd }: { item: ToolItem; waiting: boolean; working: boolean; cwd: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const sessionId = useContext(SavedOutputsContext)?.sessionId;
  const label = (text: string) => (sessionId ? withSavedLabels(text, sessionId) : text);
  const rawArg = toolArg(item.name, item.input, cwd);
  const arg = label(rawArg);
  const description = label(toolDescription(item.name, item.input));
  const own = sessionId && item.result ? savedOutputOf(item.result.text, sessionId) : null;
  // The file its own output went to, then those it works with.
  const files = sessionId ? [...new Set([...(own ? [own.path] : []), ...savedPaths(rawArg, sessionId)])] : [];
  const outcome = outcomeText(item);
  const refusal = refusalOf(item);
  const failed = item.result?.isError === true && outcome !== 'ไม่อนุญาต' && refusal === null && !item.notRun;
  const status = waiting ? 'รอคุณ' : label(outcome) || (!item.result && working ? 'กำลังรัน…' : '');
  return (
    <li className="not-first:mt-1">
      {/* In a narrow window the chip goes below its line, which would not fit next to it. */}
      <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
          className="group flex min-h-9 min-w-0 flex-[1_0_100%] cursor-pointer items-center gap-2.5 rounded-[8px] border border-line bg-transparent px-2.5 py-0 text-left text-small text-muted transition-colors hover:border-line-strong hover:bg-track focus-visible:border-line-strong focus-visible:bg-track aria-expanded:border-line-strong aria-expanded:bg-track sm:flex-1"
        >
          {waiting || failed ? <Lamp small lamp={waiting ? 'need' : 'err'} /> : <span aria-hidden="true" className="size-2 flex-none" />}
          {/* A fixed width, so that the targets of all rows line up. */}
          <span className="flex w-24 flex-none items-center gap-1.5 font-medium text-accent transition-colors group-hover:text-tool-active group-focus-visible:text-tool-active group-aria-expanded:text-tool-active sm:w-34">
            {createElement(toolIcon(item.name), { 'aria-hidden': true, className: 'size-3.5 flex-none' })}
            <span className="min-w-0 truncate" title={toolLabel(item.name)}>
              {toolLabel(item.name)}
            </span>
          </span>
          {description ? (
            <>
              <span className="min-w-0 truncate text-ink" title={description}>
                {description}
              </span>
              {/* Gives way first; the whole command is in the open row. */}
              <code className="min-w-0 shrink-[99] truncate font-mono text-muted">{arg}</code>
            </>
          ) : (
            <code className="min-w-0 truncate font-mono text-ink">{arg}</code>
          )}
          {/* In a narrow window it gives way too, but only when the text before it has no room left to give. */}
          <span className="ml-auto max-w-[30%] shrink-[0.1] truncate sm:max-w-[45%] sm:flex-none sm:pl-3">
            {failed ? <span className="sr-only">ผิดพลาด: </span> : null}
            {status}
          </span>
          <ChevronRight aria-hidden="true" className={cn('size-4 flex-none transition group-hover:text-ink group-focus-visible:text-ink', open && 'rotate-90')} />
        </button>
        {files.map((path) => (
          <SavedOutputChip key={path} path={path} className="min-h-9 flex-none rounded-[8px] px-2.5" />
        ))}
      </div>
      {open ? (
        <div id={id} className="flex flex-col gap-2 py-2 pl-[29px]">
          <ToolInput name={item.name} input={item.input} output={item.result?.output} />
          {item.result ? (
            <div>
              <p className="m-0 mb-1 text-small text-muted">ผลลัพธ์</p>
              <pre tabIndex={0} className="code-block max-h-80 overflow-y-auto whitespace-pre-wrap">
                <SavedText text={(refusal ?? item.result.text) || '(ว่าง)'} />
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

/** The whole input of a call: the command, the changed lines, or JSON. */
export function ToolInput({ name, input, output }: { name: string; input: Record<string, unknown>; output?: unknown }) {
  const change = changeOf(name, input, output);
  if (change) {
    return (
      <div className="flex min-w-0 flex-col gap-1.5">
        <code className="font-mono text-small [overflow-wrap:anywhere]">{toolArg(name, input)}</code>
        <ChangeView {...change} />
      </div>
    );
  }
  const only = name === 'Bash' ? input.command : Object.keys(input).length === 1 ? Object.values(input)[0] : undefined;
  return (
    <pre tabIndex={0} className="code-block max-h-80 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap">
      {typeof only === 'string' ? only : JSON.stringify(input, null, 2)}
    </pre>
  );
}
