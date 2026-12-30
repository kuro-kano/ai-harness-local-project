import type { SessionDto } from '@harness/shared';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatUsd(value: number): string {
  return usd.format(value);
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

export const formatTime = (ms: number) => time.format(new Date(ms));

/** "18:30" today, "3 ธ.ค. 18:30" before. */
export function formatUpdated(ms: number, now = Date.now()): string {
  const sameDay = new Date(now).toDateString() === new Date(ms).toDateString();
  return sameDay ? formatTime(ms) : `${formatDay(ms)} ${formatTime(ms)}`;
}

/** A running timer: "00:42", "12:05", "1:02:03" after an hour. Never below zero. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mmss = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return h > 0 ? `${h}:${mmss}` : mmss;
}

/** How long something took: "52 วินาที", "3 นาที 05 วินาที". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} วินาที`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s === 0 ? `${m} นาที` : `${m} นาที ${String(s).padStart(2, '0')} วินาที`;
}

export function formatDay(ms: number): string {
  return dayMonth.format(new Date(ms));
}

/** A heading for the things of one day: "วันนี้", "เมื่อวาน", else "17 ธ.ค." */
export function formatDayName(ms: number, now = Date.now()): string {
  const day = new Date(ms).toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === new Date(now).toDateString()) return 'วันนี้';
  return day === yesterday.toDateString() ? 'เมื่อวาน' : formatDay(ms);
}

export function formatBytes(bytes: number | null): string {
  if (bytes == null) return '';
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** What a model is called: app names them (GET /api/models), so no model ID is written here. `useModelLabel()` gives one. */
export type ModelLabel = (id: string) => string;

export const modelLabelFrom =
  (labels: Record<string, string> | undefined): ModelLabel =>
  (id) =>
    labels?.[id] ?? (id.startsWith('ollama:') ? id.slice('ollama:'.length) : id);

/** "main", or the key of a worker. */
export const sessionName = (session: Pick<SessionDto, 'role' | 'key'>) => (session.role === 'main' ? 'main' : (session.key ?? 'worker'));

/** A typed amount: above 0, at most 1,000 like the API. Null when it is not one. */
export function parseUsd(text: string): number | null {
  if (!/^\s*\d+(\.\d*)?\s*$|^\s*\.\d+\s*$/.test(text)) return null;
  const value = Number(text);
  return value > 0 && value <= 1000 ? value : null;
}

/**
 * Roughly how many tokens an English text is: about 4 characters each. Only for the card's
 * "ประมาณ N tokens"; the real count is in the usage of the session that reads it.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** A budget as an input shows it: "1.50", or every digit when there are more than two. */
export function usdInputText(value: number): string {
  const cents = value.toFixed(2);
  return Number(cents) === value ? cents : String(value);
}
