import { Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import type { ModelDto } from '@harness/shared';
import { ApiRequestError } from '@/lib/api.ts';
import { errorText } from '@/lib/error-text.ts';
import { formatUpdated } from '@/lib/format.ts';
import { SOURCE_TEXT, UNAVAILABLE_TEXT, priceText, usedByText } from '@/lib/models.ts';
import { useAddModel, useModels, useRefreshModels, useRemoveModel } from '@/lib/queries.ts';
import { Button } from './ui/button.tsx';
import { Input } from './ui/input.tsx';
import { Label } from './ui/label.tsx';

/**
 * Every model of the one list (DESIGN.md "เลือก model ได้อิสระ", decision 17): version, price, where it comes
 * from and why it cannot be used, with a refresh and the IDs that the user adds. What is done here is done at
 * once: "บันทึก" of the form around it is for the settings. So it has no <form> of its own.
 */
export function ModelList() {
  const models = useModels();
  const refresh = useRefreshModels();
  const add = useAddModel();
  const [id, setId] = useState('');
  const inputId = useId();
  const typed = id.trim();
  const submit = () => {
    if (typed === '' || add.isPending) return;
    add.mutate(typed, { onSuccess: () => setId('') });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="m-0 text-small text-muted">
          ราคาเป็น USD ต่อ 1M tokens (input / output) มาจาก config/models.yaml
          {models.data?.readAt ? ` · อ่านจาก Claude Code ล่าสุด ${formatUpdated(models.data.readAt)}` : ''}
        </p>
        <Button variant="outline" size="sm" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? 'กำลังรีเฟรช…' : 'รีเฟรชรายการ'}
        </Button>
      </div>
      {refresh.isError ? <Problem>{errorText(refresh.error)}</Problem> : null}
      {models.isError ? <Problem>โหลดรายการ model ไม่ได้: {errorText(models.error)}</Problem> : null}
      {models.data ? (
        <ul aria-label="รายการ model" className="m-0 list-none border-t border-hair p-0">
          {models.data.models.map((model) => (
            <ModelRow key={model.id} model={model} />
          ))}
        </ul>
      ) : null}
      <div>
        <Label htmlFor={inputId}>เพิ่ม model ด้วย ID</Label>
        <div className="mt-2 flex flex-wrap gap-2">
          <Input
            id={inputId}
            value={id}
            spellCheck={false}
            autoComplete="off"
            aria-describedby={`${inputId}-hint`}
            aria-invalid={add.isError}
            onChange={(e) => {
              setId(e.target.value);
              if (add.isError) add.reset();
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              // Else it would save the settings around it.
              e.preventDefault();
              submit();
            }}
            className="w-auto min-w-0 flex-[1_1_240px] font-mono"
          />
          <Button variant="outline" disabled={typed === '' || add.isPending} onClick={submit}>
            {add.isPending ? 'กำลังตรวจ…' : 'เพิ่ม'}
          </Button>
        </div>
        <p id={`${inputId}-hint`} className="mt-1.5 mb-0 text-small text-muted">
          ID เต็มที่ขึ้นต้นด้วย claude- ระบบตรวจกับ login ของคุณก่อนเพิ่ม
        </p>
        {add.isError ? (
          <Problem>
            {errorText(add.error)}
            {add.error instanceof ApiRequestError && add.error.code === 'model_check_failed' ? ` (${add.error.message})` : ''}
          </Problem>
        ) : null}
      </div>
    </div>
  );
}

function ModelRow({ model }: { model: ModelDto }) {
  const remove = useRemoveModel();
  const used = usedByText(model.usedBy);
  const added = model.source === 'user';
  const notes = [SOURCE_TEXT[model.source], ...(model.checked ? [] : ['ยังตรวจกับ login ไม่ได้ ใช้ได้ไปก่อน']), ...(used ? [used] : [])];
  return (
    <li className="border-b border-hair py-2.5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <strong className="font-semibold">{model.label}</strong> {model.label === model.model ? null : <span className="font-mono text-small text-muted">{model.model}</span>}
            </span>
            <span className="text-small whitespace-nowrap tabular-nums">{priceText(model)}</span>
          </div>
          {model.unavailable ? <p className="m-0 text-small text-ink">ใช้ไม่ได้: {UNAVAILABLE_TEXT[model.unavailable]}</p> : null}
          <p className="m-0 text-small [overflow-wrap:anywhere] text-muted">
            {notes.join(' · ')}
            {added && used ? ' จึงลบไม่ได้' : ''}
          </p>
        </div>
        {added ? (
          <Button variant="ghost" size="icon" aria-label={`ลบ ${model.id}`} disabled={used !== null || remove.isPending} onClick={() => remove.mutate(model.id)}>
            <Trash2 aria-hidden="true" className="size-4" />
          </Button>
        ) : null}
      </div>
      {remove.isError ? <Problem>{errorText(remove.error)}</Problem> : null}
    </li>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-2 mb-0 rounded-[8px] border border-err px-3 py-2 text-small [overflow-wrap:anywhere]">
      {children}
    </p>
  );
}
