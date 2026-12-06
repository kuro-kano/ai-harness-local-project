import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';

export const controlClass =
  'min-h-11 w-full rounded-[8px] border border-line bg-surface px-3 text-ink placeholder:text-muted hover:border-line-strong focus-visible:border-accent disabled:opacity-50 aria-[invalid=true]:border-err';

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return <input data-slot="input" type={type} className={cn(controlClass, className)} {...props} />;
}
