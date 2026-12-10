import { useId, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { AgentDto, WorkspaceDto } from '@harness/shared';
import { EmptyState } from '@/components/empty-state.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { NativeSelect } from '@/components/ui/native-select.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { errorText } from '@/lib/error-text.ts';
import { modelLabel, parseUsd } from '@/lib/format.ts';
import { useAgents, useCreateTask, useSettings, useWorkspaces } from '@/lib/queries.ts';

const DEFAULT_AGENT = 'assistant';

/** Agents that can run as main. One with warnings is listed too: app says what is missing. */
export const mainAgents = (agents: readonly AgentDto[]) => agents.filter((a) => a.state !== 'error' && a.frontmatter && a.frontmatter.role !== 'worker');

/** New task (docs/ui NewTask.dc.html). Until P2 it always takes the skip-Planner path. */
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
          เล่าสิ่งที่อยากให้ทำ แล้วเลือก agent ที่จะทำ ตอนนี้ทุกงานข้าม Planner และเริ่มทันที การร่างแผนก่อนเริ่มมาใน Phase 2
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
        <NewTaskForm
          agents={mainAgents(agents.data)}
          workspaces={workspaces.data}
          defaultBudget={settings.data.values['budget.task_usd']}
          billed={settings.data.values['claude.auth_mode'] === 'api_key'}
        />
      )}
    </div>
  );
}

function NewTaskForm({ agents, workspaces, defaultBudget, billed }: { agents: AgentDto[]; workspaces: WorkspaceDto[]; defaultBudget: number; billed: boolean }) {
  const id = useId();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const create = useCreateTask();
  const [request, setRequest] = useState('');
  const [workspaceId, setWorkspaceId] = useState(() => (workspaces.find((w) => w.name === params.get('workspace')) ?? workspaces[0]!).id);
  const [agentName, setAgentName] = useState(() => (agents.find((a) => a.name === DEFAULT_AGENT) ?? agents[0]!).name);
  const [budget, setBudget] = useState(defaultBudget.toFixed(2));
  const budgetUsd = parseUsd(budget);
  const agent = agents.find((a) => a.name === agentName);
  const workspace = workspaces.find((w) => w.id === workspaceId);
  const ready = request.trim() !== '' && budgetUsd !== null && !create.isPending;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    // The Planner comes to New task in P2 step 6; until then every task skips it.
    create.mutate({ request, workspaceId, skipPlanner: true, agent: agentName, budgetUsd }, { onSuccess: ({ taskId }) => void navigate(`/tasks/${taskId}`) });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    if (!e.repeat) submit();
  };

  return (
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
        <Field id={`${id}-agent`} label="Agent" className="flex-[1_1_220px]" hint="เฉพาะ agent ที่เป็น main ได้">
          <NativeSelect id={`${id}-agent`} value={agentName} onChange={(e) => setAgentName(e.target.value)} className="text-body">
            {agents.map((a) => (
              <option key={a.name} value={a.name}>
                {a.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </div>
      {agent?.frontmatter ? (
        <p className="m-0 max-w-[68ch] text-muted">
          <strong className="font-semibold text-ink">{agent.name}</strong> {agent.frontmatter.description} ใช้ {modelLabel(agent.frontmatter.model)}
          {agent.frontmatter.effort ? ` effort ${agent.frontmatter.effort}` : ''}{' '}
          <Link to={`/agents/${agent.name}`}>{agent.state === 'warning' ? 'มีคำเตือน ดูก่อนเริ่ม' : 'ดู AGENT.md'}</Link>
        </p>
      ) : null}
      {create.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
          เริ่มงานไม่ได้: {errorText(create.error)}
        </p>
      ) : null}
      <div>
        <Button type="submit" disabled={!ready} className="font-semibold">
          {create.isPending ? 'กำลังเริ่ม…' : 'เริ่มงาน'}
          <kbd className="rounded-[4px] bg-[color-mix(in_srgb,currentColor_22%,transparent)] px-1.5 font-sans text-small font-medium">Ctrl+Enter</kbd>
        </Button>
      </div>
    </form>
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
