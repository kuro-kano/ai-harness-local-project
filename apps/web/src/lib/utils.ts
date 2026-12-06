import { clsx } from 'clsx';
import type { ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/** Knows the custom font sizes, so `text-small text-muted` keeps both classes. */
const twMerge = extendTailwindMerge({
  extend: { theme: { text: ['title', 'card', 'body', 'ui', 'small'] } },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
