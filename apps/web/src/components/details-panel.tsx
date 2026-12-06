import type { ReactNode } from 'react';
import type { SessionDto, TaskDetail } from '@harness/shared';
import { formatUsd, modelLabel } from '@/lib/format.ts';
import { Button } from './ui/button.tsx';
import { Meter } from './meter.tsx';
import { PLANNER_NODE } from './session-line.tsx';

const CONTEXT_WINDOW = 200_000;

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
          <dd className="m-0 tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The right panel: the selected session (or the Planner during planning). */
export function DetailsPanel({ detail, selected }: { detail: TaskDetail; selected: string }) {
  const session = detail.sessions.find((s) => s.id === selected);
  return (
    <aside
      aria-label={session ? 'รายละเอียด session' : 'รายละเอียดของ Planner'}
      className="box-border flex flex-[1_1_280px] flex-col gap-7 border-l border-hair bg-sunken p-6"
    >
      {session ? <SessionDetails session={session} /> : selected === PLANNER_NODE ? <PlannerDetails detail={detail} /> : null}
    </aside>
  );
}

function PlannerDetails({ detail }: { detail: TaskDetail }) {
  return (
    <>
      <section className="flex flex-col gap-2.5">
        <h2 className="m-0 text-body font-semibold">Planner</h2>
        <Rows rows={[['Effort', detail.task.plannerEffort]]} />
      </section>
      <Section title="ประวัติแผน">
        {detail.plan ? (
          <p className="m-0 text-muted">แผนล่าสุด v{detail.plan.version}</p>
        ) : (
          <p className="m-0 text-muted">ยังไม่มีแผน ร่างแรกจะขึ้นที่นี่พร้อมเวลาและค่าใช้จ่าย</p>
        )}
      </Section>
    </>
  );
}

function SessionDetails({ session }: { session: SessionDto }) {
  const pct = session.budgetUsd > 0 ? (session.costUsd / session.budgetUsd) * 100 : 0;
  const name = session.role === 'main' ? 'main' : (session.key ?? 'worker');
  const canStop = session.status === 'running' || session.status === 'waiting' || session.status === 'idle';
  return (
    <>
      <section className="flex flex-col gap-2.5">
        <div className="flex items-baseline gap-2">
          <h2 className="m-0 text-body font-semibold">{name}</h2>
          <span className="text-muted">{session.agent}</span>
        </div>
        <Rows
          rows={[
            ['Model', modelLabel(session.model)],
            ['Effort', session.effort ?? '—'],
            ['Provider', session.provider],
          ]}
        />
      </section>
      <Section title="Context">
        <div className="flex justify-between text-small text-muted">
          <span>ยังไม่มีข้อมูล</span>
          <span>compact ที่ {CONTEXT_WINDOW / 1000}K</span>
        </div>
        <Meter label="Context ที่ใช้" value={null} valueText="ยังไม่มีข้อมูล" />
      </Section>
      <Section title="ค่าใช้จ่าย เทียบราคา API">
        <div className="flex justify-between text-small">
          <span className="text-muted">ใช้ไป</span>
          <span className="tabular-nums">
            <strong>{formatUsd(session.costUsd)}</strong> <span className="text-muted">จาก {formatUsd(session.budgetUsd)}</span>
          </span>
        </div>
        <Meter label="ค่าใช้จ่ายเทียบ budget" value={pct} valueText={`${formatUsd(session.costUsd)} จาก ${formatUsd(session.budgetUsd)}`} />
      </Section>
      <Section title="ไฟล์ที่แก้">
        <p className="m-0 text-muted">ยังไม่มี</p>
      </Section>
      {canStop ? (
        <Button variant="danger" disabled title="หยุด session ได้ตั้งแต่ Phase 1">
          หยุด session นี้
        </Button>
      ) : null}
    </>
  );
}
