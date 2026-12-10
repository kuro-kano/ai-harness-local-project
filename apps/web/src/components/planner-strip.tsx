import { Ellipsis } from 'lucide-react';
import { plannerLamp } from '@harness/shared';
import type { TaskDetail } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { formatClock, formatDuration, formatUpdated, formatUsd, modelLabel } from '@/lib/format.ts';
import { useTaskAction, useUsage } from '@/lib/queries.ts';
import { useNow } from '@/lib/use-now.ts';
import { Lamp } from './lamp.tsx';
import { plannerText } from './session-line.tsx';
import { Button } from './ui/button.tsx';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.tsx';

/**
 * The status strip while the Planner is selected (DESIGN.md "แถบสถานะ"): its model and effort,
 * and in ⋯ the latest draft and what the Planner cost. Plan history joins the popover in step 8.
 */
export function PlannerStrip({ detail }: { detail: TaskDetail }) {
  const { planner } = detail;
  const parts = ['Planner', planner.model ? modelLabel(planner.model) : null, planner.effort].filter(Boolean);
  return (
    <div role="group" aria-label="สถานะของ Planner" className="flex min-w-0 items-center justify-end gap-2 text-small text-muted">
      <Lamp small lamp={plannerLamp(planner.state)} />
      <span className="sr-only">{plannerText(detail)}</span>
      <span className="min-w-0 truncate tabular-nums">{parts.join(' · ')}</span>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="รายละเอียดของ Planner">
            <Ellipsis aria-hidden="true" className="size-5" strokeWidth={1.75} />
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="end" aria-label="รายละเอียดของ Planner" className="flex flex-col gap-5">
          <PlannerDetails detail={detail} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

function PlannerDetails({ detail }: { detail: TaskDetail }) {
  const { planner, plans } = detail;
  const now = useNow(1000);
  const action = useTaskAction(detail.task.id);
  const billed = useUsage().data?.authMode === 'api_key';
  const drafting = planner.state === 'drafting';
  // Newest first: the latest version that came from a draft.
  const drafted = plans.find((p) => p.durationMs !== null);
  let last = '—';
  if (drafting && planner.startedAt !== null) last = `กำลังร่าง ${formatClock(now - planner.startedAt)}`;
  else if (drafted) last = `v${drafted.version} เมื่อ ${formatUpdated(drafted.createdAt, now)} ใช้เวลา ${formatDuration(drafted.durationMs ?? 0)}`;
  else if (planner.startedAt !== null) last = `เริ่มเมื่อ ${formatUpdated(planner.startedAt, now)} ยังไม่ได้แผน`;

  return (
    <>
      <section className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2.5">
          <Lamp lamp={plannerLamp(planner.state)} />
          <h2 className="m-0 text-card leading-[1.3] font-semibold">Planner</h2>
          <span className="ml-auto text-small text-muted">{plannerText(detail)}</span>
        </div>
        <p className="m-0">
          {planner.model ? modelLabel(planner.model) : '—'} · effort {planner.effort}
        </p>
      </section>

      <dl className="m-0 flex flex-col gap-1 text-small">
        <div className="flex justify-between gap-4">
          <dt>ร่างล่าสุด</dt>
          <dd className="m-0 text-right text-muted tabular-nums">{last}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt>{billed ? 'ค่าใช้จ่ายของ Planner' : 'ค่าใช้จ่ายของ Planner เทียบราคา API'}</dt>
          <dd className="m-0 text-muted tabular-nums">{formatUsd(planner.costUsd)}</dd>
        </div>
      </dl>

      {drafting ? (
        <div>
          <Button variant="danger" disabled={action.isPending} onClick={() => action.mutate('stop')}>
            หยุดร่าง
          </Button>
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
