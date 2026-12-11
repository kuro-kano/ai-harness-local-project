import { Square } from 'lucide-react';
import { Link } from 'react-router';
import type { TaskDetail } from '@harness/shared';
import { errorText, plannerErrorText } from '@/lib/error-text.ts';
import { formatClock, formatReset } from '@/lib/format.ts';
import type { PlanEdits } from '@/lib/plan-edits.ts';
import { useTaskAction } from '@/lib/queries.ts';
import { useNow } from '@/lib/use-now.ts';
import { Card, CardButtons, CardHint, CardText } from './cards/card.tsx';
import { focusPlannerComposer } from './composer.tsx';
import { EmptyState } from './empty-state.tsx';
import { Lamp } from './lamp.tsx';
import { PlanCard } from './plan-card.tsx';
import { Button } from './ui/button.tsx';

/**
 * What the page shows with the Planner selected (DESIGN.md "Plan card"): the draft at work, the
 * plan that waits, a first draft that stopped or failed, or how planning ended. `edits` belong to
 * the proposed plan; null without one.
 */
export function PlannerPanel({ detail, edits, onApproved }: { detail: TaskDetail; edits: PlanEdits | null; onApproved: (sessionId: string) => void }) {
  const { planner, plans } = detail;
  const proposed = edits ? plans.find((p) => p.id === edits.planId) : undefined;
  let body;
  switch (planner.state) {
    case 'skipped':
      body = <EmptyState title="งานนี้ข้าม Planner">ส่งคำขอตรงถึง agent ที่เลือก กด main ในแถวด้านบนเพื่อดู transcript</EmptyState>;
      break;
    case 'cancelled':
      body = <EmptyState title="ยกเลิกงานแล้ว">งานนี้ถูกยกเลิกระหว่างวางแผน ไม่มี session ใดเริ่ม</EmptyState>;
      break;
    case 'approved': {
      const approved = plans.find((p) => p.status === 'approved');
      body = (
        <EmptyState title={approved ? `ยืนยันแผน v${approved.version} แล้ว` : 'ยืนยันแผนแล้ว'}>
          {approved?.plan.summary_th ? <p className="mt-0 mb-2">{approved.plan.summary_th}</p> : null}
          main เริ่มตามแผนแล้ว กด main ในแถวด้านบนเพื่อดู transcript
        </EmptyState>
      );
      break;
    }
    case 'drafting':
    case 'waiting':
      body = (
        <>
          {planner.state === 'drafting' ? <DraftingLine detail={detail} /> : null}
          {proposed && edits ? <PlanCard key={proposed.id} detail={detail} version={proposed} edits={edits} onApproved={onApproved} /> : null}
        </>
      );
      break;
    case 'stopped':
    case 'failed':
      body = <NoPlanCard detail={detail} />;
      break;
  }
  return (
    <section aria-label="Planner" className="flex flex-1 flex-col gap-4">
      {body}
    </section>
  );
}

/** "กำลังร่างแผน… mm:ss" with Stop, which is Stop task (DESIGN.md "Planner"). */
function DraftingLine({ detail }: { detail: TaskDetail }) {
  const now = useNow(1000);
  const action = useTaskAction(detail.task.id);
  const { startedAt } = detail.planner;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[12px] border border-line px-5 py-3">
      <Lamp lamp="run" />
      {/* Only the words are live: a clock read out every second would drown everything else. */}
      <span role="status" className="font-semibold">
        กำลังร่างแผน…
      </span>
      {startedAt !== null ? (
        <span className="text-muted tabular-nums" title="เวลาที่ร่างนี้ใช้ไป">
          {formatClock(now - startedAt)}
        </span>
      ) : null}
      <Button variant="outline" size="sm" className="ml-auto border-ink" disabled={action.isPending} onClick={() => action.mutate('stop')}>
        <Square aria-hidden="true" className="size-3 fill-current" />
        หยุดร่าง
      </Button>
      {action.isError ? (
        <p role="alert" className="m-0 w-full text-small">
          หยุดไม่ได้: {errorText(action.error)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A first draft that stopped or failed, so there is no plan yet (also "out of turns without a
 * plan"): Retry sends the unanswered message again, แก้แผน asks the Planner through the composer,
 * Cancel ends the task.
 */
function NoPlanCard({ detail }: { detail: TaskDetail }) {
  const { task, planner } = detail;
  const action = useTaskAction(task.id);
  const error = planner.state === 'failed' ? (planner.lastDraft?.error ?? null) : null;
  const copy = error ? plannerErrorText(error) : null;
  const retry = () => action.mutate('planner/retry');
  const aside = error?.code === 'limited' ? (error.resetsAt ? `รีเซ็ต ${formatReset(error.resetsAt)}` : 'ไม่รู้เวลารีเซ็ต') : undefined;
  return (
    <Card lamp={copy ? 'err' : 'hold'} title={copy?.title ?? 'หยุดร่างแล้ว'} aside={aside} first onPrimary={retry} error={action.error}>
      {copy ? (
        copy.help ? <CardText>{copy.help}</CardText> : null
      ) : (
        <CardText>ยังไม่มีแผน กดลองใหม่เพื่อร่างต่อจากข้อความเดิม หรือกดแก้แผนแล้วพิมพ์บอก Planner เพิ่ม</CardText>
      )}
      {error?.message ? (
        <pre tabIndex={0} className="code-block max-h-40 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap">
          {error.message}
        </pre>
      ) : null}
      {copy?.settings ? (
        <CardHint>
          <Link to="/settings">เปิด Settings</Link>
        </CardHint>
      ) : null}
      <CardButtons>
        <Button variant="accent" disabled={action.isPending} onClick={retry}>
          ลองใหม่
        </Button>
        <Button variant="outline" onClick={() => focusPlannerComposer(task.id)}>
          แก้แผน
        </Button>
        <Button variant="ghost" disabled={action.isPending} onClick={() => action.mutate('cancel')}>
          ยกเลิก
        </Button>
      </CardButtons>
    </Card>
  );
}
