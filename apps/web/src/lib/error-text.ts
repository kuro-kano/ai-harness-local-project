import type { BudgetReason, NoPlanReason, PlannerError, PlannerErrorReason, SessionErrorCode } from '@harness/shared';
import { ApiRequestError } from './api.ts';

const TEXT: Record<string, string> = {
  network_error: 'ต่อ Harness ไม่ได้ ลองใหม่อีกครั้ง',
  runner_offline: 'runner ไม่ได้เชื่อมต่อ ดู log ด้วย docker compose logs runner แล้วลองใหม่',
  limits_auth_failed: 'ดึงไม่สำเร็จ Claude ไม่รับ token แก้ใน .env แล้ว restart',
  limits_unavailable: 'ดึงตัวเลขล่าสุดไม่สำเร็จ ลองใหม่อีกครั้ง',
  api_key_missing: 'โหมด API key ต้องมี ANTHROPIC_API_KEY ใน .env จากนั้น restart',
  approval_expired: 'การ์ดนี้หมดอายุแล้ว คำสั่งไม่ได้รัน',
  approval_already_decided: 'การ์ดนี้ตอบไปแล้ว',
  approval_not_found: 'ไม่พบการ์ดนี้แล้ว',
  always_not_allowed: 'คำสั่งนี้อนุญาตได้ทีละครั้งเท่านั้น',
  budget_add_not_allowed: 'เพิ่ม budget ต่อวันได้ใน Settings เท่านั้น',
  nothing_to_resume: 'session นี้ไม่มีอะไรให้ทำต่อ',
  session_not_running: 'session นี้หยุดอยู่แล้ว',
  turn_unclear: 'session นี้ยังไม่บอกว่าจบ turn ก่อนแล้ว กดหยุดก่อน แล้วส่งใหม่',
  task_active: 'หยุดงานก่อนแล้วจึงปิดงานได้',
  task_planning: 'งานยังอยู่ระหว่างวางแผน ยกเลิกหรือยืนยันแผนก่อน',
  task_cancelled: 'งานนี้ยกเลิกแล้ว ปิดงานไม่ได้',
  workspace_not_found: 'ไม่พบ workspace นี้',
  workspace_folder_missing: 'โฟลเดอร์ของ workspace นี้หายไปจาก ~/harness/workspaces/',
  workspace_busy: 'มี session ที่แก้ไฟล์ได้กำลังทำงานใน workspace นี้ หยุดหรือรอให้เสร็จก่อน แล้วย้อนอีกครั้ง',
  snapshot_not_found: 'ไม่มีจุดย้อนนี้แล้ว ระบบเก็บ 50 จุดล่าสุดของแต่ละ workspace',
  snapshot_timeout: 'อ่านไฟล์ไม่เสร็จใน 30 วินาที ไฟล์ยังเหมือนเดิม ลองใหม่อีกครั้ง',
  planner_busy: 'Planner กำลังร่างอยู่ หยุดร่างก่อนแล้วลองอีกครั้ง',
  plan_proposed: 'แผนเพิ่งมาถึง ข้อความยังอยู่ในช่องพิมพ์ กดส่งอีกครั้งเพื่อแก้แผนนี้',
  plan_superseded: 'มีแผน version ใหม่กว่าแล้ว ดูแผนนี้ก่อนแล้วลองอีกครั้ง',
  plan_invalid: 'แผนนี้ยังไม่ผ่านการตรวจ แก้ตามรายการนี้แล้วยืนยันอีกครั้ง',
  nothing_to_retry: 'ไม่มีร่างที่ต้องลองใหม่',
  not_planning: 'งานนี้ไม่ได้วางแผนอยู่แล้ว',
  planner_skipped: 'งานนี้ข้าม Planner',
  auto_accept_unavailable: 'session ที่ใช้ Ollama เปิดอนุมัติอัตโนมัติไม่ได้ เพราะตัวตรวจคำสั่งมีเฉพาะ model ของ Claude',
  auto_accept_refused: 'Claude Code เปิดอนุมัติอัตโนมัติให้ model นี้ไม่ได้ session ยังถามคุณเหมือนเดิม',
  auto_accept_no_mode: 'model นี้ไม่มีตัวตรวจคำสั่งที่อนุมัติอัตโนมัติต้องใช้ session ยังถามคุณเหมือนเดิม',
  fable_off: 'Fable ปิดอยู่ เพราะอาจใช้ paid credit เปิด "plan ของฉันรวม Fable" ใน Settings ก่อน',
  fable_used_up: 'ใช้ส่วนของ Fable ใน plan หมดแล้ว ข้อความถัดไปอาจเสียเงิน รอ limit รีเซ็ตแล้วลองใหม่',
  model_unavailable: 'model ที่เลือกใช้ไม่ได้ เพราะไม่อยู่ในรายการหรือ login ของคุณไม่มี เลือก model อื่น',
  models_unknown: 'ยังไม่รู้ว่า model นี้คือรุ่นไหน เพราะ Claude Code ยังไม่ส่งรายการ model มา ลองใหม่อีกครั้ง',
  model_changed: 'รายการ model เพิ่งเปลี่ยน ดู model และ effort บนการ์ดอีกครั้ง แล้วกดใหม่',
  model_not_found: 'login ของคุณไม่มี model นี้ ตรวจ ID แล้วลองใหม่',
  invalid_model: 'ID ของ model Claude ขึ้นต้นด้วย claude- และมีแค่ตัวพิมพ์เล็ก ตัวเลข จุด และขีด',
  model_check_failed: 'ตรวจ ID นี้ไม่ได้ตอนนี้ จึงยังไม่เพิ่ม ลองใหม่อีกครั้ง',
  model_switch_unavailable: 'session เปลี่ยนได้เฉพาะจาก model ของ Claude ไป model ของ Claude ถ้าจะใช้ model ใน Ollama ให้เริ่ม session ใหม่',
  model_refused: 'Claude Code ไม่รับ model ที่เลือกไว้ session ยังอยู่บน model เดิม ลองใหม่อีกครั้ง หรือเลือก model อื่น',
  command_refused: 'ข้อความนี้ขึ้นต้นด้วยคำสั่งของ Claude Code ที่เปลี่ยน model, effort, ความเร็ว หรือค่าใช้จ่ายได้ หรือเขียน token ของคุณลงไฟล์ Harness จึงไม่ส่งให้ ถ้าไม่ได้ตั้งใจให้เป็นคำสั่ง ให้ขึ้นต้นด้วยคำอื่น',
  model_not_added: 'ลบได้เฉพาะ ID ที่คุณเพิ่มเอง',
  model_not_listed: 'model นี้ไม่อยู่ในรายการแล้ว กดรีเฟรชรายการแล้วดูอีกครั้ง',
  no_main_agent: 'ตอนนี้ไม่มี agent ที่เริ่มเป็น main ได้ Planner จึงทำแผนไม่ได้ แก้ตามรายการนี้แล้วลองใหม่',
  model_in_use: 'ลบไม่ได้ เพราะยังมี agent หรือ setting ใช้อยู่',
  models_unavailable: 'อ่านรายการจาก Claude Code ไม่ได้ รายการเดิมยังใช้ได้ ลองใหม่อีกครั้ง',
  auto_accept_failed: 'เปลี่ยนไม่สำเร็จ ลองใหม่อีกครั้ง',
};

/** Thai for the errors a user can meet; the English message for the rest. */
export function errorText(error: unknown): string {
  if (error instanceof ApiRequestError) return TEXT[error.code] ?? error.message;
  return error instanceof Error ? error.message : String(error);
}

/** Why a session is in `error`, and what helps. */
export const SESSION_ERROR_TEXT: Record<SessionErrorCode, { title: string; help: string }> = {
  start_failed: { title: 'เริ่มไม่ได้', help: 'runner เปิด session นี้ไม่ได้ แก้ตามรายละเอียดด้านล่างแล้วลองต่อ' },
  auth_failed: { title: 'หยุดเพราะ login ไม่ผ่าน', help: 'Claude ไม่รับ token หรือ API key แก้ใน .env แล้ว restart จากนั้นลองต่อ' },
  auth_mode_changed: { title: 'หยุดเพราะเปลี่ยนโหมด auth', help: 'Claude auth เปลี่ยนเป็น subscription แล้ว ลองต่อเพื่อทำต่อด้วย plan' },
  max_turns: { title: 'หยุดเพราะครบ max_turns', help: 'agent ใช้จำนวน turn ครบตาม AGENT.md งานที่ทำแล้วยังอยู่ครบ ลองต่อเพื่อเริ่มนับใหม่' },
  api_error: { title: 'หยุดเพราะ API ตอบ error', help: 'งานที่ทำแล้วยังอยู่ครบ รอสักครู่แล้วลองต่อ' },
  execution_error: { title: 'หยุดเพราะเกิดข้อผิดพลาด', help: 'turn นี้จบไม่สำเร็จ งานที่ทำแล้วยังอยู่ครบ' },
  session_crashed: { title: 'หยุดกลางทาง', help: 'Claude Code ปิดตัวกลาง turn ลองต่อเพื่อเริ่มใหม่จาก transcript' },
  turn_unclear: { title: 'ไม่รู้ว่า turn จบหรือยัง', help: 'Claude Code ไม่บอกว่าจบ turn แล้ว session นี้จึงยังกันไม่ให้ session อื่นแก้ไฟล์ใน workspace กดหยุดเพื่อปล่อย แล้วค่อยลองต่อ' },
  fable_off: { title: 'ไม่เริ่ม turn ใหม่ เพราะ Fable ปิดอยู่', help: 'เปิด "plan ของฉันรวม Fable" ใน Settings แล้วลองต่อ' },
  model_refused: { title: 'เปลี่ยน model ไม่สำเร็จ', help: 'Claude Code ไม่รับ model ที่คุณเลือกไว้ turn ใหม่จึงยังไม่เริ่ม งานที่ทำแล้วยังอยู่ครบ ลองต่ออีกครั้ง หรือเลือก model อื่น' },
};

/**
 * The Planner's failed draft in Thai (DESIGN.md "Plan card"): a card title, the session line's
 * short text, what helps, and whether Settings is where it can be fixed (the daily budget).
 */
export type PlannerErrorCopy = { title: string; short: string; help: string | null; settings?: boolean };

const NO_PLAN_TITLE: Record<NoPlanReason, string> = {
  max_turns: 'Planner ใช้ turn หมดโดยไม่ได้แผน',
  invalid_twice: 'Planner ตอบแผนที่อ่านไม่ได้ 2 ครั้ง',
};

const BUDGET_COPY: Record<BudgetReason, Pick<PlannerErrorCopy, 'title' | 'help' | 'settings'>> = {
  task_cap: { title: 'ถึง budget ของงาน', help: 'ยังเพิ่ม budget ของงานระหว่างวางแผนไม่ได้ ยกเลิกงานนี้แล้วสร้างงานใหม่ที่ budget สูงขึ้น', settings: false },
  daily_cap: { title: 'ถึง budget ต่อวัน', help: 'เพิ่ม budget ต่อวันใน Settings หรือรอเที่ยงคืน แล้วกดลองใหม่', settings: true },
};

const isNoPlanReason = (reason: PlannerErrorReason): reason is NoPlanReason => reason in NO_PLAN_TITLE;
const isBudgetReason = (reason: PlannerErrorReason): reason is BudgetReason => reason in BUDGET_COPY;

/** From `code` and `reason` (DESIGN.md "Plan card"), never from app's English message. Errors stored before app gave a reason have none. */
export function plannerErrorText({ code, reason }: PlannerError): PlannerErrorCopy {
  switch (code) {
    case 'no_plan':
      return {
        title: reason && isNoPlanReason(reason) ? NO_PLAN_TITLE[reason] : 'Planner ร่างไม่ได้แผน',
        short: 'ไม่ได้แผน',
        help: 'กดลองใหม่เพื่อส่งคำขอเดิมอีกครั้ง หรือกดแก้แผนแล้วพิมพ์บอก Planner เพิ่มเติม',
      };
    case 'limited':
      return { title: 'ชน limit ของ plan', short: 'ชน limit ของ plan', help: 'Planner ไม่ลองใหม่เอง กดลองใหม่หลัง limit reset ถ้ากดก่อนจะชนอีก' };
    case 'budget':
      return { ...(reason && isBudgetReason(reason) ? BUDGET_COPY[reason] : { title: 'ถึง budget', help: null, settings: false }), short: 'ถึง budget' };
    case 'auth_mode_changed':
      return { title: 'หยุดเพราะเปลี่ยนโหมด auth', short: 'เปลี่ยนโหมด auth', help: 'Claude auth เปลี่ยนเป็น subscription ระหว่างร่าง กดลองใหม่เพื่อร่างต่อด้วย plan' };
    case 'fable_off':
      return { title: 'Planner ใช้ Fable ซึ่งปิดอยู่', short: 'Fable ปิดอยู่', help: 'เปิด "plan ของฉันรวม Fable" ใน Settings แล้วกดลองใหม่', settings: true };
    default:
      return { title: 'ร่างแผนไม่สำเร็จ', short: 'ร่างไม่สำเร็จ', help: null };
  }
}
