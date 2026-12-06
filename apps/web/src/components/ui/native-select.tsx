import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';
import { controlClass } from './input.tsx';

/**
 * A native <select>. Radix Select injects a <style> element, which the CSP
 * (style-src 'self') blocks, and a native control is fully keyboard accessible anyway.
 */
export function NativeSelect({ className, children, ...props }: ComponentProps<'select'>) {
  return (
    <span className="relative inline-flex w-full">
      <select data-slot="native-select" className={cn(controlClass, 'appearance-none pr-9', className)} {...props}>
        {children}
      </select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted" />
    </span>
  );
}
