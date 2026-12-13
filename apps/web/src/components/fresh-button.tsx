import type { ComponentProps } from 'react';
import { useFreshCooldown } from '@/lib/cooldown.ts';
import { Button } from './ui/button.tsx';

/**
 * A button that takes the place of the one that was just clicked, such as ปิดงาน after หยุดงาน. It
 * ignores clicks and keys for CLICK_COOLDOWN_MS after it appears, and does not look disabled.
 */
export function FreshButton({ onClick, ...props }: ComponentProps<typeof Button>) {
  const cooldown = useFreshCooldown();
  return (
    <Button
      {...props}
      onClick={(e) => {
        if (!cooldown.active()) onClick?.(e);
      }}
    />
  );
}
