import { useId, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { canRunAs } from '@harness/shared';
import type { AgentDto, CreateTaskRequest, PlannerEffort, Settings, WorkspaceDto } from '@harness/shared';
import { EmptyState } from '@/components/empty-state.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { NativeSelect } from '@/components/ui/native-select.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { errorText } from '@/lib/error-text.ts';
import { parseUsd } from '@/lib/format.ts';
import { useAgents, useCreateTask, useModelLabel, useSettings, useWorkspaces } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';

const DEFAULT_AGENT = 'assistant';

const EFFORTS: readonly PlannerEffort[] = ['xhigh', 'high'];
const EFFORT_HINT: Record<PlannerEffort, string> = {
  xhigh: 'ร่างละเอียดที่สุด เหมาะกับงานหลายขั้น',
  high: 'เร็วและถูกกว่า เหมาะกับงานตรงไปตรงมา',
};

/** Agents that can run as main, for the skip path. One with warnings is listed too: app says what is missing. */
export const mainAgents = (agents: readonly AgentDto[]) => agents.filter((a) => a.state !== 'error' && a.frontmatter && a.frontmatter.role !== 'worker');

/**
 * What the Planner can put in a plan, as main or as a worker: the agents a session can start as (no
 * warnings, like `AgentsService.ready()`). None when no agent can be main, which every plan needs.
 */
export const plannerAgents = (agents: readonly AgentDto[]) => {
  const ready = agents.filter((a) => a.state === 'valid' && a.frontmatter);
  return ready.some((a) => canRunAs(a.frontmatter!.role, 'main')) ? ready : [];
};

/** New task (docs/ui NewTask.dc.html): the Planner drafts a plan first, unless "ข้าม Planner" is on. */
export function NewTaskPage() {
  const agents = useAgents();
  const workspaces = useWorkspaces();
  const settings = useSettings();
  const failed = agents.error ?? workspaces.error ?? settings.error;
  return (
    <div className="box-border flex max-w-[760px] flex-col gap-7 px-8 pt-14 pb-12">
      <header>
        <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">งานใหม่</h1>
        <p className="mt-2 mb-0 max-w-[60ch] text-body leading-[1.65] text-muted">
          เล่าสิ่งที่อยากให้ทำ Planner จะร่างแผน เลือก agent และ model ให้ แล้วรอคุณยืนยันก่อนเริ่ม
        </p>
      </header>
      {failed ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
          โหลดข้อมูลไม่ได้: {errorText(failed)}
        </p>
      ) : !agents.data || !workspaces.data || !settings.data ? (
        <p className="m-0 text-muted">กำลังโหลด…</p>
      ) : workspaces.data.length === 0 ? (
        <EmptyState title="ยังไม่มี workspace">
          งานต้องมีโฟลเดอร์ให้ agent ทำงาน สร้างได้ที่ <Link to="/workspaces">Workspaces</Link>
        </EmptyState>
      ) : mainAgents(agents.data).length === 0 ? (
        <EmptyState title="ไม่มี agent ที่เป็น main ได้">
          แก้ AGENT.md ให้ role เป็น main หรือ both ที่หน้า <Link to="/agents">Agents</Link>
        </EmptyState>
      ) : (
        <NewTaskForm agents={agents.data} workspaces={workspaces.data} settings={settings.data.values} />
      )}
    </div>
  );
}

function NewTaskForm({ agents, workspaces, settings }: { agents: AgentDto[]; workspaces: WorkspaceDto[]; settings: Settings }) {
  const modelLabel = useModelLabel();
  const id = useId();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const create = useCreateTask();
  const runnable = mainAgents(agents);
  const [request, setRequest] = useState('');
  const [workspaceId, setWorkspaceId] = useState(() => (workspaces.find((w) => w.name === params.get('workspace')) ?? workspaces[0]!).id);
  const [skip, setSkip] = useState(settings['planner.skip_by_default']);
  const [effort, setEffort] = useState(settings['planner.effort']);
  const [agentName, setAgentName] = useState(() => (runnable.find((a) => a.name === DEFAULT_AGENT) ?? runnable[0]!).name);
  const [budget, setBudget] = useState(settings['budget.task_usd'].toFixed(2));
  const budgetUsd = parseUsd(budget);
  const agent = runnable.find((a) => a.name === agentName);
  const workspace = workspaces.find((w) => w.id === workspaceId);
  const billed = settings['claude.auth_mode'] === 'api_key';
  const ready = request.trim() !== '' && budgetUsd !== null && !create.isPending;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    const body: CreateTaskRequest = skip
      ? { request, workspaceId, budgetUsd, skipPlanner: true, agent: agentName }
      : { request, workspaceId, budgetUsd, plannerEffort: effort };
    create.mutate(body, { onSuccess: ({ taskId }) => void navigate(`/tasks/${taskId}`) });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    if (!e.repeat) submit();
  };

  return (
    <>
      <form onSubmit={submit} onKeyDown={onKeyDown} noValidate className="flex flex-col gap-5">
        <Field id={`${id}-request`} label="อยากให้ทำอะไร">
          <Textarea
            id={`${id}-request`}
            rows={6}
            autoFocus
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            placeholder="เช่น หา endpoint ใน api-server ที่ยังไม่มี rate limit แล้วเสนอวิธีแก้พร้อม test"
            className="min-h-44 resize-y rounded-[12px] px-4 py-3.5 text-body leading-[1.6]"
          />
        </Field>
        <div className="flex flex-wrap items-start gap-x-5 gap-y-4">
          <Field id={`${id}-workspace`} label="Workspace" className="flex-[1_1_200px]" hint={`~/harness/workspaces/${workspace?.name ?? ''}`}>
            <NativeSelect id={`${id}-workspace`} value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} className="text-body">
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field
            id={`${id}-budget`}
            label="Budget ของงาน (USD)"
            className="flex-[0_1_170px]"
            hint={budgetUsd === null ? 'ใส่ตัวเลขมากกว่า 0 ไม่เกิน 1000' : billed ? 'คิดเงินจาก credit ของ API' : 'เทียบราคา API ไม่ได้เรียกเก็บ'}
          >
            <Input
              id={`${id}-budget`}
              inputMode="decimal"
              value={budget}
              aria-invalid={budgetUsd === null}
              aria-describedby={`${id}-budget-hint`}
              onChange={(e) => setBudget(e.target.value)}
              className="text-body tabular-nums"
            />
          </Field>
          {skip ? (
            <Field id={`${id}-agent`} label="Agent" className="flex-[1_1_220px]" hint="เฉพาะ agent ที่เป็น main ได้">
              <NativeSelect id={`${id}-agent`} value={agentName} onChange={(e) => setAgentName(e.target.value)} className="text-body">
                {runnable.map((a) => (
                  <option key={a.name} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : (
            <div role="group" aria-labelledby={`${id}-effort`} aria-describedby={`${id}-effort-hint`} className="min-w-0 flex-[1_1_220px]">
              <span id={`${id}-effort`} className="mb-2 block font-semibold">
                Planner effort
              </span>
              <div className="inline-flex gap-[3px] rounded-[8px] border border-line p-[3px]">
                {EFFORTS.map((e) => (
                  <button
                    key={e}
                    type="button"
                    aria-pressed={effort === e}
                    onClick={() => setEffort(e)}
                    className={cn('min-h-9 cursor-pointer rounded-[6px] border-0 px-4 font-medium', effort === e ? 'bg-ink text-on-ink' : 'bg-transparent text-ink hover:bg-sunken')}
                  >
                    {e}
                  </button>
                ))}
              </div>
              <p id={`${id}-effort-hint`} className="mt-1.5 mb-0 text-small text-muted">
                {EFFORT_HINT[effort]}
              </p>
            </div>
          )}
        </div>

        <div className="flex max-w-[62ch] items-start gap-3">
          <Switch id={`${id}-skip`} checked={skip} onCheckedChange={setSkip} aria-describedby={`${id}-skip-hint`} className="mt-0.5" />
          <div>
            <Label htmlFor={`${id}-skip`} className="block cursor-pointer font-semibold">
              ข้าม Planner
            </Label>
            <p id={`${id}-skip-hint`} className="m-0 text-small text-muted">
              ส่งงานตรงถึง agent ที่เลือก ไม่เสียค่าร่างแผน เหมาะกับงานสั้นที่สั่งชัดแล้ว
            </p>
          </div>
        </div>

        {skip && agent?.frontmatter ? (
          <p className="m-0 max-w-[68ch] text-muted">
            <strong className="font-semibold text-ink">{agent.name}</strong> {agent.frontmatter.description} ใช้ {modelLabel(agent.frontmatter.model)}
            {agent.frontmatter.effort ? ` effort ${agent.frontmatter.effort}` : ''}{' '}
            <Link to={`/agents/${agent.name}`}>{agent.state === 'warning' ? 'มีคำเตือน ดูก่อนเริ่ม' : 'ดู AGENT.md'}</Link>
          </p>
        ) : null}
        {create.isError ? (
          <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
            {skip ? 'เริ่มงานไม่ได้' : 'ส่งให้ Planner ไม่ได้'}: {errorText(create.error)}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <Button type="submit" disabled={!ready} className="font-semibold">
            {create.isPending ? (skip ? 'กำลังเริ่ม…' : 'กำลังส่งให้ Planner…') : skip ? 'เริ่มงาน' : 'ร่างแผน'}
            <kbd className="rounded-[4px] bg-[color-mix(in_srgb,currentColor_22%,transparent)] px-1.5 font-sans text-small font-medium">Ctrl+Enter</kbd>
          </Button>
          <span className="text-small text-muted">
            {skip ? 'เริ่มทันทีด้วย agent ที่เลือก ไม่มีค่าร่างแผน' : `Planner ใช้ ${modelLabel(settings['planner.model'])} ค่าร่างแผนนับรวมใน budget ของงาน`}
          </span>
        </div>
      </form>
      <PlannerAgents agents={agents} />
    </>
  );
}

/** The agents beside the form: what the Planner chooses from. */
function PlannerAgents({ agents }: { agents: AgentDto[] }) {
  const modelLabel = useModelLabel();
  const id = useId();
  const listed = plannerAgents(agents);
  const warned = agents.filter((a) => a.state === 'warning').length;
  return (
    <section aria-labelledby={id} className="border-t border-hair pt-6">
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <h2 id={id} className="m-0 text-body font-semibold">
          Agents ที่ Planner เลือกได้
        </h2>
        <Link to="/agents" className="text-small">
          จัดการ agents
        </Link>
      </div>
      {listed.length === 0 ? (
        <p className="m-0 py-2.5 text-muted">ยังไม่มี agent ที่ Planner ให้เป็น main ได้ แก้ AGENT.md ที่หน้า Agents ก่อนร่างแผน</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {listed.map((a) => (
            <li key={a.name} className="grid grid-cols-[112px_minmax(0,1fr)_auto] items-baseline gap-3 border-b border-hair py-2.5">
              <strong className="truncate font-semibold" title={a.name}>
                {a.name}
              </strong>
              <span className="text-muted">{a.frontmatter?.description}</span>
              <span className="whitespace-nowrap">{a.frontmatter ? modelLabel(a.frontmatter.model) : ''}</span>
            </li>
          ))}
        </ul>
      )}
      {warned > 0 ? <p className="mt-2 mb-0 text-small text-muted">อีก {warned} agent มีคำเตือน Planner จึงไม่เลือก ดูที่หน้า Agents</p> : null}
    </section>
  );
}

function Field({ id, label, hint, className, children }: { id: string; label: string; hint?: string; className?: string; children: ReactNode }) {
  return (
    <div className={className}>
      <Label htmlFor={id} className="mb-2 block font-semibold">
        {label}
      </Label>
      {children}
      {hint ? (
        <p id={`${id}-hint`} className="mt-1.5 mb-0 text-small [overflow-wrap:anywhere] text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
