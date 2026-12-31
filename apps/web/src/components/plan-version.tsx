import { useMemo } from 'react';
import { OLLAMA_PREFIX } from '@harness/shared';
import type { Plan, PlanMain, PlanVersionDto } from '@harness/shared';
import { formatUpdated, formatUsd } from '@/lib/format.ts';
import { RUN_TEXT, afterText, planChanges, questionText, shownPlan } from '@/lib/plan-history.ts';
import type { ShownChange } from '@/lib/plan-history.ts';
import { Card, CardHint, CardText } from './cards/card.tsx';
import { ChangeView, changeCount } from './change-view.tsx';
import { TextSection, planBudget } from './plan-card.tsx';
import { Button } from './ui/button.tsx';
import { useModelLabel } from '@/lib/queries.ts';

/**
 * An older version of the plan (DESIGN.md "ประวัติแผน"): what the current one changed, then the
 * whole old plan. Nothing in it can be edited or confirmed.
 */
export function PlanVersionCard({ version, current, onBack }: { version: PlanVersionDto; current: PlanVersionDto; onBack: () => void }) {
  const modelLabel = useModelLabel();
  const plan = shownPlan(version);
  const now = shownPlan(current);
  const changes = useMemo(() => planChanges(plan, now, modelLabel), [plan, now, modelLabel]);
  const from = `v${version.version}`;
  const to = `v${current.version}`;
  const edited = [version, current].filter((v) => v.edited !== null).map((v) => `v${v.version}`);
  return (
    <Card
      lamp="done"
      title={`แผน ${from} อ่านอย่างเดียว`}
      aside={
        <Button variant="outline" size="sm" onClick={onBack}>
          กลับไปที่ {to}
        </Button>
      }
      takeFocus
    >
      <CardHint>
        ร่างเมื่อ {formatUpdated(version.createdAt)} · budget รวม {formatUsd(planBudget(plan))}
        {edited.length > 0 ? ` · ${edited.join(' และ ')} รวมที่แก้ในการ์ดแล้ว` : ''}
      </CardHint>

      <section aria-label={`เปลี่ยนจาก ${from} เป็น ${to}`} className="flex flex-col gap-3 border-t border-hair pt-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <h3 className="m-0 text-ui font-semibold">
            เปลี่ยนจาก {from} เป็น {to}
          </h3>
          {changes.length > 0 ? <span className="text-small text-muted tabular-nums">{changes.length} จุด</span> : null}
        </div>
        {changes.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {changes.map((change) => (
              <li key={change.path} className="flex flex-col gap-1">
                <ChangeRow change={change} from={from} to={to} />
              </li>
            ))}
          </ul>
        ) : (
          <CardText>
            {from} กับ {to} เหมือนกัน
          </CardText>
        )}
      </section>

      <section aria-label={`แผน ${from} ทั้งหมด`} className="flex flex-col gap-3 border-t border-hair pt-3">
        <h3 className="m-0 text-ui font-semibold">แผน {from} ทั้งหมด</h3>
        <p className="m-0 font-condensed text-card leading-[1.3] font-semibold">{plan.title}</p>
        {plan.summary_th ? <CardText>{plan.summary_th}</CardText> : null}
        <SessionsList plan={plan} caption={`Session ตามแผน ${from}`} />
        <TextSection label="prompt ของ main" text={plan.main.prompt} />
        {plan.workers.map((w) => (
          <TextSection key={w.key} label={`brief ของ ${w.key}`} text={w.brief} />
        ))}
        {plan.questions.map((q) => (
          <CardHint key={q.question}>Planner ถาม: {questionText(q)}</CardHint>
        ))}
        {plan.assumptions.length > 0 ? <CardHint>Planner สมมติว่า {plan.assumptions.join(' · ')}</CardHint> : null}
      </section>
    </Card>
  );
}

/** Longer than this, or on several lines: the two values stand under each other. */
const SHORT_VALUE = 60;
const isShort = (text: string) => text.length <= SHORT_VALUE && !text.includes('\n');

function ChangeRow({ change: { label, values, diff }, from, to }: { change: ShownChange; from: string; to: string }) {
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className="font-medium">{label}</span>
        {values && isShort(values.before) && isShort(values.after) ? (
          <span className="[overflow-wrap:anywhere] tabular-nums">
            {values.before ? (
              <>
                <span className="text-muted">{values.before}</span> <span aria-hidden="true">→</span>
                <span className="sr-only">เปลี่ยนเป็น</span>{' '}
              </>
            ) : null}
            {values.after || 'ไม่มี'}
          </span>
        ) : null}
        {diff ? <span className="text-small text-muted tabular-nums">{changeCount([diff])}</span> : null}
      </div>
      {values && !(isShort(values.before) && isShort(values.after)) ? (
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-small text-muted">{from}</dt>
          <dd className="m-0 [overflow-wrap:anywhere] whitespace-pre-wrap text-muted">{values.before || 'ไม่มี'}</dd>
          <dt className="text-small text-muted">{to}</dt>
          <dd className="m-0 [overflow-wrap:anywhere] whitespace-pre-wrap">{values.after || 'ไม่มี'}</dd>
        </dl>
      ) : null}
      {diff ? <ChangeView {...diff} wrap /> : null}
    </>
  );
}

/** The sessions of the plan as text: the table of the Plan card without its controls. */
function SessionsList({ plan, caption }: { plan: Plan; caption: string }) {
  const modelLabel = useModelLabel();
  const row = (key: string, { agent, model, effort, budget_usd }: Omit<PlanMain, 'prompt'>, start: string) => (
    <tr key={key} className="border-t border-hair">
      <th scope="row" className="py-1.5 pr-3 text-left font-semibold">
        {key}
      </th>
      <td className="py-1.5 pr-3">{agent}</td>
      <td className="py-1.5 pr-3">{modelLabel(model)}</td>
      <td className="py-1.5 pr-3">{model.startsWith(OLLAMA_PREFIX) ? <span className="sr-only">ไม่ใช้กับ Ollama</span> : effort}</td>
      <td className="py-1.5 pr-3 tabular-nums">{formatUsd(budget_usd)}</td>
      <td className="py-1.5">{start}</td>
    </tr>
  );
  return (
    // `relative` for the texts for screen readers, as there.
    <div className="relative overflow-x-auto">
      <table className="w-full border-collapse">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="text-left text-small text-muted">
            {['Session', 'Agent', 'Model', 'Effort', 'Budget', 'เริ่ม'].map((name) => (
              <th key={name} scope="col" className="pr-3 pb-1.5 font-medium last:pr-0">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {row('main', plan.main, 'ทันที')}
          {plan.workers.map((w) => row(w.key, w, [RUN_TEXT[w.run], ...(w.depends_on.length > 0 ? [afterText(w.depends_on)] : [])].join(' ')))}
        </tbody>
      </table>
    </div>
  );
}
