import { useId, useState } from 'react';
import { Link } from 'react-router';
import { BUDGET_ADD_DEFAULT_USD, canAddBudget } from '@harness/shared';
import type { BudgetScope, PendingApproval } from '@harness/shared';
import { formatUsd, parseUsd } from '@/lib/format.ts';
import { useDecide } from '@/lib/queries.ts';
import { Button, buttonVariants } from '../ui/button.tsx';
import { Input } from '../ui/input.tsx';
import { Card, CardButtons, CardHint, CardText } from './card.tsx';

type BudgetApproval = Extract<PendingApproval, { kind: 'budget' }>;

const SCOPE: Record<BudgetScope, string> = { session: 'ของ session', task: 'ของงาน', day: 'ต่อวัน' };
const USED: Record<BudgetScope, string> = { session: 'session', task: 'งาน', day: 'วันนี้' };

/** A cap was reached (DESIGN.md "การ์ด budget"). The daily cap is raised in Settings, so that card has no "add". */
export function BudgetCard({ card, who, first }: { card: BudgetApproval; who: string; first: boolean }) {
  const decide = useDecide(card.id);
  const [amount, setAmount] = useState(BUDGET_ADD_DEFAULT_USD.toFixed(2));
  const id = useId();
  const { exceeded } = card.request;
  const canAdd = canAddBudget(card.request);
  const amountUsd = parseUsd(amount);
  const busy = decide.isPending || decide.isSuccess;
  const add = () => {
    if (amountUsd !== null && !busy) decide.mutate({ kind: 'budget', decision: 'add', amountUsd });
  };

  return (
    <Card lamp="need" title={`${who} หยุดที่ budget: ${exceeded.map((e) => SCOPE[e.scope]).join(', ')}`} first={first} onPrimary={canAdd ? add : null} error={decide.error}>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 tabular-nums">
        {exceeded.map((e) => (
          <div key={e.scope} className="contents">
            <dt className="text-muted">{USED[e.scope]}</dt>
            <dd className="m-0">
              <strong>{formatUsd(e.usedUsd)}</strong> <span className="text-muted">จาก {formatUsd(e.capUsd)}</span>
            </dd>
          </div>
        ))}
      </dl>
      {canAdd ? (
        <>
          <CardText>งานที่ทำแล้วเก็บไว้ครบ เพิ่ม budget เพื่อทำต่อจากตรงนี้</CardText>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={id} className="text-muted">
              เพิ่ม (USD)
            </label>
            <Input id={id} inputMode="decimal" className="w-24 tabular-nums" value={amount} disabled={busy} aria-invalid={amountUsd === null} onChange={(e) => setAmount(e.target.value)} />
          </div>
        </>
      ) : (
        <>
          <CardText>งานที่ทำแล้วเก็บไว้ครบ ทุกงานใช้ budget ต่อวันร่วมกัน จึงเพิ่มจากการ์ดนี้ไม่ได้</CardText>
          <CardHint>เพิ่ม budget ต่อวันใน Settings หรือรอหลังเที่ยงคืน แล้วส่งข้อความหรือกดทำต่อในเมนู ⋯ เหนือช่องพิมพ์</CardHint>
        </>
      )}
      <CardButtons>
        {canAdd ? (
          <Button variant="accent" disabled={amountUsd === null || busy} onClick={add}>
            เพิ่ม {formatUsd(amountUsd ?? 0)} แล้วทำต่อ
          </Button>
        ) : (
          <Link to="/settings" className={buttonVariants({ variant: 'outline', className: 'no-underline hover:text-ink' })}>
            ไปที่ Settings
          </Link>
        )}
        <Button variant="ghost" disabled={busy} onClick={() => decide.mutate({ kind: 'budget', decision: 'stop' })}>
          หยุด
        </Button>
      </CardButtons>
    </Card>
  );
}
