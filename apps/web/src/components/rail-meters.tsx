import { toPercent } from '@harness/shared';
import type { UsageSummary } from '@harness/shared';
import { formatReset, formatUsd } from '@/lib/format.ts';
import { useUsage } from '@/lib/queries.ts';
import { Meter } from './meter.tsx';

const WINDOW_LABELS = {
  five_hour: { label: 'Limit 5 ชม.', aria: 'Limit 5 ชั่วโมงที่ใช้ไป' },
  seven_day: { label: 'สัปดาห์นี้', aria: 'Limit รายสัปดาห์ที่ใช้ไป' },
} as const;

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
  return (
    <>
      {(['five_hour', 'seven_day'] as const).map((window) => {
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
            <Meter label={aria} value={pct} valueText={valueText} />
          </div>
        );
      })}
    </>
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
