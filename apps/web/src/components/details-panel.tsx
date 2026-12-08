import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { ACTIVE_STATUSES, RESUMABLE_STATUSES, sessionLamp } from '@harness/shared';
import type { SessionDto, TaskDetail } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { formatUsd, modelLabel, sessionName } from '@/lib/format.ts';
import { useSessionAction, useUsage } from '@/lib/queries.ts';
import { changedFiles } from '@/lib/tools.ts';
import type { Transcript } from '@/lib/transcript.ts';
import { ChangeView, changeCount } from './change-view.tsx';
import { Lamp } from './lamp.tsx';
import { Button } from './ui/button.tsx';
import { Meter } from './meter.tsx';
import { PLANNER_NODE, SESSION_STATUS_TEXT } from './session-line.tsx';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="m-0 text-ui font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="m-0 [overflow-wrap:anywhere] tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The right panel: the selected session (or the Planner during planning). */
export function DetailsPanel({ detail, selected, transcript }: { detail: TaskDetail; selected: string; transcript: Transcript }) {
  const session = detail.sessions.find((s) => s.id === selected);
  return (
    <aside
      aria-label={session ? 'รายละเอียด session' : 'รายละเอียดของ Planner'}
      className="box-border min-w-0 flex-[1_1_280px] border-l border-hair bg-sunken p-6"
    >
      <div className="sticky top-6 flex max-h-[calc(100vh-48px)] flex-col gap-7 overflow-y-auto">
        {session ? <SessionDetails key={session.id} session={session} detail={detail} transcript={transcript} /> : selected === PLANNER_NODE ? <PlannerDetails /> : null}
      </div>
    </aside>
  );
}

function PlannerDetails() {
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className="m-0 text-body font-semibold">Planner</h2>
      <p className="m-0 text-muted">งานนี้ข้าม Planner และส่งตรงถึง agent ที่เลือก Planner มาใน Phase 2</p>
    </section>
  );
}

function SessionDetails({ session, detail, transcript }: { session: SessionDto; detail: TaskDetail; transcript: Transcript }) {
  const action = useSessionAction(session.id);
  const billed = useUsage().data?.authMode === 'api_key';
  const pct = session.budgetUsd > 0 ? (session.costUsd / session.budgetUsd) * 100 : 0;
  const cost = `${formatUsd(session.costUsd)} จาก ${formatUsd(session.budgetUsd)}`;
  const { info } = transcript;
  const files = changedFiles(transcript.items, info?.cwd);
  // A call or a question needs an answer, not Resume.
  const asks = detail.pendingApprovals.some((c) => c.sessionId === session.id && c.kind !== 'budget');
  return (
    <>
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center gap-2.5">
          <Lamp lamp={sessionLamp(session.status)} />
          <h2 className="m-0 text-card leading-[1.3] font-semibold">{sessionName(session)}</h2>
          <span className="text-muted">{session.agent}</span>
        </div>
        <p className="m-0 text-muted">{SESSION_STATUS_TEXT[session.status]}</p>
        <Rows
          rows={[
            ['Model', modelLabel(session.model)],
            ['Effort', session.effort ?? '—'],
            ['Permission', info?.permissionMode || '—'],
            ['Tools', info?.tools.join(', ') || '—'],
          ]}
        />
      </section>
      <Section title={billed ? 'ค่าใช้จ่าย' : 'ค่าใช้จ่าย เทียบราคา API'}>
        <div className="flex justify-between text-small">
          <span className="text-muted">ใช้ไป</span>
          <span className="tabular-nums">
            <strong>{formatUsd(session.costUsd)}</strong> <span className="text-muted">จาก {formatUsd(session.budgetUsd)}</span>
          </span>
        </div>
        <Meter label="ค่าใช้จ่ายเทียบ budget" value={pct} valueText={cost} />
      </Section>
      <Section title="ไฟล์ที่แก้">
        {files.length === 0 ? <p className="m-0 text-small text-muted">ยังไม่มี</p> : null}
        {files.map((file) => (
          <details key={file.path} className="group text-small">
            <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
              <ChevronRight aria-hidden="true" className="size-4 flex-none text-muted group-open:rotate-90" />
              <code className="min-w-0 truncate font-mono" title={file.path}>
                {file.path}
              </code>
              <span className="ml-auto flex-none text-muted tabular-nums">{changeCount(file.changes)}</span>
            </summary>
            <div className="flex flex-col gap-2 pt-1 pb-2">
              {file.changes.map(({ key, ...change }) => (
                <ChangeView key={key} {...change} />
              ))}
            </div>
          </details>
        ))}
      </Section>
      <div className="flex flex-wrap gap-2">
        {RESUMABLE_STATUSES.includes(session.status) && !asks ? (
          <Button variant="outline" disabled={action.isPending} onClick={() => action.mutate('resume')}>
            ทำต่อ
          </Button>
        ) : null}
        {ACTIVE_STATUSES.includes(session.status) ? (
          <Button variant="danger" disabled={action.isPending} onClick={() => action.mutate('interrupt')}>
            หยุด session นี้
          </Button>
        ) : null}
      </div>
      {action.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
          {errorText(action.error)}
        </p>
      ) : null}
    </>
  );
}
