import type { ReactNode } from 'react';
import { plannerLamp, sessionLamp } from '@harness/shared';
import type { Lamp as LampKind, PlannerState, SessionDto, TaskDetail } from '@harness/shared';
import { plannerErrorText } from '@/lib/error-text.ts';
import { modelLabel } from '@/lib/format.ts';
import { cn } from '@/lib/utils.ts';
import { useActivity } from '@/stores/transcripts.ts';
import { Lamp } from './lamp.tsx';

export const PLANNER_NODE = 'planner';

export const SESSION_STATUS_TEXT: Record<SessionDto['status'], string> = {
  queued: 'ยังไม่เริ่ม',
  running: 'ทำงานอยู่',
  waiting: 'รอคุณ',
  idle: 'ว่าง คุยต่อได้',
  limited: 'รอ limit ของ plan reset',
  done: 'เสร็จแล้ว',
  error: 'ผิดพลาด',
  interrupted: 'ถูกขัดจังหวะ',
};

/** The Planner's state in a few words. `failed` and `approved` say more in `plannerText()`. */
export const PLANNER_STATE_TEXT: Record<PlannerState, string> = {
  drafting: 'กำลังร่างแผน',
  waiting: 'รอคุณยืนยัน',
  stopped: 'หยุดร่างแล้ว',
  failed: 'ร่างไม่สำเร็จ',
  approved: 'ยืนยันแล้ว',
  cancelled: 'ยกเลิกแล้ว',
  skipped: 'ข้าม Planner',
};

/** The status line of the Planner node: why a draft failed, and which version was approved. */
export function plannerText({ planner, plans }: Pick<TaskDetail, 'planner' | 'plans'>): string {
  const error = planner.lastDraft?.error;
  if (planner.state === 'failed' && error) return plannerErrorText(error).short;
  if (planner.state === 'approved') {
    const approved = plans.find((p) => p.status === 'approved');
    if (approved) return `ยืนยัน v${approved.version} แล้ว`;
  }
  return PLANNER_STATE_TEXT[planner.state];
}

function plannerState(detail: TaskDetail): { lamp: LampKind; text: string } {
  return { lamp: plannerLamp(detail.planner.state), text: plannerText(detail) };
}

function Node({
  label,
  sub,
  activity = false,
  lamp,
  selected,
  onSelect,
}: {
  label: ReactNode;
  sub: string;
  /** `sub` changes while the session works, so its width does not follow it. */
  activity?: boolean;
  lamp: LampKind;
  selected: boolean;
  onSelect: () => void;
}) {
  const notStarted = lamp === 'queue';
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        'flex min-h-[52px] cursor-pointer items-center gap-2.5 rounded-[10px] bg-surface py-1.5 pr-4 pl-3 text-left',
        notStarted ? 'border border-dashed border-line-strong' : 'border border-line',
        selected && 'border-2 border-solid border-ink',
      )}
    >
      <Lamp lamp={lamp} />
      <span className="flex flex-col leading-[1.45]">
        <span>{label}</span>
        <span className={cn('text-small text-muted', activity && 'w-60 truncate')} title={activity ? sub : undefined}>
          {sub}
        </span>
      </span>
    </button>
  );
}

/** A session's node: what it does while it works, else its status. A mark says when it runs without asking. */
function SessionNode({ session: s, name, selected, onSelect }: { session: SessionDto; name: string; selected: boolean; onSelect: (id: string) => void }) {
  // Also while it waits for an answer, so that its history is not read again after each card.
  const activity = useActivity(s.status === 'running' || s.status === 'waiting' ? s.id : undefined);
  const model = `${modelLabel(s.model)}${s.effort ? `, effort ${s.effort}` : ''}`;
  const doing = s.status === 'running' ? activity : '';
  return (
    <Node
      label={
        <>
          <strong>{name}</strong> {s.agent}
          {s.autoAccept ? <span className="ml-2 rounded-[4px] border border-line-strong px-1.5 text-small text-muted">อนุมัติอัตโนมัติ</span> : null}
        </>
      }
      sub={doing || (s.status === 'queued' || s.status === 'running' ? model : SESSION_STATUS_TEXT[s.status])}
      activity={doing !== ''}
      lamp={sessionLamp(s.status)}
      selected={selected}
      onSelect={() => onSelect(s.id)}
    />
  );
}

/**
 * Planner → main → workers as a single-line diagram (DESIGN.md "Session line"). Dashed
 * wires and borders mean the session has not started.
 */
export function SessionLine({
  detail,
  selected,
  onSelect,
}: {
  detail: TaskDetail;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const main = detail.sessions.find((s) => s.role === 'main');
  const workers = detail.sessions.filter((s) => s.role === 'worker');
  const planner = plannerState(detail);

  const sessionNode = (s: SessionDto, name: string) => <SessionNode key={s.id} session={s} name={name} selected={selected === s.id} onSelect={onSelect} />;

  return (
    <section aria-label="Session ของงานนี้" className="overflow-x-auto border-b border-hair px-8 pt-1 pb-5">
      <div className="flex w-max items-center">
        <Node
          label={<span className="font-semibold">Planner</span>}
          sub={planner.text}
          lamp={planner.lamp}
          selected={selected === PLANNER_NODE}
          onSelect={() => onSelect(PLANNER_NODE)}
        />
        <span aria-hidden="true" className={cn('wire-h w-10', !main && 'wire-dashed')} />
        {main ? (
          sessionNode(main, 'main')
        ) : (
          <div className="flex min-h-[52px] items-center gap-2.5 rounded-[10px] border border-dashed border-line-strong bg-surface py-1.5 pr-4 pl-3">
            <Lamp lamp="queue" />
            <span className="flex flex-col leading-[1.45]">
              <strong>main</strong>
              <span className="text-small text-muted">เริ่มหลังยืนยันแผน</span>
            </span>
          </div>
        )}
        {workers.length > 0 ? (
          <>
            <span aria-hidden="true" className="wire-h w-6" />
            <div className="relative flex flex-col gap-2.5">
              {workers.length > 1 ? <span aria-hidden="true" className="wire-v absolute top-[26px] bottom-[26px] left-0" /> : null}
              {workers.map((w) => (
                <div key={w.id} className="flex items-center">
                  <span aria-hidden="true" className={cn('wire-h w-7', w.status === 'queued' && 'wire-dashed')} />
                  {sessionNode(w, w.key ?? 'worker')}
                </div>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
