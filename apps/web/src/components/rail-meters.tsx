import { RefreshCw } from 'lucide-react';
import { toPercent } from '@harness/shared';
import type { UsageSummary } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { formatReset, formatUpdated, formatUsd } from '@/lib/format.ts';
import { useRefreshLimits, useUsage } from '@/lib/queries.ts';
import { useNow } from '@/lib/use-now.ts';
import { cn } from '@/lib/utils.ts';
import { Button } from './ui/button.tsx';
import { Meter } from './meter.tsx';

const WINDOW_LABELS = {
  five_hour: { label: 'Limit 5 ชม.', aria: 'Limit 5 ชั่วโมงที่ใช้ไป' },
  seven_day: { label: 'สัปดาห์นี้', aria: 'Limit รายสัปดาห์ที่ใช้ไป' },
} as const;
const WINDOWS = ['five_hour', 'seven_day'] as const;

/** The limits also move with use outside the harness, so older numbers are dimmed. */
const STALE_MS = 15 * 60_000;

/**
 * Meters by auth mode (DESIGN.md): subscription shows the 5-hour and weekly plan limits;
 * API key shows today's cost against the daily budget.
 */
export function RailMeters() {
  const usage = useUsage();
  if (!usage.data) return null;
  return usage.data.authMode === 'subscription' ? <PlanLimitMeters usage={usage.data} /> : <DailyCostMeter usage={usage.data} />;
}

function PlanLimitMeters({ usage }: { usage: UsageSummary }) {
  const now = useNow();
  const times = usage.planLimits.filter((l) => WINDOWS.some((w) => w === l.window)).map((l) => l.updatedAt);
  const updatedAt = times.length > 0 ? Math.max(...times) : null;
  const stale = updatedAt !== null && now - updatedAt > STALE_MS;
  return (
    <div className={cn('flex flex-col gap-2.5', stale && 'text-muted')} data-stale={stale}>
      {WINDOWS.map((window) => {
        const row = usage.planLimits.find((l) => l.window === window);
        const pct = toPercent(row?.utilization);
        const { label, aria } = WINDOW_LABELS[window];
        const valueText = pct == null ? 'ยังไม่มีข้อมูล' : `${pct}%`;
        return (
          <div key={window}>
            <div className="flex justify-between gap-2 text-small">
              <span>{label}</span>
              <span className="tabular-nums">
                {pct == null ? (
                  <span className="text-muted">รู้หลัง session แรก</span>
                ) : (
                  <>
                    <strong>{pct}%</strong>
                    {row?.resetsAt ? ` รีเซ็ต ${formatReset(row.resetsAt)}` : null}
                  </>
                )}
              </span>
            </div>
            <Meter label={aria} value={pct} valueText={valueText} dim={stale} />
          </div>
        );
      })}
      <LimitRefresh updatedAt={updatedAt} now={now} />
    </div>
  );
}

function LimitRefresh({ updatedAt, now }: { updatedAt: number | null; now: number }) {
  const refresh = useRefreshLimits();
  // A session may have brought newer numbers since the attempt failed.
  const failed = refresh.error && (updatedAt === null || updatedAt < refresh.submittedAt) ? refresh.error : null;
  return (
    <div>
      <div className="flex items-center justify-between gap-2 text-small">
        <span className="tabular-nums">{updatedAt === null ? 'ยังไม่มีข้อมูล' : `อัปเดตล่าสุด ${formatUpdated(updatedAt, now)}`}</span>
        <Button
          variant="ghost"
          size="icon"
          className="-my-1 size-7 hover:bg-track"
          aria-label="ดึง limit ล่าสุด"
          title="ดึงตัวเลขล่าสุด ใช้ limit ของ plan เล็กน้อย"
          aria-busy={refresh.isPending}
          // Not `disabled`, which would take the keyboard focus away.
          aria-disabled={refresh.isPending}
          onClick={() => {
            if (!refresh.isPending) refresh.mutate();
          }}
        >
          <RefreshCw aria-hidden="true" className={cn('size-3.5', refresh.isPending && 'animate-spin')} />
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="mt-1 text-small text-err" title={failed.message}>
          {errorText(failed)}
        </p>
      ) : null}
    </div>
  );
}

function DailyCostMeter({ usage }: { usage: UsageSummary }) {
  const { costUsd, capUsd } = usage.today;
  const pct = capUsd > 0 ? (costUsd / capUsd) * 100 : 0;
  return (
    <div>
      <div className="flex justify-between gap-2 text-small">
        <span>วันนี้</span>
        <span className="tabular-nums">
          <strong>{formatUsd(costUsd)}</strong> จาก {formatUsd(capUsd)}
        </span>
      </div>
      <Meter label="ค่าใช้จ่ายวันนี้เทียบ budget ต่อวัน" value={pct} valueText={`${formatUsd(costUsd)} จาก ${formatUsd(capUsd)}`} />
    </div>
  );
}
