import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * primary: ink on the surface (most actions). accent: only for answering something that
 * waits for you (confirm plan, allow), per the colour rule in DESIGN.md.
 */
export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[8px] font-medium cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary: 'bg-ink text-on-ink hover:opacity-90',
        accent: 'bg-accent-strong text-on-accent hover:bg-accent-hover',
        outline: 'border border-line bg-surface text-ink hover:border-line-strong',
        ghost: 'bg-transparent text-ink hover:bg-sunken',
        danger: 'border border-line bg-surface text-err hover:border-err',
      },
      size: {
        default: 'min-h-11 px-4',
        sm: 'min-h-9 px-3 text-small',
        icon: 'size-11',
      },
    },
    defaultVariants: { variant: 'primary', size: 'default' },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type = 'button',
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'button';
  return <Comp data-slot="button" type={asChild ? undefined : type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
