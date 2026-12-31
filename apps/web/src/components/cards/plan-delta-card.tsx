import { useId, useState } from 'react';
import { providerOf } from '@harness/shared';
import type { PendingApproval, PlanDeltaWarning } from '@harness/shared';
import type { Cooldown } from '@/lib/cooldown.ts';
import { formatTime, formatUsd } from '@/lib/format.ts';
import { effortChoice, versionOf } from '@/lib/models.ts';
import { useDecide, useModels } from '@/lib/queries.ts';
import { AutoAcceptSwitch } from '../auto-accept-switch.tsx';
import { Lamp } from '../lamp.tsx';
import { EffortSelect, ModelSelect } from '../model-picker.tsx';
import { Button } from '../ui/button.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { Card, CardButtons, CardHint } from './card.tsx';

type DeltaCard = Extract<PendingApproval, { kind: 'plan_delta' }>;

/**
 * A worker that only the user can start (DESIGN.md "Plan delta card"): one outside the plan, or one that the
 * plan marks "รอฉันกด". What it shows is what starts: the answer carries the version and the effort that stand
 * in the picker. The brief is whole and plain text, because Markdown hides comments and the targets of links. No
 * Ctrl+Enter, and the cooldown is shared with every card of the task, so that no click or key meant for another
 * card answers it, or the other way round.
 */
export function PlanDeltaCard({ card, who, first, cooldown }: { card: DeltaCard; who: string; first: boolean; cooldown: Cooldown }) {
  const decide = useDecide(card.id);
  const models = useModels().data;
  const { key, agent, budgetUsd, brief, planned, waitsFor, warnings } = card.request;
  const [model, setModel] = useState(card.request.model);
  const [effort, setEffort] = useState(card.request.effort ?? 'medium');
  const [autoAccept, setAutoAccept] = useState(card.request.autoAccept);
  const [reason, setReason] = useState('');
  const id = useId();
  const local = providerOf(model) === 'ollama';
  const levels = effortChoice(models, model, effort);
  const pick = (next: string) => {
    setModel(next);
    // As on the Plan card: Ollama always asks, and going back does not turn it on again.
    if (providerOf(next) === 'ollama') setAutoAccept(false);
  };
  // Until the card is gone, so that a second press cannot answer twice.
  const busy = decide.isPending || decide.isSuccess;
  const answer = (approve: boolean) => {
    if (busy || cooldown.active()) return;
    cooldown.start();
    const message = reason.trim();
    decide.mutate(
      approve
        ? { kind: 'plan_delta', decision: 'approve', model: versionOf(models, model), effort: levels.shown, autoAccept: autoAccept && !local }
        : { kind: 'plan_delta', decision: 'refuse', ...(message && { message }) },
    );
  };

  return (
    <Card lamp="need" title={planned ? `${who} ขอเริ่ม ${key}` : `${who} ขอเพิ่ม worker ${key}`} aside={formatTime(card.createdAt)} first={first} onPrimary={null} error={decide.error}>
      <p className="m-0 text-muted">{planned ? `${key} อยู่ในแผน ตั้งไว้ว่ารอคุณกดเริ่ม` : `${key} ไม่อยู่ในแผนที่คุณอนุมัติ`}</p>
      <dl aria-label="สิ่งที่จะเริ่ม" className="m-0 flex flex-wrap gap-x-5 gap-y-1 text-small">
        <Term name="Key" value={key} />
        <Term name="Agent" value={agent} />
        <Term name="Budget" value={formatUsd(budgetUsd)} />
      </dl>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[0_1_280px]">
          <Label htmlFor={`${id}-model`} className="mb-1 block text-small">
            Model
          </Label>
          <ModelSelect id={`${id}-model`} value={model} original={card.request.model} disabled={busy} onChange={pick} />
        </div>
        {levels.options.length > 0 ? (
          <div className="flex-none">
            <Label htmlFor={`${id}-effort`} className="mb-1 block text-small">
              Effort
            </Label>
            <EffortSelect id={`${id}-effort`} choice={levels} disabled={busy} onChange={setEffort} />
          </div>
        ) : null}
      </div>
      {waitsFor.length > 0 ? <CardHint>ยังรอ report จาก {waitsFor.join(', ')} ถ้ากดเริ่มตอนนี้ {key} เข้าคิวและเริ่มหลังได้ report ครบ</CardHint> : null}
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`${id}-brief`} className="text-small text-muted">
          brief ที่ {key} จะได้
        </span>
        <pre aria-labelledby={`${id}-brief`} className="m-0 max-h-64 overflow-y-auto rounded-[8px] border border-line bg-track px-3 py-2 font-mono text-small [overflow-wrap:anywhere] whitespace-pre-wrap">
          {brief}
        </pre>
      </div>
      {warnings.map((warning) => (
        <p key={warning.kind} className="m-0 flex items-start gap-2 text-small">
          <span className="pt-1.5">
            <Lamp small lamp="hold" />
          </span>
          <span>{warningText(warning, key)}</span>
        </p>
      ))}
      {local ? null : (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor={`${id}-auto`}>อนุมัติอัตโนมัติของ {key}</Label>
            <AutoAcceptSwitch id={`${id}-auto`} aria-describedby={`${id}-auto-hint`} checked={autoAccept} waiting={busy} onChange={setAutoAccept} />
          </div>
          <p id={`${id}-auto-hint`} className="m-0 text-small text-muted">
            เปิดได้แค่คุณ ค่าของ main ไม่ส่งต่อให้ worker
          </p>
        </div>
      )}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-reason`}>เหตุผลถ้าไม่{planned ? 'เริ่ม' : 'อนุมัติ'} (ไม่ใส่ก็ได้)</Label>
        <Input id={`${id}-reason`} value={reason} maxLength={4000} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      </div>
      <CardButtons>
        <Button variant="accent" disabled={busy} onClick={() => answer(true)}>
          {planned ? `เริ่ม ${key}` : `อนุมัติและเริ่ม ${key}`}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => answer(false)}>
          {planned ? 'ไม่เริ่ม' : 'ไม่อนุมัติ'}
        </Button>
      </CardButtons>
    </Card>
  );
}

function Term({ name, value }: { name: string; value: string }) {
  return (
    <div className="flex min-w-0 gap-1.5">
      <dt className="text-muted">{name}</dt>
      <dd className="m-0 min-w-0 font-medium [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

/** The other cards that still wait count too, so that the second of two cards warns when both together go over. */
function warningText(warning: PlanDeltaWarning, key: string): string {
  if (warning.kind === 'max_workers') {
    const waiting = warning.waiting > 0 ? ` รวม ${warning.waiting} ตัวที่ยังรอคุณอนุมัติ` : '';
    return `task นี้จะมี worker ${warning.count} ตัว${waiting} เกิน ${warning.max} ตัวต่อแผนที่ตั้งไว้ใน Settings คุณยังอนุมัติได้`;
  }
  const waiting = warning.waitingUsd > 0 ? ` การ์ดอื่นที่ยังรอคุณขอ budget รวม ${formatUsd(warning.waitingUsd)}` : '';
  return `task ใช้ไปแล้ว ${formatUsd(warning.usedUsd)} จาก cap ${formatUsd(warning.capUsd)}${waiting} ถ้า ${key} ใช้ budget ${formatUsd(warning.budgetUsd)} ครบจะเกิน cap ซึ่งยังหยุด session เมื่อถึง คุณยังอนุมัติได้`;
}
