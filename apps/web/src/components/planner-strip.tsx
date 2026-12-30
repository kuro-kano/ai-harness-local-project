import { Ellipsis } from 'lucide-react';
import { useState } from 'react';
import { plannerLamp } from '@harness/shared';
import type { PlanVersionDto, TaskDetail } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { formatClock, formatDuration, formatUpdated, formatUsd } from '@/lib/format.ts';
import { mostlyCached, versionText } from '@/lib/plan-history.ts';
import type { PlanHistory } from '@/lib/plan-history.ts';
import { useModelLabel, useTaskAction, useUsage } from '@/lib/queries.ts';
import { useNow } from '@/lib/use-now.ts';
import { Lamp } from './lamp.tsx';
import { plannerText } from './session-line.tsx';
import { Button } from './ui/button.tsx';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.tsx';

/**
 * The status strip while the Planner is selected (DESIGN.md "แถบสถานะ"): its model and effort,
 * and in ⋯ the latest draft, what the Planner cost and every version of the plan.
 */
export function PlannerStrip({ detail, history }: { detail: TaskDetail; history: PlanHistory }) {
  const modelLabel = useModelLabel();
  const { planner } = detail;
  const [open, setOpen] = useState(false);
  const show = (planId: string) => {
    history.show(planId);
    setOpen(false);
  };
  const parts = ['Planner', planner.model ? modelLabel(planner.model) : null, planner.effort].filter(Boolean);
  return (
    <div role="group" aria-label="สถานะของ Planner" className="flex min-w-0 items-center justify-end gap-2 text-small text-muted">
      <Lamp small lamp={plannerLamp(planner.state)} />
      <span className="sr-only">{plannerText(detail)}</span>
      <span className="min-w-0 truncate tabular-nums">{parts.join(' · ')}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="รายละเอียดของ Planner">
            <Ellipsis aria-hidden="true" className="size-5" strokeWidth={1.75} />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          aria-label="รายละเอียดของ Planner"
          className="flex flex-col gap-5"
          // The focus goes back to ⋯ unless the version that was picked has taken it.
          onCloseAutoFocus={(e) => {
            if (document.activeElement !== document.body) e.preventDefault();
          }}
        >
          <PlannerDetails detail={detail} shownId={history.older?.id ?? detail.plans[0]?.id} onShow={show} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

function PlannerDetails({ detail, shownId, onShow }: { detail: TaskDetail; shownId: string | undefined; onShow: (planId: string) => void }) {
  const modelLabel = useModelLabel();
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
          {planner.model ? modelLabel(planner.model) : '—'} {planner.effort ? `· effort ${planner.effort}` : null}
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

      {plans.length > 0 ? <PlanVersions plans={plans} shownId={shownId} now={now} onShow={onShow} /> : null}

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

/**
 * Every version, newest first (DESIGN.md "ประวัติแผน"): when, what it cost and what it is about.
 * The one the panel shows is text; the others are buttons that show them.
 */
function PlanVersions({ plans, shownId, now, onShow }: { plans: PlanVersionDto[]; shownId: string | undefined; now: number; onShow: (planId: string) => void }) {
  const [current] = plans;
  return (
    <section className="flex flex-col gap-1">
      <h3 className="m-0 text-ui font-semibold">ประวัติแผน</h3>
      <ol aria-label="ประวัติแผน" className="m-0 flex list-none flex-col gap-1 p-0 text-small">
        {plans.map((version) => {
          const { id, createdAt, costUsd, cacheHitRate } = version;
          const shown = id === shownId;
          const row = (
            <>
              <span className="w-7 flex-none font-semibold tabular-nums">v{version.version}</span>
              <span className="min-w-0">
                <span className="line-clamp-2 [overflow-wrap:anywhere]">{versionText(version)}</span>
                <span className="block text-muted tabular-nums">
                  {[formatUpdated(createdAt, now), ...(costUsd !== null ? [formatUsd(costUsd)] : [])].join(' · ')}
                  {mostlyCached(cacheHitRate) ? (
                    <>
                      {' · '}
                      <span title={`อ่านจาก cache ${Math.round(cacheHitRate * 100)}%`}>ส่วนใหญ่อ่านจาก cache</span>
                    </>
                  ) : null}
                  {shown ? null : ` · ${version === current ? 'กดเพื่อกลับไปแผนนี้' : `กดเพื่อเทียบ diff กับ v${current?.version}`}`}
                </span>
              </span>
            </>
          );
          return (
            <li key={id} aria-current={shown ? 'true' : undefined}>
              {shown ? (
                <div className="flex gap-3 py-1.5">{row}</div>
              ) : (
                <button
                  type="button"
                  onClick={() => onShow(id)}
                  className="-mx-2 flex min-h-11 w-[calc(100%+1rem)] cursor-pointer gap-3 rounded-[8px] border-0 bg-transparent px-2 py-1.5 text-left text-ink hover:bg-sunken"
                >
                  {row}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
