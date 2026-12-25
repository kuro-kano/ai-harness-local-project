import { ChevronRight } from 'lucide-react';
import { createContext, memo, useContext, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { QUESTION_TAG, reportParts } from '@harness/shared';
import type { ReportStatus, SessionDto, WorkerBlock } from '@harness/shared';
import { formatTime, formatUsd } from '@/lib/format.ts';
import { cn } from '@/lib/utils.ts';
import { Lamp } from './lamp.tsx';

/** The sessions of the open task: whose block a row is, and how to open that session. */
export type TaskSessions = { byKey: ReadonlyMap<string, SessionDto>; open: (sessionId: string) => void };
export const TaskSessionsContext = createContext<TaskSessions | null>(null);

export const REPORT_STATUS_TEXT: Record<ReportStatus, string> = { done: 'เสร็จแล้ว', partial: 'เสร็จบางส่วน', blocked: 'ติดปัญหา' };

/** Only what needs a look gets a dot: red for blocked, amber for partial. */
export const reportLamp = (status: ReportStatus) => (status === 'blocked' ? 'err' : status === 'partial' ? 'hold' : null);

/** The first sentence, or the first line when it has no full stop (Thai has none). */
export function firstSentence(text: string): string {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? '';
  return /^.+?[.!?](?=\s|$)/u.exec(line)?.[0] ?? line;
}

/**
 * A report or a question of a worker, on one line like a Bash call; a press shows it as plain text,
 * never as Markdown, because it can hold text from the web (DESIGN.md "Transcript"). Then its files, its
 * open issues, the worker's cost, the time it came, and a way to its session.
 */
export const WorkerBlockRow = memo(function WorkerBlockRow({ block, at }: { block: WorkerBlock; at: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const sessions = useContext(TaskSessionsContext);
  const worker = sessions?.byKey.get(block.key);
  const report = block.tag === QUESTION_TAG ? null : { status: block.status, ...reportParts(block.content) };
  const text = report ? report.summary : block.content.trim();
  const lamp = report && reportLamp(report.status);
  return (
    <li className="not-first:mt-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="group flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[8px] border border-line bg-transparent px-2.5 py-0 text-left text-small text-muted transition-colors hover:border-line-strong hover:bg-track focus-visible:border-line-strong focus-visible:bg-track aria-expanded:border-line-strong aria-expanded:bg-track"
      >
        {lamp ? <Lamp small lamp={lamp} /> : <span aria-hidden="true" className="size-2 flex-none" />}
        {/* The same width as a tool's name, so that the texts of all rows line up. */}
        <span className="flex w-24 flex-none items-baseline gap-1.5 sm:w-34">
          <span className="font-medium text-ink">{block.key}</span>
          {worker ? (
            <span className="min-w-0 truncate" title={worker.agent}>
              {worker.agent}
            </span>
          ) : null}
        </span>
        <span className="min-w-0 truncate text-ink" title={firstSentence(text)}>
          {firstSentence(text) || '(ว่าง)'}
        </span>
        <span className="ml-auto flex-none pl-3">{report ? REPORT_STATUS_TEXT[report.status] : 'คำถาม'}</span>
        <ChevronRight aria-hidden="true" className={cn('size-4 flex-none transition group-hover:text-ink group-focus-visible:text-ink', open && 'rotate-90')} />
      </button>
      {open ? <ReportDetails id={id} block={block} at={at} /> : null}
    </li>
  );
});

/** A report or a question as it is, below its row: also the rows of a result (components/result.tsx). */
export function ReportDetails({ id, block, at, className }: { id: string; block: WorkerBlock; at: number; className?: string }) {
  const sessions = useContext(TaskSessionsContext);
  const worker = sessions?.byKey.get(block.key);
  const report = block.tag === QUESTION_TAG ? null : { status: block.status, ...reportParts(block.content) };
  const text = report ? report.summary : block.content.trim();
  return (
    <div id={id} className={cn('flex flex-col gap-2 py-2 pl-[29px]', className)}>
      {report?.byHarness ? <p className="m-0 text-small text-muted">app เขียน report นี้แทน {block.key} เพราะ {block.key} ไม่ได้ส่งเอง</p> : null}
      <pre tabIndex={0} className="code-block max-h-80 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap">
        {text || '(ว่าง)'}
      </pre>
      {report ? <Items title="ไฟล์" items={report.artifacts} code /> : null}
      {report ? <Items title="ปัญหาที่ยังค้าง" items={report.openIssues} /> : null}
      <p className="m-0 flex flex-wrap items-center gap-x-3 text-small text-muted tabular-nums">
        {worker ? <span>{`${block.key} ใช้ไป ${formatUsd(worker.costUsd)}`}</span> : null}
        <span>{`${report ? 'ส่ง report' : 'ถาม'} ${formatTime(at)}`}</span>
        {worker && sessions ? (
          <button type="button" onClick={() => sessions.open(worker.id)} className="min-h-9 cursor-pointer border-0 bg-transparent p-0 text-accent underline">
            เปิด session ของ {block.key}
          </button>
        ) : null}
      </p>
    </div>
  );
}

function Items({ title, items, code = false }: { title: string; items: readonly string[]; code?: boolean }): ReactNode {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="m-0 mb-1 text-small text-muted">{title}</p>
      <ul className="m-0 flex list-disc flex-col gap-0.5 pl-5 text-small">
        {items.map((item, i) => (
          <li key={i} className="[overflow-wrap:anywhere] whitespace-pre-wrap">
            {code ? <code className="font-mono">{item}</code> : item}
          </li>
        ))}
      </ul>
    </div>
  );
}
