import { Popover as PopoverPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;

/** Esc or a click outside closes it. It scrolls inside when the window is too small for it. */
export function PopoverContent({ className, ...props }: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover"
        sideOffset={8}
        collisionPadding={16}
        className={cn(
          'z-50 box-border max-h-(--radix-popover-content-available-height) w-[min(440px,calc(100vw-32px))] overflow-y-auto rounded-[12px] border border-line bg-surface p-5 text-ink shadow-[0_8px_32px_rgba(0,0,0,0.28)] outline-none',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
