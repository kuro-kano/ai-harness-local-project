import { ChevronDown, ChevronRight, Circle, CircleCheck, CircleDot, Ellipsis } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useId } from 'react';
import { Link } from 'react-router';
import { sessionLamp } from '@harness/shared';
import type { SessionDto } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { formatUsd, sessionName } from '@/lib/format.ts';
import { useAutoAccept, useModelLabel, useSessionAction } from '@/lib/queries.ts';
import { canResume, canStop } from '@/lib/session-actions.ts';
import { todoList } from '@/lib/todos.ts';
import type { Todo, TodoStatus } from '@/lib/todos.ts';
import { changedFiles } from '@/lib/tools.ts';
import type { Transcript } from '@/lib/transcript.ts';
import { cn } from '@/lib/utils.ts';
import { AutoAcceptSwitch } from './auto-accept-switch.tsx';
import { ChangeView, changeCount } from './change-view.tsx';
import { FreshButton } from './fresh-button.tsx';
import { Lamp } from './lamp.tsx';
import { Meter } from './meter.tsx';
import { SESSION_STATUS_TEXT } from './session-line.tsx';
import { Button, buttonVariants } from './ui/button.tsx';
import { Label } from './ui/label.tsx';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.tsx';

/** The budget shows once this much of it is used. */
const BUDGET_SHOWN_FROM = 0.8;

type Props = {
  session: SessionDto;
  transcript: Transcript;
  /** A call or a question of this session waits for an answer, so Resume is not offered. */
  asks: boolean;
  /** Where its files are, and the task to come back to from the undo screen. Null once the workspace is gone. */
  undo: { workspace: string; taskId: string } | null;
};

/** One line above the composer about the session it writes to. The ⋯ button opens the rest. */
export function SessionStrip(props: Props) {
  const modelLabel = useModelLabel();
  const { session } = props;
  const name = sessionName(session);
  // TODO(P4): Query.getContextUsage(), here and in the meter below.
  const parts = [name, modelLabel(session.model), session.effort, 'context —'].filter(Boolean);
  return (
    <div role="group" aria-label={`สถานะของ ${name}`} className="flex min-w-0 items-center justify-end gap-2 text-small text-muted">
      <Lamp small lamp={sessionLamp(session.status)} />
      <span className="sr-only">{SESSION_STATUS_TEXT[session.status]}</span>
      <span className="min-w-0 truncate tabular-nums">{parts.join(' · ')}</span>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`รายละเอียดของ ${name}`}>
            <Ellipsis aria-hidden="true" className="size-5" strokeWidth={1.75} />
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="end" aria-label={`รายละเอียดของ ${name}`} className="flex flex-col gap-5">
          <SessionDetails {...props} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

const TODO_STATUS: Record<TodoStatus, { icon: LucideIcon; text: string }> = {
  completed: { icon: CircleCheck, text: 'เสร็จแล้ว' },
  in_progress: { icon: CircleDot, text: 'กำลังทำ' },
  pending: { icon: Circle, text: 'ยังไม่เริ่ม' },
};

/** The session's own todo list, as Claude Code keeps it. */
function Todos({ todos }: { todos: Todo[] }) {
  return (
    <section className="flex flex-col gap-1">
      <div className="flex justify-between gap-4">
        <h3 className="m-0 text-ui font-semibold">รายการที่ต้องทำ</h3>
        <span className="text-small text-muted tabular-nums">
          เสร็จ {todos.filter((t) => t.status === 'completed').length} จาก {todos.length}
        </span>
      </div>
      <ul aria-label="รายการที่ต้องทำ" className="m-0 flex list-none flex-col gap-1 p-0 text-small">
        {todos.map(({ id, text, activeText, status }) => {
          const { icon: Icon, text: label } = TODO_STATUS[status];
          const now = status === 'in_progress';
          return (
            <li key={id} className={cn('flex items-start gap-2', now ? 'font-semibold' : 'text-muted')}>
              <Icon aria-hidden="true" className="mt-0.5 size-4 flex-none" strokeWidth={1.75} />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="sr-only">{label}: </span>
                {(now && activeText) || text}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Auto-accept of this session (DESIGN.md "อนุมัติอัตโนมัติ"). Claude sessions only. A refusal leaves
 * the switch where it was and says why.
 */
function AutoAccept({ session }: { session: SessionDto }) {
  const id = useId();
  const change = useAutoAccept(session.id);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={id}>อนุมัติอัตโนมัติ</Label>
        <AutoAcceptSwitch
          id={id}
          aria-describedby={`${id}-hint`}
          checked={change.isPending ? change.variables : session.autoAccept}
          waiting={change.isPending}
          onChange={(enabled) => change.mutate(enabled)}
        />
      </div>
      <p id={`${id}-hint`} className="m-0 text-muted">
        ให้ Claude ตรวจ tool call แทนการถามคุณ คำถามจาก agent และ budget ยังรอคุณ การ์ดที่รออยู่แล้วยังต้องตอบ
      </p>
      {change.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
          {errorText(change.error)}
        </p>
      ) : null}
    </div>
  );
}

function SessionDetails({ session, transcript, asks, undo }: Props) {
  const modelLabel = useModelLabel();
  const action = useSessionAction(session.id);
  const { info } = transcript;
  const tools = info?.tools ?? [];
  const files = changedFiles(transcript.items, info?.cwd);
  const todos = todoList(transcript.items);
  const used = session.budgetUsd > 0 ? session.costUsd / session.budgetUsd : 0;
  const cost = `${formatUsd(session.costUsd)} จาก ${formatUsd(session.budgetUsd)}`;
  const resumable = canResume(session) && !asks;
  const stoppable = canStop(session);
  return (
    <>
      <section className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2.5">
          <Lamp lamp={sessionLamp(session.status)} />
          <h2 className="m-0 text-card leading-[1.3] font-semibold">{sessionName(session)}</h2>
          <span className="text-muted">{session.agent}</span>
          <span className="ml-auto text-small text-muted">{SESSION_STATUS_TEXT[session.status]}</span>
        </div>
        <p className="m-0">
          {modelLabel(session.model)}
          {session.effort ? ` · effort ${session.effort}` : ''}
        </p>
      </section>

      {todos.length > 0 ? <Todos todos={todos} /> : null}

      <section>
        <div className="flex justify-between gap-4 text-small">
          <span>Context</span>
          <span className="text-muted">วัดได้ใน Phase 4</span>
        </div>
        <Meter label="Context ที่ใช้ไป" value={null} valueText="ยังไม่มีข้อมูล" />
      </section>

      {used + 1e-9 >= BUDGET_SHOWN_FROM ? (
        <section>
          <div className="flex justify-between gap-4 text-small">
            <span>Budget ของ session</span>
            <span className="tabular-nums">{cost}</span>
          </div>
          <Meter label="Budget ของ session ที่ใช้ไป" value={used * 100} valueText={cost} />
        </section>
      ) : null}

      {files.length > 0 ? (
        <section className="flex flex-col gap-1">
          <h3 className="m-0 text-ui font-semibold">ไฟล์ที่แก้</h3>
          {files.map((file) => (
            <details key={file.path} className="group text-small">
              <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
                <ChevronRight aria-hidden="true" className="size-4 flex-none text-muted group-open:rotate-90" />
                <code className="min-w-0 truncate font-mono" title={file.path}>
                  {file.path}
                </code>
                <span className="ml-auto flex-none text-muted tabular-nums">{changeCount(file.changes)}</span>
              </summary>
              <div className="flex flex-col gap-2 pt-1 pb-2">
                {file.changes.map(({ key, ...change }) => (
                  <ChangeView key={key} {...change} />
                ))}
              </div>
            </details>
          ))}
        </section>
      ) : null}

      <section className="flex flex-col gap-2 text-small">
        {session.provider === 'anthropic' ? <AutoAccept session={session} /> : null}
        <div className="flex justify-between gap-4">
          <span>Permission mode</span>
          {/* The stored mode: what a turn reported before a change is out of date. Only the agent itself enters plan mode. */}
          <span className="text-muted">{info?.permissionMode === 'plan' ? 'plan' : (session.permissionMode ?? '—')}</span>
        </div>
        {tools.length > 0 ? (
          <details className="group">
            <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
              Tools {tools.length}
              <ChevronDown aria-hidden="true" className="size-4 flex-none text-muted group-open:rotate-180" />
            </summary>
            <p className="m-0 [overflow-wrap:anywhere] text-muted">
              {tools.join(', ')}
            </p>
          </details>
        ) : null}
      </section>

      {resumable || stoppable || undo ? (
        <div className="flex flex-wrap gap-2">
          {resumable ? (
            // Dimmed only by its own request: the stop it takes the place of may still wait.
            <FreshButton variant="outline" disabled={action.isPending && action.variables === 'resume'} onClick={() => action.mutate('resume')}>
              ทำต่อ
            </FreshButton>
          ) : null}
          {stoppable ? (
            <Button variant="danger" disabled={action.isPending} onClick={() => action.mutate('interrupt')}>
              หยุด session นี้
            </Button>
          ) : null}
          {undo ? (
            <Link to={`/workspaces/${encodeURIComponent(undo.workspace)}/undo?task=${encodeURIComponent(undo.taskId)}`} className={buttonVariants({ variant: 'outline', className: 'no-underline hover:text-ink' })}>
              ย้อนไฟล์
            </Link>
          ) : null}
        </div>
      ) : null}
      {action.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
          {errorText(action.error)}
        </p>
      ) : null}
    </>
  );
}
