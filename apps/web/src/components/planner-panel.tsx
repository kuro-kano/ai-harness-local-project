import { Square } from 'lucide-react';
import { Link } from 'react-router';
import type { PlanVersionDto, TaskDetail } from '@harness/shared';
import { errorText, plannerErrorText } from '@/lib/error-text.ts';
import { formatClock, formatReset, formatUsd } from '@/lib/format.ts';
import { useApprovePlan, useTaskAction } from '@/lib/queries.ts';
import { useNow } from '@/lib/use-now.ts';
import { Card, CardButtons, CardHint, CardText } from './cards/card.tsx';
import { plannerComposerId } from './composer.tsx';
import { EmptyState } from './empty-state.tsx';
import { Lamp } from './lamp.tsx';
import { Button } from './ui/button.tsx';

/** "แก้แผน": the composer below talks to the Planner while planning. */
const focusComposer = (taskId: string) => document.getElementById(plannerComposerId(taskId))?.focus();

/** Every session's budget in the plan. */
const planBudget = ({ plan }: PlanVersionDto) => plan.main.budget_usd + plan.workers.reduce((sum, w) => sum + w.budget_usd, 0);

/**
 * What the page shows with the Planner selected (DESIGN.md "Plan card"): the draft at work, the
 * plan that waits, a first draft that stopped or failed, or how planning ended.
 */
export function PlannerPanel({ detail, onApproved }: { detail: TaskDetail; onApproved: (sessionId: string) => void }) {
  const { planner, plans } = detail;
  const proposed = plans.find((p) => p.status === 'proposed');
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
          {proposed ? <PlanCard key={proposed.id} detail={detail} version={proposed} onApproved={onApproved} /> : null}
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
        <Button variant="outline" onClick={() => focusComposer(task.id)}>
          แก้แผน
        </Button>
        <Button variant="ghost" disabled={action.isPending} onClick={() => action.mutate('cancel')}>
          ยกเลิก
        </Button>
      </CardButtons>
    </Card>
  );
}

/**
 * The plan that waits for you. A first version: step 7 adds the sessions table, the prompt, the
 * questions, assumptions, warnings and the inline edits. While a new draft runs, only Cancel works.
 */
function PlanCard({ detail, version, onApproved }: { detail: TaskDetail; version: PlanVersionDto; onApproved: (sessionId: string) => void }) {
  const drafting = detail.planner.state === 'drafting';
  const approve = useApprovePlan(version.id);
  const cancel = useTaskAction(detail.task.id);
  const confirm = () => approve.mutate(undefined, { onSuccess: ({ sessionId }) => onApproved(sessionId) });
  return (
    <Card
      lamp="need"
      title="แผนรอยืนยัน"
      aside={
        <>
          v{version.version} · budget รวม <strong className="text-ink">{formatUsd(planBudget(version))}</strong>
        </>
      }
      first={!drafting}
      onPrimary={drafting ? null : confirm}
      error={approve.error ?? cancel.error}
    >
      <p className="m-0 font-condensed text-card leading-[1.3] font-semibold">{version.plan.title}</p>
      {version.plan.summary_th ? <CardText>{version.plan.summary_th}</CardText> : null}
      {drafting ? <CardHint>Planner กำลังร่าง version ใหม่ หยุดร่างก่อนจึงยืนยันหรือแก้แผนนี้ได้</CardHint> : null}
      <CardButtons>
        <Button variant="accent" disabled={drafting || approve.isPending} onClick={confirm}>
          ยืนยันแผน
          <kbd className="rounded-[4px] bg-[color-mix(in_srgb,currentColor_22%,transparent)] px-1.5 font-sans text-small font-medium">Ctrl+Enter</kbd>
        </Button>
        <Button variant="outline" disabled={drafting} onClick={() => focusComposer(detail.task.id)}>
          แก้แผน
        </Button>
        <Button variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate('cancel')}>
          ยกเลิก
        </Button>
      </CardButtons>
    </Card>
  );
}
