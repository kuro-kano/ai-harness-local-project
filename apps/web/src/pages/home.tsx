import { Link } from 'react-router';
import { EmptyState } from '@/components/empty-state.tsx';
import { useTasks } from '@/lib/queries.ts';

export function HomePage() {
  const tasks = useTasks();
  const hasTasks = (tasks.data?.length ?? 0) > 0;
  return (
    <div className="flex flex-1 flex-col px-8 py-6">
      <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">{hasTasks ? 'เลือกงาน' : 'ยังไม่มีงาน'}</h1>
      <EmptyState className="mt-6" title={hasTasks ? 'เลือกงานจาก rail ซ้ายเพื่อดู session และ transcript' : 'งานแรกของคุณจะเริ่มที่ปุ่ม งานใหม่'}>
        <p className="m-0">
          เล่างาน เลือก workspace และ agent ที่ <Link to="/new">งานใหม่</Link> ตรวจสถานะ Claude และ Ollama ได้ที่ rail ซ้าย และปรับค่าได้ที่{' '}
          <Link to="/settings">Settings</Link>
        </p>
      </EmptyState>
    </div>
  );
}
