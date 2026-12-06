import { PanelRight } from 'lucide-react';
import { useParams } from 'react-router';
import type { TaskDetail } from '@harness/shared';
import { Composer } from '@/components/composer.tsx';
import { DetailsPanel } from '@/components/details-panel.tsx';
import { EmptyState } from '@/components/empty-state.tsx';
import { PLANNER_NODE, SessionLine } from '@/components/session-line.tsx';
import { ApiRequestError } from '@/lib/api.ts';
import { formatUsd } from '@/lib/format.ts';
import { useTask } from '@/lib/queries.ts';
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
  return <TaskView detail={task.data} />;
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
  const selectedSession = detail.sessions.find((s) => s.id === selected);
  const target = selected === PLANNER_NODE ? 'Planner' : selectedSession?.role === 'main' ? 'main' : (selectedSession?.key ?? 'main');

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
            <div className="text-small text-muted">ใช้ไป เทียบราคา API</div>
            <div className="whitespace-nowrap tabular-nums">
              <strong className="text-body">{formatUsd(detail.costUsd)}</strong>{' '}
              <span className="text-muted">จาก {formatUsd(detail.task.budgetCapUsd)}</span>
            </div>
          </div>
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
        <div className="box-border flex max-w-[880px] min-w-0 flex-[999_1_520px] flex-col gap-5 px-8 py-6">
          <section aria-label="Transcript" className="flex flex-1 flex-col gap-3">
            <EmptyState title="ยังไม่มีข้อความ">
              ข้อความ, tool call และ report ของ session ที่เลือกจะ stream ขึ้นที่นี่แบบ real-time เมื่อ session เริ่มทำงาน (Phase 1)
            </EmptyState>
          </section>
          <Composer target={target} />
        </div>
        {detailsOpen ? <DetailsPanel detail={detail} selected={selected} /> : null}
      </div>
    </>
  );
}
