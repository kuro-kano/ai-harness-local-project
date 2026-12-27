import { Square } from 'lucide-react';
import { useMemo } from 'react';
import { useParams } from 'react-router';
import type { TaskDetail } from '@harness/shared';
import { CardTray } from '@/components/cards/card-tray.tsx';
import { Composer, PlannerComposer } from '@/components/composer.tsx';
import { EmptyState } from '@/components/empty-state.tsx';
import { FreshButton } from '@/components/fresh-button.tsx';
import { PlannerPanel } from '@/components/planner-panel.tsx';
import { PlannerStrip } from '@/components/planner-strip.tsx';
import { TaskSessionsContext } from '@/components/report-row.tsx';
import type { TaskSessions } from '@/components/report-row.tsx';
import { PLANNER_NODE, SessionLine } from '@/components/session-line.tsx';
import { SessionStrip } from '@/components/session-strip.tsx';
import { TranscriptView } from '@/components/transcript.tsx';
import { Button } from '@/components/ui/button.tsx';
import { ApiRequestError } from '@/lib/api.ts';
import { errorText } from '@/lib/error-text.ts';
import { formatUsd, sessionName } from '@/lib/format.ts';
import { usePlanEdits } from '@/lib/plan-edits.ts';
import { usePlanHistory } from '@/lib/plan-history.ts';
import { useTask, useTaskAction, useUsage } from '@/lib/queries.ts';
import { canStop } from '@/lib/session-actions.ts';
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
  const picked = useUi((s) => s.selectedSession[detail.task.id]);
  const selectSession = useUi((s) => s.selectSession);
  const selected = picked && (picked === PLANNER_NODE || detail.sessions.some((s) => s.id === picked)) ? picked : defaultSelection(detail);
  const session = detail.sessions.find((s) => s.id === selected);
  const open = useTranscript(session?.id);
  const taskSessions = useMemo(
    (): TaskSessions => ({
      byKey: new Map(detail.sessions.flatMap((s) => (s.role === 'worker' && s.key ? [[s.key, s] as const] : []))),
      open: (id) => selectSession(detail.task.id, id),
    }),
    [detail.sessions, detail.task.id, selectSession],
  );
  // A Plan delta card has no call that waits for it: spawn_worker has answered.
  const waitingCalls = useMemo(
    () => new Set(detail.pendingApprovals.flatMap((c) => (c.kind === 'tool' || c.kind === 'question' ? [c.request.toolUseId] : []))),
    [detail.pendingApprovals],
  );
  const liveConnected = useUi((s) => s.liveConnected);
  const billed = useUsage().data?.authMode === 'api_key';
  const action = useTaskAction(detail.task.id);
  const active = detail.sessions.some(canStop);
  const planning = detail.task.status === 'planning';
  // The card's edits of the plan that waits; the composer waits for them too before a revise.
  const edits = usePlanEdits(detail.task.id, detail.plans.find((p) => p.status === 'proposed'));
  // Picked in the Planner's ⋯, shown in its panel.
  const history = usePlanHistory(detail);
  // Stop task also stops a draft. Closing needs the planning to be over (DESIGN.md "หัวงาน").
  const stoppable = active || detail.planner.state === 'drafting';
  const closable = !planning && detail.task.status !== 'done' && detail.task.status !== 'cancelled';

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
          {stoppable ? (
            <Button variant="outline" className="border-ink" disabled={action.isPending} onClick={() => action.mutate('stop')}>
              <Square aria-hidden="true" className="size-3.5 fill-current" />
              หยุดงาน
            </Button>
          ) : closable ? (
            // Dimmed only by its own request: the stop it takes the place of may still wait.
            <FreshButton variant="outline" disabled={action.isPending && action.variables === 'done'} onClick={() => action.mutate('done')}>
              ปิดงาน
            </FreshButton>
          ) : null}
        </div>
      </header>

      <SessionLine detail={detail} selected={selected} onSelect={(id) => selectSession(detail.task.id, id)} />

      <div className="box-border flex min-w-0 flex-1 flex-col gap-5 px-8 pt-6">
        {session ? (
          <TaskSessionsContext value={taskSessions}>
            <TranscriptView open={open} session={session} name={sessionName(session)} waitingCalls={waitingCalls} />
          </TaskSessionsContext>
        ) : (
          <PlannerPanel detail={detail} edits={edits} history={history} onApproved={(sessionId) => selectSession(detail.task.id, sessionId)} />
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
          {session ? (
            <div key={session.id} className="flex flex-col">
              <SessionStrip
                session={session}
                transcript={open.transcript}
                asks={detail.pendingApprovals.some((c) => c.sessionId === session.id && (c.kind === 'tool' || c.kind === 'question'))}
                undo={detail.task.workspace && { workspace: detail.task.workspace.name, taskId: detail.task.id }}
              />
              <Composer session={session} />
            </div>
          ) : detail.planner.state !== 'skipped' ? (
            <div className="flex flex-col">
              <PlannerStrip detail={detail} history={history} />
              {/* While planning the composer talks to the Planner. Its text survives a new plan. */}
              {planning ? <PlannerComposer key={PLANNER_NODE} detail={detail} edits={edits} /> : null}
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
