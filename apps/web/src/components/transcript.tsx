import { memo, useDeferredValue, useLayoutEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { splitWorkerMail } from '@harness/shared';
import type { HarnessMessageEvent, RestoreNotice, SessionDto, WorkerMailPart } from '@harness/shared';
import { currentActivity } from '@/lib/activity.ts';
import { SESSION_ERROR_TEXT } from '@/lib/error-text.ts';
import { formatReset, formatTime } from '@/lib/format.ts';
import { fromMainText, fromWorkersText, harnessText, planPromptText } from '@/lib/message-text.ts';
import { SavedOutputsContext, savedSizes } from '@/lib/saved-output.ts';
import type { SavedOutputs } from '@/lib/saved-output.ts';
import { isShownAsTodo } from '@/lib/todos.ts';
import { toolLabel } from '@/lib/tools.ts';
import type { PartialBlock, ToolItem, TranscriptItem } from '@/lib/transcript.ts';
import { transcripts } from '@/stores/transcripts.ts';
import type { OpenTranscript } from '@/stores/transcripts.ts';
import { EmptyState } from './empty-state.tsx';
import { Lamp } from './lamp.tsx';
import { Markdown } from './markdown.tsx';
import { WorkerBlockRow } from './report-row.tsx';
import { ThinkingRow } from './thinking-row.tsx';
import { ToolRow } from './tool-row.tsx';
import { Button } from './ui/button.tsx';

/** What the model did between two texts: it thought, and it called tools. */
type Step = ToolItem | Extract<TranscriptItem, { kind: 'thinking' }>;
type Other = Exclude<TranscriptItem, Step>;
type Row = { key: string; steps: Step[] } | { key: string; item: Other };

/** Steps that follow each other become one list. Calls that only keep the todo list are in the details panel. */
export function toRows(items: readonly TranscriptItem[]): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    if (item.kind === 'tool' && isShownAsTodo(item)) continue;
    if (item.kind !== 'tool' && item.kind !== 'thinking') rows.push({ key: item.key, item });
    else {
      const last = rows.at(-1);
      if (last && 'steps' in last) last.steps.push(item);
      else rows.push({ key: item.key, steps: [item] });
    }
  }
  return rows;
}

/** `waitingCalls` are the calls whose card is pending. */
export function TranscriptView({ open, session, name, waitingCalls }: { open: OpenTranscript; session: SessionDto; name: string; waitingCalls: ReadonlySet<string> }) {
  const { transcript, loading, error } = open;
  const working = session.status === 'running' || session.status === 'waiting';
  useStickToBottom(transcript);
  // As text, so that the rows are not drawn again for every event that names no new file.
  const sizes = useMemo(() => JSON.stringify(savedSizes(transcript.items, session.id)), [transcript.items, session.id]);
  const saved = useMemo((): SavedOutputs => ({ sessionId: session.id, sizes: JSON.parse(sizes) as SavedOutputs['sizes'] }), [session.id, sizes]);

  return (
    <SavedOutputsContext value={saved}>
      <section aria-label="Transcript" className="flex flex-1 flex-col gap-5">
        {loading && transcript.items.length === 0 ? <p className="m-0 text-muted">กำลังโหลด transcript…</p> : null}
        {error ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[8px] border border-err px-3 py-2">
            โหลด transcript ไม่ได้: {error}
            <Button size="sm" variant="outline" onClick={() => transcripts.retry(session.id)}>
              ลองใหม่
            </Button>
          </div>
        ) : null}
        {!loading && !error && transcript.items.length === 0 ? <EmptyState title="ยังไม่มีข้อความ">ข้อความและ tool call ของ session นี้จะขึ้นที่นี่</EmptyState> : null}
        {toRows(transcript.items).map((row) =>
          'steps' in row ? (
            <ul key={row.key} aria-label="ขั้นตอนที่ทำ" className="m-0 flex list-none flex-col gap-0.5 p-0">
              {row.steps.map((item) =>
                item.kind === 'thinking' ? (
                  <ThinkingRow key={item.key} text={item.text} />
                ) : (
                  <ToolRow key={item.key} item={item} waiting={waitingCalls.has(item.toolUseId)} working={working} cwd={transcript.info?.cwd ?? ''} />
                ),
              )}
            </ul>
          ) : (
            <Entry key={row.key} item={row.item} name={name} agent={session.agent} />
          ),
        )}
        {transcript.partial?.blocks.map((block) => <Writing key={`${transcript.partial!.messageId}.${block.index}`} block={block} name={name} />)}
        {session.status === 'running' ? (
          <p role="status" className="m-0 flex items-center gap-2 text-small text-muted">
            <Lamp small lamp="run" />
            <span className="min-w-0 truncate">
              {transcript.retry
                ? `API ไม่ตอบ กำลังลองใหม่ครั้งที่ ${transcript.retry.attempt}${transcript.retry.max ? ` จาก ${transcript.retry.max}` : ''}`
                : currentActivity(transcript, session.id) || `${name} กำลังทำงาน`}
            </span>
          </p>
        ) : null}
      </section>
    </SavedOutputsContext>
  );
}

function Said({ who, at, children }: { who: string; at?: number; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-small text-muted">
        <strong className="font-semibold text-ink">{who}</strong> {at ? formatTime(at) : null}
      </div>
      {children}
    </div>
  );
}

const Plain = ({ text }: { text: string }) => <p className="m-0 text-body leading-[1.65] [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</p>;

/** A message in the order of its text: what was written as text, and a row for each block. */
function MailParts({ parts, at, label }: { parts: readonly WorkerMailPart[]; at: number; label: string }) {
  const rows: ReactNode[] = [];
  const out: ReactNode[] = [];
  const flush = () => {
    if (rows.length === 0) return;
    out.push(
      <ul key={`rows-${out.length}`} aria-label={label} className="m-0 flex list-none flex-col gap-0.5 p-0">
        {rows.splice(0)}
      </ul>,
    );
  };
  parts.forEach((part, i) => {
    if (part.kind === 'block') rows.push(<WorkerBlockRow key={i} block={part.block} at={at} />);
    else {
      flush();
      out.push(<Plain key={i} text={part.text} />);
    }
  });
  flush();
  return <>{out}</>;
}

const Note = ({ children }: { children: ReactNode }) => (
  <p className="m-0 flex min-h-9 items-center border-y border-hair text-small text-muted">{children}</p>
);

const RESTORED: Record<RestoreNotice['files'][number]['change'], string> = { brought_back: 'เอากลับมา', changed_back: 'เปลี่ยนกลับ', deleted: 'ลบ' };

/** What went to the session in front of the message: the files that the user has restored since the one before. */
function Restored({ notice: { files, total }, agent }: { notice: RestoreNotice; agent: string }) {
  return (
    <details className="text-small text-muted">
      <summary className="w-fit cursor-pointer py-1.5">
        แจ้ง {agent}: ย้อน {total.toLocaleString('en-US')} ไฟล์
      </summary>
      <ul className="m-0 flex max-h-60 list-none flex-col gap-0.5 overflow-y-auto p-0 pb-1 pl-4">
        {files.map(({ path, change }) => (
          <li key={path}>
            {RESTORED[change]} <code className="font-mono [overflow-wrap:anywhere]">{path}</code>
          </li>
        ))}
        {total > files.length ? <li>และอีก {(total - files.length).toLocaleString('en-US')} ไฟล์</li> : null}
      </ul>
    </details>
  );
}

function authorOf(message: HarnessMessageEvent): string {
  if (message.origin === 'plan') return planPromptText(message.planVersion);
  if (message.origin === 'main') return fromMainText(message.type);
  return message.origin === 'worker' ? fromWorkersText(message.from) : 'คุณ';
}

const Entry = memo(function Entry({ item, name, agent }: { item: Other; name: string; agent: string }) {
  switch (item.kind) {
    case 'message': {
      const restored = item.restored ? <Restored notice={item.restored} agent={agent} /> : null;
      if (item.origin === 'harness') {
        const note = <Note>{`${formatTime(item.at)} ${harnessText(item.text)}`}</Note>;
        return restored ? (
          <div className="flex min-w-0 flex-col gap-1">
            {note}
            {restored}
          </div>
        ) : (
          note
        );
      }
      // Reports and questions of workers are rows, also those at the end of a brief: never their tags (DESIGN.md "Transcript").
      const parts = item.origin === 'worker' || item.origin === 'main' ? splitWorkerMail(item.text) : [];
      if (item.origin === 'worker' && parts.some((part) => part.kind === 'block')) {
        return (
          <div className="flex min-w-0 flex-col gap-1">
            <MailParts parts={parts} at={item.at} label={authorOf(item)} />
            {restored}
          </div>
        );
      }
      return (
        <Said who={authorOf(item)} at={item.at}>
          {parts.some((part) => part.kind === 'block') ? <MailParts parts={parts} at={item.at} label="report ที่แนบมา" /> : <Plain text={item.text} />}
          {restored}
        </Said>
      );
    }
    case 'text':
      return (
        <Said who={name} at={item.at}>
          <Markdown text={item.text} />
        </Said>
      );
    case 'error':
      return <Note>{`${formatTime(item.at)} ${SESSION_ERROR_TEXT[item.error.code].title}`}</Note>;
    case 'limited':
      return <Note>{`${formatTime(item.at)} ชน limit ของ plan${item.limit.resetsAt ? ` รีเซ็ต ${formatReset(item.limit.resetsAt)}` : ''}`}</Note>;
    case 'auto-accept':
      if (item.refused !== null) return <Note>{`${formatTime(item.at)} ปิดอนุมัติอัตโนมัติแล้ว เพราะ Claude Code ใช้กับ model นี้ไม่ได้`}</Note>;
      return <Note>{`${formatTime(item.at)} ${item.enabled ? 'เปิดอนุมัติอัตโนมัติ' : 'ปิดอนุมัติอัตโนมัติ'}`}</Note>;
    case 'snapshot-failed':
      return <Note>{`${formatTime(item.at)} turn นี้ไม่มีจุดย้อนไฟล์ ${item.reason === 'timeout' ? 'เพราะเก็บไฟล์ไม่เสร็จใน 30 วินาที' : `เพราะเก็บไฟล์ไม่ได้: ${item.message}`}`}</Note>;
    case 'note':
      return <Note>{`${formatTime(item.at)} ${item.note === 'stopped' ? 'หยุดกลาง turn' : 'สรุป context เพื่อให้สั้นลง (compact)'}`}</Note>;
  }
});

/** A block that is being written. It is replaced by the stored one when it is complete. */
function Writing({ block, name }: { block: PartialBlock; name: string }) {
  // Long answers are parsed again for every delta, so typing in the composer goes first.
  const text = useDeferredValue(block.text);
  if (block.type === 'text' && text) {
    return (
      <Said who={name}>
        <Markdown text={text} />
      </Said>
    );
  }
  if (block.type === 'tool_use') return <p className="m-0 pl-[18px] text-small text-muted">กำลังเตรียม {toolLabel(block.toolName ?? '')}…</p>;
  if (block.type === 'thinking') {
    // No text yet, or a model that sends none.
    if (!text.trim()) return <p className="m-0 pl-[18px] text-small text-muted">กำลังคิด…</p>;
    return (
      <ul aria-label="กำลังคิด" className="m-0 list-none p-0">
        <ThinkingRow text={text} writing />
      </ul>
    );
  }
  return null;
}

/** Follows new text as long as the user has not scrolled up. */
function useStickToBottom(content: unknown): void {
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const onScroll = () => {
      const page = document.documentElement;
      atBottom.current = page.scrollHeight - page.scrollTop - page.clientHeight < 80;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  useLayoutEffect(() => {
    if (atBottom.current) document.documentElement.scrollTop = document.documentElement.scrollHeight;
  }, [content]);
}
