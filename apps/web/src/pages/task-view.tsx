import { PanelRight, Square } from 'lucide-react';
import { useMemo } from 'react';
import { useParams } from 'react-router';
import { ACTIVE_STATUSES } from '@harness/shared';
import type { TaskDetail } from '@harness/shared';
import { CardTray } from '@/components/cards/card-tray.tsx';
import { Composer } from '@/components/composer.tsx';
import { DetailsPanel } from '@/components/details-panel.tsx';
import { EmptyState } from '@/components/empty-state.tsx';
import { PLANNER_NODE, SessionLine } from '@/components/session-line.tsx';
import { TranscriptView } from '@/components/transcript.tsx';
import { Button } from '@/components/ui/button.tsx';
import { ApiRequestError } from '@/lib/api.ts';
import { errorText } from '@/lib/error-text.ts';
import { formatUsd, sessionName } from '@/lib/format.ts';
import { useTask, useTaskAction, useUsage } from '@/lib/queries.ts';
import { useTranscript } from '@/stores/transcripts.ts';
import { useUi } from '@/stores/ui.ts';

export function TaskViewPage() {
  const { taskId = '' } = useParams();
  const task = useTask(taskId);

  if (task.isPending) return <p className="px-8 py-6 text-muted">กำลังโหลดงาน…</p>;
  if (task.isError) {
    const notFound = task.error instanceof ApiRequestError && task.error.status === 404;
    return (
      <div className="px-8 py-6">
        <EmptyState title={notFound ? 'ไม่พบงานนี้' : 'โหลดงานไม่ได้'}>{notFound ? 'งานอาจถูกลบไปแล้ว เลือกงานอื่นจาก rail ซ้าย' : task.error.message}</EmptyState>
      </div>
    );
  }
  return <TaskView key={taskId} detail={task.data} />;
}

/** Default selection: main once it exists, else the Planner. */
function defaultSelection(detail: TaskDetail): string {
  if (detail.task.status === 'planning') return PLANNER_NODE;
  return detail.sessions.find((s) => s.role === 'main')?.id ?? PLANNER_NODE;
}

export function TaskView({ detail }: { detail: TaskDetail }) {
  const detailsOpen = useUi((s) => s.detailsOpen);
  const toggleDetails = useUi((s) => s.toggleDetails);
  const picked = useUi((s) => s.selectedSession[detail.task.id]);
  const selectSession = useUi((s) => s.selectSession);
  const selected = picked && (picked === PLANNER_NODE || detail.sessions.some((s) => s.id === picked)) ? picked : defaultSelection(detail);
  const session = detail.sessions.find((s) => s.id === selected);
  const open = useTranscript(session?.id);
  const waitingCalls = useMemo(() => new Set(detail.pendingApprovals.flatMap((c) => (c.kind === 'budget' ? [] : [c.request.toolUseId]))), [detail.pendingApprovals]);
  const liveConnected = useUi((s) => s.liveConnected);
  const billed = useUsage().data?.authMode === 'api_key';
  const action = useTaskAction(detail.task.id);
  const active = detail.sessions.some((s) => ACTIVE_STATUSES.includes(s.status));

  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-4 px-8 pt-6 pb-4">
        <div className="min-w-0 flex-[1_1_420px]">
          <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">{detail.task.title}</h1>
          <p className="mt-1.5 mb-0 line-clamp-2 max-w-[72ch] text-muted">{detail.task.request}</p>
          <p className="mt-1 mb-0 text-small text-muted">workspace {detail.task.workspace?.name ?? '—'}</p>
        </div>
        <div className="flex items-center gap-3">
          <div className="text-right leading-[1.35]">
            <div className="text-small text-muted">{billed ? 'ใช้ไป' : 'ใช้ไป เทียบราคา API'}</div>
            <div className="whitespace-nowrap tabular-nums">
              <strong className="text-body">{formatUsd(detail.costUsd)}</strong>{' '}
              <span className="text-muted">จาก {formatUsd(detail.task.budgetCapUsd)}</span>
            </div>
          </div>
          {active ? (
            <Button variant="outline" className="border-ink" disabled={action.isPending} onClick={() => action.mutate('stop')}>
              <Square aria-hidden="true" className="size-3.5 fill-current" />
              หยุดงาน
            </Button>
          ) : detail.task.status !== 'done' ? (
            <Button variant="outline" disabled={action.isPending} onClick={() => action.mutate('done')}>
              ปิดงาน
            </Button>
          ) : null}
          <button
            type="button"
            aria-label={detailsOpen ? 'ซ่อนแผงรายละเอียด' : 'แสดงแผงรายละเอียด'}
            aria-pressed={detailsOpen}
            onClick={toggleDetails}
            className="grid size-11 cursor-pointer place-items-center rounded-[8px] border border-line bg-surface"
          >
            <PanelRight aria-hidden="true" className="size-5" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      <SessionLine detail={detail} selected={selected} onSelect={(id) => selectSession(detail.task.id, id)} />

      <div className="flex flex-1 flex-wrap items-stretch">
        <div className="box-border flex max-w-[880px] min-w-0 flex-[999_1_520px] flex-col gap-5 px-8 pt-6">
          {session ? (
            <TranscriptView open={open} session={session} name={sessionName(session)} waitingCalls={waitingCalls} />
          ) : (
            <section aria-label="Planner" className="flex-1">
              <EmptyState title="งานนี้ข้าม Planner">ส่งคำขอตรงถึง agent ที่เลือก กด main ในแถวด้านบนเพื่อดู transcript</EmptyState>
            </section>
          )}
          <div className="sticky bottom-0 mt-auto flex flex-col gap-3 bg-surface pt-3 pb-6">
            {liveConnected === false ? (
              <p role="status" className="m-0 text-small text-muted">
                การเชื่อมต่อสดหลุด กำลังต่อใหม่ ข้อความที่ขาดจะโหลดให้เอง
              </p>
            ) : null}
            {action.isError ? (
              <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
                {errorText(action.error)}
              </p>
            ) : null}
            <CardTray detail={detail} />
            {session ? <Composer key={session.id} session={session} /> : null}
          </div>
        </div>
        {detailsOpen ? <DetailsPanel detail={detail} selected={selected} transcript={open.transcript} /> : null}
      </div>
    </>
  );
}
