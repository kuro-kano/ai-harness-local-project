import { RefreshCw } from 'lucide-react';
import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { WORKSPACE_NAME_RE } from '@harness/shared';
import type { AuthMode, HealthResponse, SettingsResponse } from '@harness/shared';
import { claudeHealthText, healthLamp, ollamaHealthText } from '@/components/health-text.ts';
import { Lamp } from '@/components/lamp.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { NativeSelect } from '@/components/ui/native-select.tsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.tsx';
import { ApiRequestError } from '@/lib/api.ts';
import { formatBytes } from '@/lib/format.ts';
import { useCreateWorkspace, useHealth, useOllamaModels, useRefreshHealth, useSettings, useUpdateSettings, useWorkspaces } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';

const STEPS = ['Claude', 'Ollama', 'Workspace', 'เสร็จ'] as const;
const headingClass = 'm-0 font-condensed text-title font-semibold tracking-[-0.015em]';
const alertClass = 'm-0 rounded-[8px] border border-err px-3 py-2 text-small';

/** First-run wizard (DESIGN.md "First-run"): health checks, Ollama models, first workspace. */
export function SetupPage() {
  const settings = useSettings();
  const [step, setStep] = useState(0);

  return (
    <div className="flex flex-1 flex-col overflow-y-auto px-8 py-6">
      <h1 className={headingClass}>ตั้งค่าครั้งแรก</h1>
      <ol aria-label="ขั้นตอน" className="m-0 mt-4 flex list-none flex-wrap gap-2 p-0">
        {STEPS.map((name, i) => (
          <li
            key={name}
            aria-current={i === step ? 'step' : undefined}
            className={cn(
              'rounded-full border px-3 py-1 text-small',
              i === step ? 'border-ink text-ink' : i < step ? 'border-line text-ink' : 'border-line text-muted',
            )}
          >
            {i + 1}. {name}
          </li>
        ))}
      </ol>
      <div className="mt-6 max-w-[680px]">
        {settings.isError ? <p role="alert" className={alertClass}>โหลด Settings ไม่ได้: {settings.error.message}</p> : null}
        {settings.isPending ? <p className="text-muted">กำลังโหลด…</p> : null}
        {settings.data ? (
          <>
            {step === 0 ? <ClaudeStep settings={settings.data} onNext={() => setStep(1)} /> : null}
            {step === 1 ? <OllamaStep settings={settings.data} onBack={() => setStep(0)} onNext={() => setStep(2)} /> : null}
            {step === 2 ? <WorkspaceStep onBack={() => setStep(1)} onNext={() => setStep(3)} /> : null}
            {step === 3 ? <FinishStep onBack={() => setStep(2)} /> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

function Card({ title, children, footer }: { title: string; children: ReactNode; footer: ReactNode }) {
  return (
    <section className="flex flex-col gap-5 rounded-[12px] border border-line bg-surface p-8">
      <h2 className="m-0 font-condensed text-card font-semibold">{title}</h2>
      {children}
      <div className="flex flex-wrap items-center gap-3">{footer}</div>
    </section>
  );
}

function HealthLine({ lamp, text, detail }: { lamp: Parameters<typeof Lamp>[0]['lamp']; text: string; detail?: string }) {
  return (
    <div className="flex items-start gap-3 rounded-[8px] border border-line px-4 py-3" title={detail}>
      <Lamp lamp={lamp} className="mt-1.5" />
      <p className="m-0">{text}</p>
    </div>
  );
}

function RefreshButton() {
  const refresh = useRefreshHealth();
  return (
    <Button variant="outline" size="sm" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
      <RefreshCw aria-hidden="true" className={cn('size-4', refresh.isPending && 'animate-spin')} />
      {refresh.isPending ? 'กำลังเช็ค…' : 'เช็คอีกครั้ง'}
    </Button>
  );
}

function ClaudeStep({ settings, onNext }: { settings: SettingsResponse; onNext: () => void }) {
  const health = useHealth();
  const update = useUpdateSettings();
  const mode = settings.values['claude.auth_mode'];
  const id = useId();

  const choose = (value: string) => {
    if (value !== mode) update.mutate({ 'claude.auth_mode': value as AuthMode });
  };

  return (
    <Card
      title="1. Claude"
      footer={
        <>
          <Button onClick={onNext}>ถัดไป</Button>
          <RefreshButton />
        </>
      }
    >
      <RadioGroup aria-label="วิธี auth ของ Claude" value={mode} onValueChange={choose} disabled={update.isPending}>
        <div className="flex items-start gap-3">
          <RadioGroupItem value="subscription" id={`${id}-sub`} className="mt-0.5" />
          <Label htmlFor={`${id}-sub`} className="cursor-pointer font-normal">
            <span className="font-medium">Subscription</span> ใช้ token จาก <code>claude setup-token</code> ใส่ใน{' '}
            <code>CLAUDE_CODE_OAUTH_TOKEN</code> นับเข้า limit ของ plan
          </Label>
        </div>
        <div className="flex items-start gap-3">
          <RadioGroupItem value="api_key" id={`${id}-key`} className="mt-0.5" />
          <Label htmlFor={`${id}-key`} className="cursor-pointer font-normal">
            <span className="font-medium">API key</span> ใช้ <code>ANTHROPIC_API_KEY</code> จาก Claude Console คิดเงินจาก credit
          </Label>
        </div>
      </RadioGroup>
      {update.isError ? <p role="alert" className={alertClass}>เปลี่ยนโหมดไม่ได้: {update.error.message}</p> : null}
      <ClaudeHealth health={health.data} pending={health.isPending} error={health.isError} />
    </Card>
  );
}

function ClaudeHealth({ health, pending, error }: { health: HealthResponse | undefined; pending: boolean; error: boolean }) {
  if (pending) return <HealthLine lamp="queue" text="กำลังเช็ค Claude…" />;
  if (error || !health) return <HealthLine lamp="err" text="เช็คสถานะไม่ได้ ลองกดเช็คอีกครั้ง" />;
  return <HealthLine lamp={healthLamp(health.claude.state)} text={claudeHealthText(health.claude).long} detail={health.claude.detail} />;
}

function OllamaStep({ settings, onBack, onNext }: { settings: SettingsResponse; onBack: () => void; onNext: () => void }) {
  const health = useHealth();
  const reachable = health.data?.ollama.state === 'ok' || health.data?.ollama.state === 'warn';
  const models = useOllamaModels(reachable);
  const update = useUpdateSettings();
  const [job, setJob] = useState(settings.values['ollama.job_model'] ?? '');
  const [worker, setWorker] = useState(settings.values['ollama.worker_model'] ?? '');
  const jobId = useId();
  const workerId = useId();

  const pulled = models.data ?? [];
  const save = (e: FormEvent) => {
    e.preventDefault();
    update.mutate({ 'ollama.job_model': job || null, 'ollama.worker_model': worker || null }, { onSuccess: onNext });
  };

  return (
    <form onSubmit={save}>
      <Card
        title="2. Ollama"
        footer={
          <>
            <Button type="submit" disabled={update.isPending}>
              {update.isPending ? 'กำลังบันทึก…' : job ? 'บันทึกแล้วไปต่อ' : 'ข้ามไปก่อน'}
            </Button>
            <Button variant="ghost" onClick={onBack}>
              ย้อนกลับ
            </Button>
            <RefreshButton />
          </>
        }
      >
        {health.data ? (
          <HealthLine
            lamp={healthLamp(health.data.ollama.state)}
            text={ollamaHealthText(health.data.ollama).long}
            detail={health.data.ollama.detail}
          />
        ) : (
          <HealthLine lamp="queue" text="กำลังเช็ค Ollama…" />
        )}
        {reachable && models.isSuccess && pulled.length === 0 ? (
          <p className="m-0 text-muted">
            ยังไม่มี model ใน Ollama รัน <code>ollama pull &lt;model&gt;</code> บน Windows แล้วกดเช็คอีกครั้ง
          </p>
        ) : null}
        {models.isError ? <p role="alert" className={alertClass}>ดึงรายการ model ไม่ได้: {models.error.message}</p> : null}
        {pulled.length > 0 ? (
          <>
            <div className="flex flex-col gap-2">
              <Label htmlFor={jobId}>Model สำหรับ local job</Label>
              <NativeSelect id={jobId} value={job} onChange={(e) => setJob(e.target.value)}>
                <option value="">ยังไม่เลือก</option>
                {pulled.map((m) => (
                  <option key={m.name} value={`ollama:${m.name}`}>
                    {m.name}
                    {m.parameterSize ? ` · ${m.parameterSize}` : ''}
                    {m.sizeBytes ? ` · ${formatBytes(m.sizeBytes)}` : ''}
                  </option>
                ))}
              </NativeSelect>
              <p className="m-0 text-small text-muted">ตั้ง context length ใน Ollama อย่างน้อย 16K</p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={workerId}>Model สำหรับ worker (ไม่บังคับ)</Label>
              <NativeSelect id={workerId} value={worker} onChange={(e) => setWorker(e.target.value)}>
                <option value="">ไม่ใช้ (ปิด)</option>
                {pulled.map((m) => (
                  <option key={m.name} value={`ollama:${m.name}`}>
                    {m.name}
                  </option>
                ))}
              </NativeSelect>
              <p className="m-0 text-small text-muted">เปิดเมื่อ context ของ Ollama ≥ 64K</p>
            </div>
          </>
        ) : null}
        {update.isError ? <p role="alert" className={alertClass}>บันทึกไม่ได้: {update.error.message}</p> : null}
      </Card>
    </form>
  );
}

function WorkspaceStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const workspaces = useWorkspaces();
  const create = useCreateWorkspace();
  const [name, setName] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const id = useId();
  const valid = WORKSPACE_NAME_RE.test(name);
  const existing = workspaces.data ?? [];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    create.mutate(name, {
      onSuccess: (result) => {
        setName('');
        setMessage(
          result.created
            ? `สร้าง ${result.workspace.name} แล้ว${result.gitInitialized ? ' พร้อม git init' : ''}`
            : `ใช้โฟลเดอร์ ${result.workspace.name} ที่มีอยู่แล้ว`,
        );
      },
    });
  };

  return (
    <form onSubmit={submit} noValidate>
      <Card
        title="3. Workspace แรก"
        footer={
          <>
            <Button onClick={onNext} disabled={existing.length === 0}>
              ถัดไป
            </Button>
            <Button variant="ghost" onClick={onBack}>
              ย้อนกลับ
            </Button>
          </>
        }
      >
        <p className="m-0 text-muted">
          workspace คือโฟลเดอร์ใน <code>~/harness/workspaces/</code> ถ้ามีงานอยู่แล้ว clone หรือย้ายเข้ามาก่อนแล้วใส่ชื่อโฟลเดอร์เดิม
        </p>
        <div className="flex flex-col gap-2">
          <Label htmlFor={id}>ชื่อ workspace</Label>
          <div className="flex gap-3">
            <Input
              id={id}
              value={name}
              placeholder="my-project"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={name !== '' && !valid}
              aria-describedby={`${id}-hint`}
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" variant="outline" disabled={!valid || create.isPending}>
              {create.isPending ? 'กำลังสร้าง…' : 'สร้าง'}
            </Button>
          </div>
          <p id={`${id}-hint`} className="m-0 text-small text-muted">
            ตัวพิมพ์เล็ก ตัวเลข . _ - ยาวไม่เกิน 64 ตัว
          </p>
        </div>
        {create.isError ? (
          <p role="alert" className={alertClass}>
            {create.error instanceof ApiRequestError && create.error.status === 503
              ? 'runner ไม่ได้เชื่อมต่อ สร้าง workspace ไม่ได้ ดู log ด้วย docker compose logs runner'
              : `สร้างไม่ได้: ${create.error.message}`}
          </p>
        ) : null}
        {message ? (
          <p aria-live="polite" className="m-0 text-small">
            {message}
          </p>
        ) : null}
        {existing.length > 0 ? (
          <div>
            <p className="m-0 mb-2 font-medium">มีแล้ว</p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {existing.map((w) => (
                <li key={w.id} className="font-mono text-small">
                  {w.name}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Card>
    </form>
  );
}

function FinishStep({ onBack }: { onBack: () => void }) {
  const update = useUpdateSettings();
  const navigate = useNavigate();
  const health = useHealth();
  const claude = health.data?.claude;
  const ollama = health.data?.ollama;

  return (
    <Card
      title="4. พร้อมใช้งาน"
      footer={
        <>
          <Button
            disabled={update.isPending}
            onClick={() => update.mutate({ 'setup.completed': true }, { onSuccess: () => navigate('/', { replace: true }) })}
          >
            เริ่มใช้ Harness
          </Button>
          <Button variant="ghost" onClick={onBack}>
            ย้อนกลับ
          </Button>
        </>
      }
    >
      {claude ? <HealthLine lamp={healthLamp(claude.state)} text={claudeHealthText(claude).short} /> : null}
      {ollama ? <HealthLine lamp={healthLamp(ollama.state)} text={ollamaHealthText(ollama).short} /> : null}
      <p className="m-0 text-muted">เปลี่ยนค่าเหล่านี้ได้ทีหลังที่หน้า Settings</p>
      {update.isError ? <p role="alert" className={alertClass}>บันทึกไม่ได้: {update.error.message}</p> : null}
    </Card>
  );
}
