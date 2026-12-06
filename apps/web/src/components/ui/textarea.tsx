import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';
import { controlClass } from './input.tsx';

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea data-slot="textarea" className={cn(controlClass, 'py-2 leading-normal', className)} {...props} />;
}
