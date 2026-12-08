import type { SessionErrorCode } from '@harness/shared';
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
  task_active: 'หยุดงานก่อนแล้วจึงปิดงานได้',
  workspace_not_found: 'ไม่พบ workspace นี้',
  workspace_folder_missing: 'โฟลเดอร์ของ workspace นี้หายไปจาก ~/harness/workspaces/',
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
};
