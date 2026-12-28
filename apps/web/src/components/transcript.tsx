import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { splitWorkerMail } from '@harness/shared';
import type { HarnessMessageEvent, RestoreNotice, SessionDto, WorkerMailPart } from '@harness/shared';
import { currentActivity } from '@/lib/activity.ts';
import { SESSION_ERROR_TEXT } from '@/lib/error-text.ts';
import { formatReset, formatTime } from '@/lib/format.ts';
import { approvalText, fromMainText, fromWorkersText, harnessText, planPromptText } from '@/lib/message-text.ts';
import { foldRound, roundsOf } from '@/lib/rounds.ts';
import type { Round } from '@/lib/rounds.ts';
import { SavedOutputsContext, savedSizes } from '@/lib/saved-output.ts';
import type { SavedOutputs } from '@/lib/saved-output.ts';
import { isShownAsTodo } from '@/lib/todos.ts';
import { toolLabel } from '@/lib/tools.ts';
import type { PartialBlock, ToolItem, Transcript, TranscriptItem } from '@/lib/transcript.ts';
import { transcripts } from '@/stores/transcripts.ts';
import type { OpenTranscript } from '@/stores/transcripts.ts';
import { EmptyState } from './empty-state.tsx';
import { Lamp } from './lamp.tsx';
import { Markdown } from './markdown.tsx';
import { WorkerBlockRow } from './report-row.tsx';
import { FoldRow, ResultView } from './result.tsx';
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
  const atBottom = useStickToBottom(transcript);
  // As text, so that the rows are not drawn again for every event that names no new file.
  const sizes = useMemo(() => JSON.stringify(savedSizes(transcript.items, session.id)), [transcript.items, session.id]);
  const saved = useMemo((): SavedOutputs => ({ sessionId: session.id, sizes: JSON.parse(sizes) as SavedOutputs['sizes'] }), [session.id, sizes]);
  const render = (items: readonly TranscriptItem[]) =>
    toRows(items).map((row) =>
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
    );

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
        {session.role === 'main' ? (
          <Rounds transcript={transcript} loading={loading} atBottom={atBottom} sessionId={session.id} name={name} render={render} />
        ) : (
          render(transcript.items)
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

type Render = (items: readonly TranscriptItem[]) => ReactElement[];

/**
 * Main's transcript in rounds (DESIGN.md "ผลของงาน"). A round with a result is folded: the user's messages,
 * a row for each stretch between them, and the result.
 */
function Rounds({ transcript: { items, results }, loading, atBottom, sessionId, name, render }: { transcript: Transcript; loading: boolean; atBottom: RefObject<boolean>; sessionId: string; name: string; render: Render }) {
  const { before, rounds } = useMemo(() => roundsOf(items, results), [items, results]);
  const stages = useStages(
    rounds.flatMap((round) => (round.result === null ? [] : [{ round: round.key, text: items[round.result]!.key }])),
    loading,
    atBottom,
  );
  // A result is taller than main's text was: whoever was at the bottom stays there.
  useLayoutEffect(() => {
    if (atBottom.current) document.documentElement.scrollTop = document.documentElement.scrollHeight;
  }, [stages, atBottom]);
  return (
    <>
      {render(items.slice(0, before))}
      {rounds.map((round) => (
        <RoundView key={`${sessionId}:${round.key}`} items={items} round={round} stage={round.result === null ? undefined : stages.get(items[round.result]!.key)} name={name} render={render} />
      ))}
    </>
  );
}

/**
 * One list of keyed rows in every stage, so that a row keeps its state from one stage to the next: one that is
 * open while the result shows stays open, and so does a row of the result when the work folds.
 */
function RoundView({ items, round, stage, name, render }: { items: readonly TranscriptItem[]; round: Round; stage: Stage | undefined; name: string; render: Render }) {
  const folded = useMemo(() => (stage === undefined ? null : foldRound(items, round)), [items, round, stage]);
  let rows: ReactElement[];
  if (folded === null) rows = render(items.slice(round.from, round.to));
  else {
    const result = <ResultView key={`result:${folded.result.key}`} item={folded.result} name={name} reports={folded.reports} />;
    rows =
      stage === 'shown'
        ? [...render(items.slice(round.from, round.result!)), result, ...render(items.slice(round.result! + 1, round.to))]
        : [
            ...render([folded.start]),
            ...folded.parts.flatMap((part): ReactElement[] =>
              part.kind === 'message'
                ? render([part.item])
                : [
                    <FoldRow key={part.key} stretch={part}>
                      {render(part.items)}
                    </FoldRow>,
                  ],
            ),
            result,
          ];
  }
  // `contents`: the rows stay items of the transcript's column; the element only marks where the round is.
  return (
    <div data-round={round.key} className="contents">
      {rows}
    </div>
  );
}

/** A result shows in place of main's text, then the work above it folds. */
type Stage = 'shown' | 'folded';

/**
 * How far each result has got, by the key of its text. Those that are there when the transcript opens, or
 * come while it loads, fold at once. While the user has scrolled up nothing changes, so that text does not
 * move away while they read. At the bottom the result shows at once, and the work folds as soon as no open
 * row of the round is on the screen: one they have scrolled past does not hold it back, nor does a row of the
 * result, which stays where it is.
 */
function useStages(results: readonly { round: string; text: string }[], loading: boolean, atBottom: RefObject<boolean>): ReadonlyMap<string, Stage> {
  const [stages, setStages] = useState<ReadonlyMap<string, Stage>>(() => new Map(results.map((r) => [r.text, 'folded'])));
  const waiting = results
    .filter((r) => stages.get(r.text) !== 'folded')
    .map((r) => `${r.round}>${r.text}>${stages.get(r.text) ?? ''}`)
    .join(' ');
  useLayoutEffect(() => {
    if (!waiting) return;
    const pending = waiting.split(' ').map((entry) => entry.split('>') as [string, string, Stage | '']);
    const openOnScreen = (round: string) =>
      [...document.querySelectorAll(`[data-round="${round}"] :is([aria-expanded="true"], details[open])`)].some((control) => {
        if (control.closest('[data-result]')) return false;
        const { top, bottom } = (control.closest('li, details') ?? control).getBoundingClientRect();
        return bottom > 0 && top < window.innerHeight;
      });
    const advance = () => {
      const now = pending.flatMap(([round, text, stage]): [string, Stage][] => {
        const next: Stage | undefined = loading ? 'folded' : !atBottom.current ? undefined : openOnScreen(round) ? 'shown' : 'folded';
        return next === undefined || next === stage ? [] : [[text, next]];
      });
      if (now.length > 0) setStages((old) => new Map([...old, ...now]));
    };
    advance();
    // Once the page has taken the scroll or the click.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(advance, 0);
    };
    window.addEventListener('scroll', later, { passive: true });
    document.addEventListener('click', later);
    document.addEventListener('toggle', later, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('scroll', later);
      document.removeEventListener('click', later);
      document.removeEventListener('toggle', later, true);
    };
  }, [waiting, loading, atBottom]);
  return stages;
}

function Said({ who, at, unsent = false, children }: { who: string; at?: number; unsent?: boolean; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-small text-muted">
        <strong className="font-semibold text-ink">{who}</strong> {at ? formatTime(at) : null}
        {unsent && at ? <Unsent at={at} /> : null}
      </div>
      {children}
    </div>
  );
}

/** A message that goes out at once never shows the mark: the runner takes it within this. */
export const UNSENT_AFTER_MS = 1000;

/**
 * "รอส่ง": the session does not have the message yet. Only once it has waited a while, counted from its time
 * (which the browser gave a message that came live), and at most that long after it shows.
 */
function Unsent({ at }: { at: number }) {
  const [shown, setShown] = useState(() => Date.now() - at >= UNSENT_AFTER_MS);
  useEffect(() => {
    if (shown) return;
    const timer = setTimeout(() => setShown(true), Math.min(UNSENT_AFTER_MS, Math.max(0, at + UNSENT_AFTER_MS - Date.now())));
    return () => clearTimeout(timer);
  }, [at, shown]);
  return shown ? <span className="ml-1.5">รอส่ง</span> : null;
}

const Plain = ({ text }: { text: string }) => <p className="m-0 text-body leading-[1.65] [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</p>;
/** What main wrote to a worker: a brief, a message or an answer, as the block of a prompt. */
const Prompt = ({ text }: { text: string }) => <pre className="code-block px-4 py-3.5 [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</pre>;

/** A message in the order of its text: what was written as text, and a row for each block. */
function MailParts({ parts, at, label, Text = Plain }: { parts: readonly WorkerMailPart[]; at: number; label: string; Text?: typeof Plain }) {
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
      out.push(<Text key={i} text={part.text} />);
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
        const note = <Note>{`${formatTime(item.at)} ${item.approval ? approvalText(item.approval) : harnessText(item.text)}`}</Note>;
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
      // The user's and main's wait for the session, and say so; app's own lines and the mail of workers do not.
      const Text = item.origin === 'main' ? Prompt : Plain;
      return (
        <Said who={authorOf(item)} at={item.at} unsent={item.unsent === true && item.origin !== 'worker'}>
          {parts.some((part) => part.kind === 'block') ? <MailParts parts={parts} at={item.at} label="report ที่แนบมา" Text={Text} /> : <Text text={item.text} />}
          {restored}
        </Said>
      );
    }
    case 'progress':
      // One line of plain text: a worker wrote it.
      return (
        <Note>
          <span className="min-w-0 py-1.5 [overflow-wrap:anywhere]">{`${item.worker} แจ้งความคืบหน้า ${formatTime(item.at)}: ${item.text}`}</span>
        </Note>
      );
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

/** Follows new text as long as the user has not scrolled up. Says whether they are at the bottom. */
function useStickToBottom(content: unknown): RefObject<boolean> {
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
  return atBottom;
}
