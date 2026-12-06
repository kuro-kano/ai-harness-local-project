import type { Lamp as LampKind } from '@harness/shared';
import { cn } from '@/lib/utils.ts';

/** What each lamp means; screens always show text beside the lamp, never colour alone. */
export const LAMP_LABEL: Record<LampKind, string> = {
  need: 'ต้องการคุณ',
  run: 'ทำงานอยู่',
  hold: 'ถูกขัดจังหวะ หรือรอ limit',
  err: 'ผิดพลาด',
  queue: 'ยังไม่เริ่ม',
  done: 'เสร็จ',
};

export function Lamp({ lamp, small = false, className }: { lamp: LampKind; small?: boolean; className?: string }) {
  return <span aria-hidden="true" data-lamp={lamp} className={cn('lamp', small && 'lamp-sm', className)} />;
}
