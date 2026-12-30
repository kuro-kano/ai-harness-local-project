import type { ReactNode } from 'react';
import { plannerLamp, sessionLamp } from '@harness/shared';
import type { Lamp as LampKind, NodeState, PlannerState, SessionDto, SessionNode as NodeDto, TaskDetail } from '@harness/shared';
import { plannerErrorText } from '@/lib/error-text.ts';
import { formatReset } from '@/lib/format.ts';
import { cn } from '@/lib/utils.ts';
import { useActivity } from '@/stores/transcripts.ts';
import { Lamp } from './lamp.tsx';
import { REPORT_STATUS_TEXT, reportLamp } from './report-row.tsx';
import { useModelLabel } from '@/lib/queries.ts';

export const PLANNER_NODE = 'planner';

export const SESSION_STATUS_TEXT: Record<SessionDto['status'], string> = {
  queued: 'รอคิว',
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

export const OWN_CARD_TEXT = { tool: 'รอคุณอนุมัติ', question: 'รอคุณตอบ', budget: 'หยุดที่ budget รอคุณ' } as const;
const QUEUED_TEXT = { runner: 'รอ runner เชื่อมต่อ', own_turn: 'รอ turn เดิมจบ', ollama: 'รอ Ollama ว่าง', slot: 'รอคิว', fable_off: 'รอเปิด Fable ใน Settings' } as const;
const keys = (list: readonly string[]) => list.join(', ');
const parts = (list: readonly (string | false)[]) => list.filter((part) => part !== false);

/** The time as the rail's meters write it. */
export const limitText = (resetsAt: number | null, now: number) => (resetsAt === null ? 'รอ limit รีเซ็ต' : `รอ limit รีเซ็ต ${formatReset(resetsAt, now)}`);

/**
 * What a node says about why it waits, from the state that app works out (DESIGN.md "Session line"). Null:
 * the session's own line, what it does or its status.
 */
export function nodeText(state: NodeState, now = Date.now()): string | null {
  switch (state.kind) {
    case 'working':
    case 'status':
      return null;
    case 'approval':
      return OWN_CARD_TEXT[state.card];
    case 'cards': {
      const approve = state.cards.filter((card) => !card.planned).map((card) => card.key);
      const start = state.cards.filter((card) => card.planned).map((card) => card.key);
      return `รอคุณ${parts([approve.length > 0 && `อนุมัติ ${keys(approve)}`, start.length > 0 && `กดเริ่ม ${keys(start)}`]).join(' และ')}`;
    }
    case 'card':
      return state.planned ? 'รอคุณกดเริ่ม' : 'รอคุณอนุมัติ';
    case 'refused':
      return state.planned ? 'คุณไม่ให้เริ่ม' : 'คุณไม่อนุมัติ';
    case 'held':
      return `พักไว้ เพราะ ${parts([state.blocked.length > 0 && `${keys(state.blocked)} ติดปัญหา`, state.refused.length > 0 && `${keys(state.refused)} ยังไม่เริ่ม`]).join(' และ ')}`;
    case 'depends_on':
    case 'waits_for':
      return `รอ report จาก ${keys(state.keys)}`;
    case 'limit':
      return limitText(state.resetsAt, now);
    case 'lock':
      return state.key === null ? 'รองานอื่นใน workspace เขียนไฟล์เสร็จ' : `รอ ${state.key} เขียนไฟล์เสร็จ`;
    case 'queued':
      return QUEUED_TEXT[state.hold];
    case 'not_started':
      return 'ยังไม่เริ่ม';
    case 'asked':
      return 'รอคำตอบจาก main';
    case 'reported':
      // The words and the dot of the report rows.
      return REPORT_STATUS_TEXT[state.status];
  }
}

/** Blue only where something waits for the user: a card, also one that main waits for. A worker without a session has not started. */
function nodeLamp(state: NodeState, session: SessionDto | undefined): LampKind {
  if (state.kind === 'card' || state.kind === 'cards') return 'need';
  return session ? sessionLamp(session.status) : 'queue';
}

function Node({
  label,
  sub,
  dot = null,
  activity = false,
  lamp,
  selected = false,
  onSelect,
}: {
  label: ReactNode;
  sub: string;
  /** The dot of a report row, in front of `sub`. */
  dot?: LampKind | null;
  /** `sub` changes while the session works, so its width does not follow it. */
  activity?: boolean;
  lamp: LampKind;
  selected?: boolean;
  /** None for a worker without a session: there is no transcript to open (DESIGN.md "Session line"). */
  onSelect?: () => void;
}) {
  const notStarted = lamp === 'queue';
  const className = cn(
    'flex min-h-[52px] items-center gap-2.5 rounded-[10px] bg-surface py-1.5 pr-4 pl-3 text-left',
    notStarted ? 'border border-dashed border-line-strong' : 'border border-line',
    selected && 'border-2 border-solid border-ink',
  );
  const body = (
    <>
      <Lamp lamp={lamp} />
      <span className="flex flex-col leading-[1.45]">
        <span>{label}</span>
        <span className={cn('flex items-center gap-1.5 text-small text-muted', activity && 'w-60')} title={activity ? sub : undefined}>
          {dot ? <Lamp small lamp={dot} /> : null}
          <span className={cn(activity && 'min-w-0 truncate')}>{sub}</span>
        </span>
      </span>
    </>
  );
  if (!onSelect) return <div className={className}>{body}</div>;
  return (
    <button type="button" aria-pressed={selected} onClick={onSelect} className={cn(className, 'cursor-pointer')}>
      {body}
    </button>
  );
}

/**
 * A session's node: why it waits, as app says, else what it does while it works, else its status. A mark
 * says when it runs without asking.
 */
function SessionNode({
  session: s,
  state,
  name,
  selected,
  onSelect,
}: {
  session: SessionDto;
  state: NodeState;
  name: string;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const modelLabel = useModelLabel();
  // Also while it waits for an answer, so that its history is not read again after each card.
  const activity = useActivity(s.status === 'running' || s.status === 'waiting' ? s.id : undefined);
  const model = `${modelLabel(s.model)}${s.effort ? `, effort ${s.effort}` : ''}`;
  const doing = s.status === 'running' ? activity : '';
  const says = nodeText(state);
  return (
    <Node
      label={
        <>
          <strong>{name}</strong> {s.agent}
          {s.autoAccept ? <span className="ml-2 rounded-[4px] border border-line-strong px-1.5 text-small text-muted">อนุมัติอัตโนมัติ</span> : null}
        </>
      }
      sub={says ?? (doing || (s.status === 'queued' || s.status === 'running' ? model : SESSION_STATUS_TEXT[s.status]))}
      dot={state.kind === 'reported' ? reportLamp(state.status) : null}
      activity={says === null && doing !== ''}
      lamp={nodeLamp(state, s)}
      selected={selected}
      onSelect={() => onSelect(s.id)}
    />
  );
}

/** A worker that has no session yet: its card waits, the user refused it, or main has not asked for it. */
function PlannedNode({ node }: { node: NodeDto }) {
  return (
    <Node
      label={
        <>
          <strong>{node.key}</strong> {node.agent}
        </>
      }
      sub={nodeText(node.state) ?? 'ยังไม่เริ่ม'}
      lamp={nodeLamp(node.state, undefined)}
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
  // Every worker of the approved plan, also those that have not started, and those outside it (app's order).
  const workers = detail.nodes.filter((node) => node.key !== 'main');
  const planner = plannerState(detail);
  const stateOf = (session: SessionDto): NodeState => detail.nodes.find((node) => node.sessionId === session.id)?.state ?? { kind: 'status' };

  const sessionNode = (s: SessionDto, name: string) => <SessionNode key={s.id} session={s} state={stateOf(s)} name={name} selected={selected === s.id} onSelect={onSelect} />;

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
              {workers.map((node) => {
                const session = detail.sessions.find((s) => s.id === node.sessionId);
                return (
                  <div key={node.key} className="flex items-center">
                    <span aria-hidden="true" className={cn('wire-h w-7', (!session || session.status === 'queued') && 'wire-dashed')} />
                    {session ? sessionNode(session, node.key) : <PlannedNode node={node} />}
                  </div>
                );
              })}
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
