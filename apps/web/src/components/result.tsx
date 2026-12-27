import { ChevronRight } from 'lucide-react';
import { Fragment, memo, useContext, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { formatTime } from '@/lib/format.ts';
import { splitResult } from '@/lib/rounds.ts';
import type { RoundReport, Stretch, TextItem } from '@/lib/rounds.ts';
import { cn } from '@/lib/utils.ts';
import { Lamp } from './lamp.tsx';
import { InlineMarkdown, Markdown } from './markdown.tsx';
import { REPORT_STATUS_TEXT, ReportDetails, TaskSessionsContext, reportLamp } from './report-row.tsx';

/**
 * Main's text that is the result of its round (DESIGN.md "ผลของงาน"): the headline, a row for each worker
 * that reported in the round with main's line about it, and the rest as Markdown. No box, no line at the
 * side and no blue, which is for what waits for the user.
 */
export const ResultView = memo(function ResultView({ item, name, reports }: { item: TextItem; name: string; reports: readonly RoundReport[] }) {
  const sessions = useContext(TaskSessionsContext);
  const { headline, lines, rest } = splitResult(
    item.text,
    reports.map(({ key }) => ({ key, agent: sessions?.byKey.get(key)?.agent ?? null })),
  );
  return (
    <article aria-label="ผลของงาน" data-result="" className="flex min-w-0 flex-col gap-3">
      <div className="text-small text-muted">
        <strong className="font-semibold text-ink">{name}</strong> {formatTime(item.at)}
      </div>
      {headline ? (
        <h2 className="m-0 text-headline font-semibold [overflow-wrap:anywhere]">
          <InlineMarkdown text={headline} links />
        </h2>
      ) : null}
      {reports.length > 0 ? (
        <ul aria-label="worker ที่ส่ง report ในรอบนี้" className="m-0 list-none border-t border-hair p-0">
          {reports.map((report) => (
            <WorkerResultRow key={report.key} report={report} line={lines.get(report.key) ?? null} />
          ))}
        </ul>
      ) : null}
      {rest ? <Markdown text={rest} /> : null}
    </article>
  );
});

/** One button for the whole row, so main's line keeps its bold and code. It opens to the worker's newest report of the round. */
function WorkerResultRow({ report: { key, block, at }, line }: { report: RoundReport; line: string | null }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const agent = useContext(TaskSessionsContext)?.byKey.get(key)?.agent;
  const lamp = reportLamp(block.status);
  const status = REPORT_STATUS_TEXT[block.status];
  return (
    <li className="border-b border-hair">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="group flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2.5 border-0 bg-transparent px-1 py-2 text-left text-body leading-[1.55] transition-colors hover:bg-track focus-visible:bg-track aria-expanded:bg-track"
      >
        {lamp ? <Lamp small lamp={lamp} /> : <span aria-hidden="true" className="size-2 flex-none" />}
        {/* The spaces are for screen readers: flex items have none between them. */}
        <span className="flex w-24 flex-none items-baseline gap-1.5 sm:w-34">
          <span className="font-medium text-ink">{key}</span>
          {agent ? (
            <>
              {' '}
              <span className="min-w-0 truncate text-small text-muted" title={agent}>
                {agent}
              </span>
            </>
          ) : null}
        </span>{' '}
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{line ? <InlineMarkdown text={line} /> : <span className="text-ui text-muted">{status}</span>}</span>
        {line ? <span className="sr-only">{` ${status}`}</span> : null}
        <ChevronRight aria-hidden="true" className={cn('size-4 flex-none text-muted transition group-hover:text-ink group-focus-visible:text-ink', open && 'rotate-90')} />
      </button>
      {open ? <ReportDetails id={id} block={block} at={at} className="pl-[22px]" /> : null}
    </li>
  );
}

/** What happened in a stretch of the round, in one row: the workers that reported in it, or how many steps it has. It opens to the rows as they were. */
export function FoldRow({ stretch, children }: { stretch: Stretch; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const sessions = useContext(TaskSessionsContext);
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="group flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent px-1 text-left text-small text-muted transition-colors hover:bg-track hover:text-ink focus-visible:bg-track focus-visible:text-ink aria-expanded:text-ink"
      >
        <ChevronRight aria-hidden="true" className={cn('size-4 flex-none transition', open && 'rotate-90')} />
        <span className="flex-none">ระหว่างทาง</span>{' '}
        <span className="min-w-0 truncate pl-3">
          {stretch.workers.length > 0
            ? stretch.workers.map((key, i) => {
                const agent = sessions?.byKey.get(key)?.agent;
                return (
                  <Fragment key={key}>
                    {i > 0 ? ', ' : ''}
                    <span className="font-medium text-ink">{key}</span>
                    {agent ? ` ${agent}` : ''}
                  </Fragment>
                );
              })
            : `${stretch.steps.toLocaleString('en-US')} ขั้นตอน`}
        </span>
      </button>
      {open ? (
        <div id={id} className="flex min-w-0 flex-col gap-5">
          {children}
        </div>
      ) : null}
    </div>
  );
}
