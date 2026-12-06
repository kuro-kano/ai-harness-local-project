import type { ReactNode } from 'react';
import { EmptyState } from '@/components/empty-state.tsx';

/** Pages whose content arrives in a later phase; the route exists so the rail links work. */
export function PlaceholderPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col px-8 py-6">
      <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">{title}</h1>
      <EmptyState className="mt-6" title="ยังไม่เปิดใช้ใน Phase 0">
        <p className="m-0">{children}</p>
      </EmptyState>
    </div>
  );
}
