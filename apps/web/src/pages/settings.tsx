import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { FIXED_SETTINGS, PlannerEffort, SettingsSchema } from '@harness/shared';
import type { Settings, SettingsPatch, SettingsResponse } from '@harness/shared';
import { ModelList } from '@/components/model-list.tsx';
import { EffortSelect, ModelSelect } from '@/components/model-picker.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { NativeSelect } from '@/components/ui/native-select.tsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { ApiRequestError } from '@/lib/api.ts';
import { KINDS_HINT, NO_EFFORT, effortChoice } from '@/lib/models.ts';
import { useModelLabel, useModels, useOllamaModels, useSettings, useUpdateSettings } from '@/lib/queries.ts';
import { applyTheme } from '@/lib/theme.ts';

const headingClass = 'm-0 font-condensed text-title font-semibold tracking-[-0.015em]';

/** Keys whose value differs between the saved settings and the draft. */
export function diffSettings(saved: Settings, draft: Settings): SettingsPatch {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(draft) as (keyof Settings)[]) {
    if (draft[key] !== saved[key]) patch[key] = draft[key];
  }
  return patch as SettingsPatch;
}

export function SettingsPage() {
  const settings = useSettings();
  return (
    <div className="flex flex-1 flex-col overflow-y-auto px-8 py-6">
      <h1 className={headingClass}>Settings</h1>
      {settings.isPending ? <p className="text-muted">กำลังโหลด…</p> : null}
      {settings.isError ? (
        <p role="alert" className="m-0 mt-6 rounded-[8px] border border-err px-3 py-2 text-small">
          โหลด Settings ไม่ได้: {settings.error.message}
        </p>
      ) : null}
      {settings.data ? <SettingsForm data={settings.data} /> : null}
    </div>
  );
}

function SettingsForm({ data }: { data: SettingsResponse }) {
  const update = useUpdateSettings();
  const [draft, setDraft] = useState<Settings>(data.values);
  const [saved, setSaved] = useState(false);
  // A save (here or in another tab, via the event stream) brings new values: start the
  // draft over from them (adjusting state during render, not in an effect).
  const [base, setBase] = useState(data.values);
  if (base !== data.values) {
    setBase(data.values);
    setDraft(data.values);
  }

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setSaved(false);
    setDraft((d) => ({ ...d, [key]: value }));
  };
  const patch = diffSettings(data.values, draft);
  const dirty = Object.keys(patch).length > 0;
  const invalid = !SettingsSchema.safeParse(draft).success;

  const modelLabel = useModelLabel();
  const plannerLevels = effortChoice(useModels().data, draft['planner.model'], draft['planner.effort'], PlannerEffort.options);
  const ollama = useOllamaModels();
  const ollamaOptions = mergeOllamaOptions(data.meta.ollamaModels, ollama.data?.map((m) => m.name) ?? []);

  // noValidate: SettingsSchema checks ranges; the native check would block saving on a step mismatch.
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!dirty || invalid) return;
    update.mutate(patch, { onSuccess: () => setSaved(true) });
  };

  return (
    <form className="mt-6 flex max-w-[760px] flex-col gap-6" onSubmit={submit} aria-label="Settings" noValidate>
      <Section title="Claude">
        <Row label="วิธี auth" hint="subscription ใช้ CLAUDE_CODE_OAUTH_TOKEN และนับเข้า limit ของ plan · API key คิดเงินจาก credit ผ่าน Gateway">
          <RadioGroup
            aria-label="วิธี auth"
            value={draft['claude.auth_mode']}
            onValueChange={(v) => set('claude.auth_mode', v as Settings['claude.auth_mode'])}
          >
            <RadioOption value="subscription" label="Subscription (ค่าเริ่มต้น)" />
            <RadioOption value="api_key" label="API key" />
          </RadioGroup>
          {draft['claude.auth_mode'] === 'api_key' ? (
            <p className="m-0 mt-2 text-small text-muted">
              {data.meta.anthropicApiKeySet ? 'พบ ANTHROPIC_API_KEY ใน .env แล้ว' : 'ยังไม่มี ANTHROPIC_API_KEY ใส่ใน .env แล้ว restart'}
            </p>
          ) : null}
        </Row>
      </Section>

      <Section title="Models">
        <SwitchRow
          label="plan ของฉันรวม Fable"
          hint="ปิดอยู่ = ไม่มีงานไหนเริ่มด้วย Fable ได้ เปิดเมื่อ plan ของคุณมี Fable (Max หรือ Ultra มีให้ถึงครึ่งหนึ่งของ limit รายสัปดาห์)"
          checked={draft['models.fable_included']}
          onChange={(v) => set('models.fable_included', v)}
        />
        <p className="m-0 text-small text-muted">
          เมื่อใช้ส่วนของ Fable ครบแล้ว ระบบหยุดให้ แต่อาจเสียเงินได้ 1 message ก่อนหยุด ถ้าไม่ต้องการเสียเลย ให้ปิด usage credits ใน claude.ai (Settings &gt; Usage)
        </p>
        <ModelList />
      </Section>

      <Section title="Planner">
        <Row label="Model" hint={KINDS_HINT} htmlFor="planner-model">
          <ModelSelect id="planner-model" kinds planner value={draft['planner.model']} original={data.values['planner.model']} onChange={(model) => set('planner.model', model)} />
        </Row>
        <Row label="Effort" htmlFor={plannerLevels.options.length > 0 ? 'planner-effort' : undefined}>
          {plannerLevels.options.length > 0 ? (
            <EffortSelect id="planner-effort" choice={plannerLevels} onChange={(effort) => set('planner.effort', PlannerEffort.parse(effort))} />
          ) : (
            <span className="text-muted">{NO_EFFORT}</span>
          )}
        </Row>
        <SwitchRow
          label="ข้าม Planner เป็นค่าเริ่มต้น"
          hint="เลือกเป็นรายครั้งได้ตอนสร้างงาน"
          checked={draft['planner.skip_by_default']}
          onChange={(v) => set('planner.skip_by_default', v)}
        />
      </Section>

      <Section title="Budget และ limit">
        <NumberRow
          label="Budget ต่อ task (USD)"
          hint="โหมด subscription นับเป็นราคาเทียบ API"
          value={draft['budget.task_usd']}
          step={0.01}
          min={0.01}
          max={1000}
          onChange={(v) => set('budget.task_usd', v)}
        />
        <NumberRow
          label="Budget ต่อวัน (USD)"
          hint="เฉพาะโหมด API key ตัดวันตาม TZ"
          value={draft['budget.daily_usd']}
          step={0.01}
          min={0.01}
          max={10000}
          onChange={(v) => set('budget.daily_usd', v)}
        />
        <NumberRow
          label="ไม่เริ่ม worker ใหม่เมื่อ limit 5 ชั่วโมงเกิน (%)"
          hint="เฉพาะโหมด subscription"
          value={draft['limits.five_hour_pause_pct']}
          min={1}
          max={100}
          onChange={(v) => set('limits.five_hour_pause_pct', v)}
        />
        <SwitchRow
          label="ทำต่อเองเมื่อ limit reset"
          checked={draft['limits.auto_resume']}
          onChange={(v) => set('limits.auto_resume', v)}
        />
      </Section>

      <Section title="Sessions">
        <NumberRow
          label="Worker สูงสุดต่อแผน"
          value={draft['workers.max_per_plan']}
          min={1}
          max={20}
          onChange={(v) => set('workers.max_per_plan', v)}
        />
        <NumberRow
          label="Session ที่รันพร้อมกัน"
          hint="ลดเป็น 2 ถ้าชน limit บ่อย"
          value={draft['sessions.max_concurrent']}
          min={1}
          max={10}
          onChange={(v) => set('sessions.max_concurrent', v)}
        />
        <NumberRow
          label="Auto-compact window (tokens)"
          hint="ต่ำสุด 100,000"
          value={draft['sessions.auto_compact_window']}
          step={10_000}
          min={100_000}
          max={1_000_000}
          onChange={(v) => set('sessions.auto_compact_window', v)}
        />
        <NumberRow
          label="ปิด input ของ session ที่ว่าง (นาที)"
          value={draft['sessions.idle_close_minutes']}
          min={1}
          max={1440}
          onChange={(v) => set('sessions.idle_close_minutes', v)}
        />
        <ReadOnlyRow label="Writer ต่อ workspace" value={String(data.meta.writersPerWorkspace)} hint="อ่านอย่างเดียว: write lock อาศัยค่านี้" />
      </Section>

      <Section title="Ollama">
        <Row label="Model สำหรับ local job" htmlFor="ollama-job">
          <OllamaSelect
            id="ollama-job"
            value={draft['ollama.job_model']}
            options={ollamaOptions}
            onChange={(v) => set('ollama.job_model', v)}
          />
        </Row>
        <Row label="Model สำหรับ worker" htmlFor="ollama-worker" hint="เปิดเมื่อ context ของ Ollama ≥ 64K">
          <OllamaSelect
            id="ollama-worker"
            value={draft['ollama.worker_model']}
            options={ollamaOptions}
            onChange={(v) => set('ollama.worker_model', v)}
          />
        </Row>
        {ollama.isError ? <p className="m-0 text-small text-muted">ดึงรายการ model จาก Ollama ไม่ได้ แสดงเฉพาะที่อยู่ใน models.yaml</p> : null}
        <SwitchRow
          label={`Fallback เป็น ${modelLabel(FIXED_SETTINGS.fallbackModel)} (effort ${FIXED_SETTINGS.fallbackEffort}) เมื่อ Ollama ล่ม`}
          checked={draft['ollama.fallback_enabled']}
          onChange={(v) => set('ollama.fallback_enabled', v)}
        />
      </Section>

      <Section title="หน้าตา">
        <Row label="Theme">
          <RadioGroup
            aria-label="Theme"
            value={draft['ui.theme']}
            onValueChange={(v) => {
              const theme = v as Settings['ui.theme'];
              applyTheme(theme);
              set('ui.theme', theme);
            }}
          >
            <RadioOption value="system" label="ตามระบบ" />
            <RadioOption value="dark" label="Midnight (มืด)" />
            <RadioOption value="light" label="Daylight (สว่าง)" />
          </RadioGroup>
        </Row>
      </Section>

      <Section title="อื่น ๆ">
        <ReadOnlyRow label="รหัสผ่าน" value="ตั้งใน .env (HARNESS_PASSWORD)" hint="แก้ใน .env แล้ว restart cookie เดิมจะใช้ไม่ได้ทันที" />
        <ReadOnlyRow label="ที่เก็บงาน" value={`${FIXED_SETTINGS.workspacesRoot}/<name>`} />
        <ReadOnlyRow label="MCP servers" value={FIXED_SETTINGS.mcpConfigFile} hint="เพิ่ม server ในไฟล์นี้ แล้วผูกกับ agent ผ่าน mcp:" />
        <ReadOnlyRow label="ภาษาภายใน" value={FIXED_SETTINGS.internalLanguage} hint="สรุปแผนและคำตอบสุดท้ายเป็นไทยเสมอ" />
      </Section>

      <div className="sticky bottom-0 flex items-center gap-3 border-t border-line bg-surface py-4">
        <Button type="submit" disabled={!dirty || invalid || update.isPending}>
          {update.isPending ? 'กำลังบันทึก…' : 'บันทึก'}
        </Button>
        <Button
          variant="ghost"
          disabled={!dirty || update.isPending}
          onClick={() => {
            setDraft(data.values);
            applyTheme(data.values['ui.theme']);
          }}
        >
          ยกเลิกการแก้
        </Button>
        <span aria-live="polite" className="text-small text-muted">
          {saved && !dirty ? 'บันทึกแล้ว' : invalid ? 'มีค่าที่อยู่นอกช่วงที่รับได้' : ''}
        </span>
      </div>
      {update.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
          บันทึกไม่ได้: {update.error instanceof ApiRequestError ? update.error.message : String(update.error)}
        </p>
      ) : null}
    </form>
  );
}

/** Models already in models.yaml plus every model pulled in Ollama, as `ollama:<name>` ids. */
export function mergeOllamaOptions(known: { id: string; label: string }[], pulled: string[]): { id: string; label: string }[] {
  const out = new Map(known.map((m) => [m.id, m.label]));
  for (const name of pulled) {
    const id = `ollama:${name}`;
    if (!out.has(id)) out.set(id, name);
  }
  return [...out].map(([id, label]) => ({ id, label }));
}

function OllamaSelect({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string | null;
  options: { id: string; label: string }[];
  onChange: (value: string | null) => void;
}) {
  const all = value && !options.some((o) => o.id === value) ? [...options, { id: value, label: value }] : options;
  return (
    <NativeSelect id={id} value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}>
      <option value="">ไม่ใช้ (ปิด)</option>
      {all.map((m) => (
        <option key={m.id} value={m.id}>
          {m.label}
        </option>
      ))}
    </NativeSelect>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-[12px] border border-line bg-surface p-6">
      <h2 className="m-0 mb-4 font-condensed text-body font-semibold">{title}</h2>
      <div className="flex flex-col gap-5">{children}</div>
    </section>
  );
}

function Row({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] md:gap-6">
      <div>
        {htmlFor ? <Label htmlFor={htmlFor}>{label}</Label> : <span className="font-medium text-ink">{label}</span>}
        {hint ? <p className="m-0 mt-1 text-small text-muted">{hint}</p> : null}
      </div>
      <div>{children}</div>
    </div>
  );
}

function RadioOption({ value, label }: { value: string; label: string }) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <RadioGroupItem value={value} id={id} />
      <Label htmlFor={id} className="cursor-pointer font-normal">
        {label}
      </Label>
    </div>
  );
}

function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <Row label={label} hint={hint} htmlFor={id}>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </Row>
  );
}

function NumberRow({
  label,
  hint,
  value,
  onChange,
  min,
  max,
  step = 1,
}: {
  label: string;
  hint?: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
}) {
  const id = useId();
  const out = !Number.isFinite(value) || value < min || value > max;
  return (
    <Row label={label} hint={hint} htmlFor={id}>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        value={Number.isFinite(value) ? value : ''}
        min={min}
        max={max}
        step={step}
        aria-invalid={out}
        onChange={(e) => onChange(e.target.value === '' ? Number.NaN : Number(e.target.value))}
      />
    </Row>
  );
}

function ReadOnlyRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Row label={label} hint={hint}>
      <p className="m-0 flex min-h-11 items-center rounded-[8px] border border-dashed border-line px-3 font-mono text-small text-muted">{value}</p>
    </Row>
  );
}
