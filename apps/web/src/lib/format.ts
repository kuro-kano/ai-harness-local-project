const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatUsd(value: number): string {
  return usd.format(value);
}

/** utilization from the SDK: a fraction (0.38) or a percentage (38); both read as 38%. */
export function toPercent(utilization: number | null | undefined): number | null {
  if (utilization == null || !Number.isFinite(utilization)) return null;
  const pct = utilization <= 1 ? utilization * 100 : utilization;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

const time = new Intl.DateTimeFormat('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
const weekdayTime = new Intl.DateTimeFormat('th-TH', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const dayMonth = new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short' });

/** "18:30" today, "พฤ. 09:00" within a week, else "3 ธ.ค." */
export function formatReset(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  if (sameDay) return time.format(d);
  if (ms - now < 7 * 24 * 3600 * 1000) return weekdayTime.format(d);
  return dayMonth.format(d);
}

export function formatDay(ms: number): string {
  return dayMonth.format(new Date(ms));
}

export function formatBytes(bytes: number | null): string {
  if (bytes == null) return '';
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

const MODEL_LABELS: Record<string, string> = {
  'claude-opus-5-5': 'Opus 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-haiku-5-5': 'Haiku 5.5',
};

export function modelLabel(id: string): string {
  return MODEL_LABELS[id] ?? (id.startsWith('ollama:') ? id.slice('ollama:'.length) : id);
}
