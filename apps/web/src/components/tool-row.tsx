import { ChevronRight } from 'lucide-react';
import { memo, useId, useState } from 'react';
import { changeOf, outcomeText, toolArg } from '@/lib/tools.ts';
import type { ToolItem } from '@/lib/transcript.ts';
import { cn } from '@/lib/utils.ts';
import { ChangeView } from './change-view.tsx';
import { Lamp } from './lamp.tsx';

/**
 * One call on one line; a press shows its input and output. The lamp only appears when the call
 * waits for the user or failed (docs/ui States.dc.html).
 */
export const ToolRow = memo(function ToolRow({ item, waiting, working, cwd }: { item: ToolItem; waiting: boolean; working: boolean; cwd: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const outcome = outcomeText(item);
  const failed = item.result?.isError === true && outcome !== 'ไม่อนุญาต' && !item.notRun;
  const status = waiting ? 'รอคุณ' : outcome || (!item.result && working ? 'กำลังรัน…' : '');
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="flex min-h-8 w-full cursor-pointer items-center gap-2.5 rounded-[6px] border-0 bg-transparent p-0 text-left text-small text-muted hover:bg-sunken"
      >
        {waiting || failed ? <Lamp small lamp={waiting ? 'need' : 'err'} /> : <span aria-hidden="true" className="size-2 flex-none" />}
        <span className="min-w-20 flex-none font-medium text-ink">{item.name}</span>
        <code className="min-w-0 truncate font-mono text-ink">{toolArg(item.name, item.input, cwd)}</code>
        <span className="ml-auto max-w-[45%] flex-none truncate pl-3">
          {failed ? <span className="sr-only">ผิดพลาด: </span> : null}
          {status}
        </span>
        <ChevronRight aria-hidden="true" className={cn('size-4 flex-none transition-transform', open && 'rotate-90')} />
      </button>
      {open ? (
        <div id={id} className="flex flex-col gap-2 py-2 pl-[18px]">
          <ToolInput name={item.name} input={item.input} />
          {item.result ? (
            <div>
              <p className="m-0 mb-1 text-small text-muted">ผลลัพธ์</p>
              <pre tabIndex={0} className="code-block max-h-80 overflow-y-auto whitespace-pre-wrap">
                {item.result.text || '(ว่าง)'}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

/** The whole input of a call: the command, the changed lines, or JSON. */
export function ToolInput({ name, input }: { name: string; input: Record<string, unknown> }) {
  const change = changeOf(name, input);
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
