import type { ReactNode } from 'react';
import { cn } from '@/lib/utils.ts';

export function EmptyState({
  title,
  children,
  icon,
  className,
}: {
  title: string;
  children?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-start gap-2 rounded-[12px] border border-dashed border-line p-6', className)}>
      {icon ? <div className="text-muted">{icon}</div> : null}
      <h2 className="m-0 text-body font-semibold">{title}</h2>
      {children ? <div className="max-w-[60ch] text-muted">{children}</div> : null}
    </div>
  );
}
