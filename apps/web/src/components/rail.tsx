import { BarChart3, FolderGit2, Layers, LogOut, Plus, SlidersHorizontal } from 'lucide-react';
import { NavLink, Link } from 'react-router';
import { taskLamp } from '@harness/shared';
import type { TaskListItem } from '@harness/shared';
import { useHealth, useLogout, useTasks } from '@/lib/queries.ts';
import { formatDayName, formatTime } from '@/lib/format.ts';
import { useNow } from '@/lib/use-now.ts';
import { cn } from '@/lib/utils.ts';
import { claudeHealthText, healthLamp, ollamaHealthText } from './health-text.ts';
import { Lamp } from './lamp.tsx';
import { RailMeters } from './rail-meters.tsx';
import { OWN_CARD_TEXT, limitText } from './session-line.tsx';

const lampOf = (task: TaskListItem) => taskLamp(task.status, task.plannerState, task.line);

/** A planning task says what its Planner does (DESIGN.md "Planner", the states table). */
const PLANNING_TEXT: Partial<Record<TaskListItem['plannerState'], string>> = {
  drafting: 'Planner กำลังร่างแผน',
  waiting: 'รอคุณยืนยันแผน',
  stopped: 'หยุดร่างแผนแล้ว',
  failed: 'ร่างแผนไม่สำเร็จ',
};

const NEEDS_TEXT = { ...OWN_CARD_TEXT, approve: 'รอคุณอนุมัติ', start: 'รอคุณกดเริ่ม' } as const;

/** "เสร็จ 14:30" today, "เสร็จเมื่อวาน", else "เสร็จ 3 ธ.ค." */
function whenOver(word: string, at: number, now: number): string {
  const day = formatDayName(at, now);
  if (day === 'เมื่อวาน') return `${word}${day}`;
  return `${word} ${day === 'วันนี้' ? formatTime(at) : day}`;
}

/** The status line under a task title in the rail (DESIGN.md "บรรทัดของ task ใน rail"), from what app says about it. */
export function taskStatusText(task: TaskListItem, now = Date.now()): string {
  if (task.status === 'planning') return PLANNING_TEXT[task.plannerState] ?? 'กำลังวางแผน';
  if (task.status === 'done') return whenOver('เสร็จ', task.finishedAt, now);
  if (task.status === 'cancelled') return whenOver('ยกเลิก', task.finishedAt, now);
  const { line } = task;
  switch (line.kind) {
    case 'needs':
      return `${line.key} ${NEEDS_TEXT[line.card]}${line.more > 0 ? ` และอีก ${line.more} ใบ` : ''}`;
    case 'error':
      return line.goesOn ? 'main ผิดพลาด' : 'ผิดพลาด';
    case 'limit':
      return `${line.key} ${limitText(line.resetsAt, now)}`;
    case 'working':
      return line.count > 0 ? `ทำงานอยู่ ${line.count} session` : 'ทำงานอยู่';
    case 'queued':
      return 'รอคิว';
    case 'interrupted':
      return line.keys[0] === 'main' ? 'ถูกขัดจังหวะ' : `${line.keys.join(', ')} ถูกขัดจังหวะ`;
    case 'held':
      return `ยังไม่เริ่ม ${line.keys.join(', ')}`;
    case 'idle':
    case 'status':
      return `ว่าง คุยต่อได้ ${whenOver('เสร็จ', task.finishedAt, now)}`;
  }
}

const navItem =
  'flex min-h-10 items-center gap-2.5 rounded-[8px] px-3 text-ink no-underline hover:bg-surface hover:text-ink aria-[current=page]:bg-surface';

export function Rail() {
  const tasks = useTasks();
  const health = useHealth();
  const logout = useLogout();
  // "วันนี้" becomes "เมื่อวาน" while the page stays open.
  const now = useNow(60_000);

  return (
    <aside aria-label="รายการงาน" className="box-border flex min-w-0 flex-[1_1_240px] flex-col gap-5 px-4 py-5 min-[880px]:sticky min-[880px]:top-0 min-[880px]:h-screen min-[880px]:max-w-[300px] min-[880px]:overflow-y-auto">
      <Link to="/" className="px-2 font-condensed text-[22px] font-semibold tracking-[-0.01em] text-ink no-underline hover:text-ink">
        Harness
      </Link>

      <NavLink
        to="/new"
        className="flex min-h-11 items-center gap-2 rounded-[8px] border border-ink px-3.5 font-medium text-ink no-underline hover:bg-surface hover:text-ink"
      >
        <Plus aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
        งานใหม่
      </NavLink>

      <nav aria-label="งาน" className="-m-1 flex flex-col gap-0.5 p-1 min-[880px]:min-h-40 min-[880px]:overflow-y-auto">
        {tasks.isPending ? <p className="px-3 text-small text-muted">กำลังโหลดงาน…</p> : null}
        {tasks.isError ? <p className="px-3 text-small text-muted">โหลดรายการงานไม่ได้</p> : null}
        {tasks.data?.length === 0 ? (
          <p className="px-3 text-small text-muted">ยังไม่มีงาน งานที่สร้างจะอยู่ตรงนี้ ล่าสุดอยู่บน</p>
        ) : null}
        {tasks.data?.map((task) => (
          <NavLink
            key={task.id}
            to={`/tasks/${task.id}`}
            className={({ isActive }) =>
              cn('flex gap-2.5 rounded-[8px] px-3 py-2.5 text-ink no-underline hover:bg-surface hover:text-ink', isActive && 'bg-surface')
            }
          >
            <Lamp lamp={lampOf(task)} className="mt-[7px]" />
            {/* A column of lines: the error of a deletion (P3 step 8b) is one more. */}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium">{task.title}</span>
              <span className="text-small text-muted">{taskStatusText(task, now)}</span>
            </span>
          </NavLink>
        ))}
      </nav>

      <div className="mt-auto flex flex-none flex-col gap-0.5">
        <NavLink to="/agents" className={navItem}>
          <Layers aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
          Agents
        </NavLink>
        <NavLink to="/workspaces" className={navItem}>
          <FolderGit2 aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
          Workspaces
        </NavLink>
        <NavLink to="/usage" className={navItem}>
          <BarChart3 aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
          Usage
        </NavLink>
        <NavLink to="/settings" className={navItem}>
          <SlidersHorizontal aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
          Settings
        </NavLink>
        <button type="button" className={cn(navItem, 'cursor-pointer border-0 bg-transparent text-left')} onClick={() => logout.mutate()}>
          <LogOut aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
          ออกจากระบบ
        </button>

        <div className="mt-3 flex flex-col gap-2.5 rounded-[10px] border border-line p-3">
          <RailMeters />
          <div className="flex flex-col gap-0.5 text-small text-muted" aria-live="polite">
            {health.data ? (
              <>
                <span className="flex items-center gap-2" title={claudeHealthText(health.data.claude).long}>
                  <Lamp small lamp={healthLamp(health.data.claude.state)} />
                  {claudeHealthText(health.data.claude).short}
                </span>
                <span className="flex items-center gap-2" title={ollamaHealthText(health.data.ollama).long}>
                  <Lamp small lamp={healthLamp(health.data.ollama.state)} />
                  {ollamaHealthText(health.data.ollama).short}
                </span>
              </>
            ) : (
              <span className="flex items-center gap-2">
                <Lamp small lamp="queue" />
                {health.isError ? 'เช็คสถานะไม่ได้' : 'กำลังเช็ค Claude และ Ollama…'}
              </span>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
