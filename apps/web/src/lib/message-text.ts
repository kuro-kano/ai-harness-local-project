import type { FromMain, FromWorker, PlanDeltaResult } from '@harness/shared';

/** What the messages that the user did not type are called, in the transcript and on the undo screen. */

/** A message that app sent by itself. The agent reads it in English. */
/**
 * App's word to main about the user's answer to a Plan delta card, as one line (DESIGN.md "Plan delta card",
 * decision 8), or about a card that Stop task or Done took back (decision 6).
 */
export function approvalText({ key, agent, outcome, planned, reason, held }: PlanDeltaResult): string {
  if (outcome === 'withdrawn') return `ถอนคำขอ ${key} ${agent} แล้ว ${key} ยังไม่เริ่ม`;
  // A "รอฉันกด" worker in the words of its card's buttons. Decisions from before `planned` keep the old words.
  if (outcome === 'approved') return planned ? `คุณกดเริ่ม ${key} ${agent} แล้ว` : `คุณอนุมัติ ${key} ${agent} แล้ว`;
  // The workers that wait for it, which do not start now (decision 4).
  const waiting = held && held.length > 0 ? ` (${held.join(', ')} ที่รอ ${key} จึงยังไม่เริ่ม)` : '';
  return `${planned ? 'คุณไม่ให้เริ่ม' : 'คุณไม่อนุมัติ'} ${key} ${agent}${reason ? `: ${reason}` : ''}${waiting}`;
}

export function harnessText(text: string): string {
  if (text.startsWith('Budget raised')) return 'เพิ่ม budget แล้ว ให้ทำต่อ';
  if (text.startsWith('The plan usage limit has reset')) return 'limit ของ plan reset แล้ว ให้ทำต่อ';
  if (text.endsWith('was waiting for approval and did not run.')) return 'ให้ทำต่อจากที่ค้างไว้ คำสั่งที่รออนุมัติไม่ได้รัน';
  if (text.startsWith('The session was interrupted')) return 'ให้ทำต่อจากที่ค้างไว้';
  if (text.startsWith('Your turn ended without a report.')) return 'เตือนให้ส่ง report';
  if (text.startsWith('Workers on hold:')) return `${[...text.matchAll(/^- ([\w-]+):/gmu)].map(([, key]) => key).join(', ')} ยังไม่เริ่ม เพราะ worker ที่มันรออยู่ส่ง report blocked`;
  return text;
}

/** The prompt of an approved plan, main's first message. */
export const planPromptText = (version: number | undefined) => `prompt จากแผน v${version}`;

const FROM_MAIN: Record<FromMain, string> = { brief: 'brief จาก main', instruction: 'ข้อความจาก main', answer: 'คำตอบจาก main' };
/** What main said to a worker. */
export const fromMainText = (type: FromMain | undefined) => FROM_MAIN[type ?? 'instruction'];
/** What workers said to main, one message for all that waited. */
export const fromWorkersText = (from: readonly FromWorker[] | undefined) => (from ?? []).map(({ type, key }) => `${type === 'report' ? 'report ' : 'คำถาม'}จาก ${key}`).join(', ');
