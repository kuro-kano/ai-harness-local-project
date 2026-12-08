import { cn } from '@/lib/utils.ts';

/** A thin bar: ink on the line colour (status colours never go on charts). */
export function Meter({
  label,
  value,
  valueText,
  dim = false,
  className,
}: {
  label: string;
  /** 0 to 100; null draws an empty track. */
  value: number | null;
  valueText?: string;
  /** For a value that may be out of date. */
  dim?: boolean;
  className?: string;
}) {
  const pct = value == null ? 0 : Math.max(0, Math.min(100, value));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value == null ? undefined : Math.round(pct)}
      aria-valuetext={valueText}
      className={cn('mt-1.5 h-1.5 overflow-hidden rounded-[3px] bg-line', className)}
    >
      <div className={cn('h-full rounded-[3px]', dim ? 'bg-muted' : 'bg-ink')} style={{ width: `${pct}%` }} />
    </div>
  );
}
