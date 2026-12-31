import { Suspense, lazy, useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { NavLink, useNavigate, useParams } from 'react-router';
import { AGENT_NAME_RE, Effort } from '@harness/shared';
import type { AgentDto, AgentIssue, AgentState, Lamp as LampKind, ValidateAgentResponse } from '@harness/shared';
import { EmptyState } from '@/components/empty-state.tsx';
import { Lamp } from '@/components/lamp.tsx';
import { EffortSelect, ModelSelect } from '@/components/model-picker.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { NativeSelect } from '@/components/ui/native-select.tsx';
import { readAgentModel, sameText, writeAgentModel } from '@/lib/agent-text.ts';
import { ApiRequestError } from '@/lib/api.ts';
import { errorText } from '@/lib/error-text.ts';

import { KINDS_HINT, effortChoice } from '@/lib/models.ts';
import { useAgent, useAgents, useModelLabel, useModels, useSaveAgent, validateAgent } from '@/lib/queries.ts';
import { useUi } from '@/stores/ui.ts';

const AgentEditor = lazy(() => import('@/components/agent-editor.tsx'));

const STATE: Record<AgentState, { lamp: LampKind; text: string }> = {
  valid: { lamp: 'run', text: 'ใช้ได้' },
  warning: { lamp: 'hold', text: 'มีคำเตือน' },
  error: { lamp: 'err', text: 'มีข้อผิดพลาด' },
};

/** A new agent starts with the least: it reads, and asks before anything else. */
export const agentTemplate = (name: string) => `---
name: ${name}
description: What this agent does, in one sentence.
role: both                   # main | worker | both
model: sonnet                # or a full model ID, or ollama:<model> without effort
effort: medium               # low | medium | high | xhigh | max
system_prompt: custom        # custom | claude_code
tools: [Read, Glob, Grep]    # or claude_code
allow: []                    # file tools need a path, for example "Edit(./**)"
deny: []
permission_mode: default     # default | acceptEdits | dontAsk
mcp: []
max_turns: 40
budget_usd: 5.00
---
# Role
You are ...

# How to work
1. ...

# Report
Say what you did and name anything left open. When you are talking to the user directly, write this in Thai.
`;

/** Agents: the list with its state, and AGENT.md in Monaco with live validation. */
export function AgentsPage() {
  const { name } = useParams();
  const agents = useAgents();
  const drafts = useUi((s) => s.agentDrafts);
  const unsaved = Object.keys(drafts).length > 0;
  const known = new Set(agents.data?.map((a) => a.name));
  const added = Object.keys(drafts).filter((n) => agents.data && !known.has(n));

  // Drafts survive other pages of the app, but not closing the tab.
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  return (
    <div className="flex flex-1 flex-col gap-6 px-8 py-6">
      <header>
        <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">Agents</h1>
        <p className="mt-1.5 mb-0 max-w-[72ch] text-muted">
          แต่ละ agent คือไฟล์ <code className="font-mono">agents/&lt;ชื่อ&gt;/AGENT.md</code> การแก้มีผลกับ session ใหม่เท่านั้น session ที่เริ่มแล้วใช้ค่าเดิม
        </p>
      </header>
      <div className="flex flex-wrap items-start gap-8">
        <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-6">
          {agents.isPending ? <p className="m-0 text-muted">กำลังโหลด…</p> : null}
          {agents.isError ? <p role="alert">โหลดรายการไม่ได้: {errorText(agents.error)}</p> : null}
          <nav aria-label="รายการ agent" className="flex flex-col gap-0.5">
            {agents.data?.map((agent) => (
              <AgentLink key={agent.name} name={agent.name} agent={agent} unsaved={agent.name in drafts} />
            ))}
            {added.map((n) => (
              <AgentLink key={n} name={n} unsaved />
            ))}
          </nav>
          {agents.data ? <NewAgent taken={[...known, ...added]} /> : null}
        </div>
        <div className="min-w-0 flex-[3_1_520px]">
          {name ? <AgentFile key={name} name={name} /> : <EmptyState title="เลือก agent">ดูและแก้ AGENT.md ของ agent ที่เลือก</EmptyState>}
        </div>
      </div>
    </div>
  );
}

function AgentLink({ name, agent, unsaved }: { name: string; agent?: AgentDto; unsaved: boolean }) {
  const modelLabel = useModelLabel();
  const { lamp, text } = agent ? STATE[agent.state] : { lamp: 'queue' as const, text: 'agent ใหม่' };
  const about = [text, agent?.frontmatter?.role, agent?.frontmatter && modelLabel(agent.frontmatter.model), unsaved && 'ยังไม่บันทึก'];
  return (
    <NavLink
      to={`/agents/${name}`}
      className="flex gap-2.5 rounded-[8px] px-3 py-2.5 text-ink no-underline hover:bg-sunken hover:text-ink aria-[current=page]:bg-sunken"
    >
      <Lamp lamp={lamp} className="mt-[7px]" />
      <span className="flex min-w-0 flex-col">
        <span className="font-medium">{name}</span>
        <span className="text-small text-muted">{about.filter(Boolean).join(', ')}</span>
      </span>
    </NavLink>
  );
}

function NewAgent({ taken }: { taken: string[] }) {
  const id = useId();
  const navigate = useNavigate();
  const setDraft = useUi((s) => s.setAgentDraft);
  const [name, setName] = useState('');
  const exists = taken.includes(name);
  const valid = AGENT_NAME_RE.test(name) && !exists;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    setDraft(name, { content: agentTemplate(name), base: null });
    setName('');
    void navigate(`/agents/${name}`);
  };
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2">
      <Label htmlFor={id}>agent ใหม่</Label>
      <div className="flex gap-3">
        <Input
          id={id}
          value={name}
          placeholder="my-agent"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={name !== '' && !valid}
          aria-describedby={`${id}-hint`}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" variant="outline" disabled={!valid}>
          เริ่มจากแม่แบบ
        </Button>
      </div>
      <p id={`${id}-hint`} className="m-0 text-small text-muted">
        {exists ? 'มี agent ชื่อนี้แล้ว' : 'ตัวพิมพ์เล็ก ตัวเลข และ - ขึ้นต้นด้วยตัวอักษร ไม่เกิน 40 ตัว'}
      </p>
    </form>
  );
}

function AgentFile({ name }: { name: string }) {
  const agent = useAgent(name);
  const draft = useUi((s) => s.agentDrafts[name]);
  const setDraft = useUi((s) => s.setAgentDraft);
  const save = useSaveAgent(name);
  // A new agent has no file yet.
  const missing = agent.error instanceof ApiRequestError && agent.error.status === 404;
  const saved = missing ? null : agent.data?.content;
  const content = draft?.content ?? saved ?? null;
  const check = useValidation(name, content);

  if (content === null) {
    if (agent.isPending) return <p className="m-0 text-muted">กำลังโหลด AGENT.md…</p>;
    return <EmptyState title={missing ? `ไม่มี agent ชื่อ ${name}` : 'โหลด AGENT.md ไม่ได้'}>{missing ? 'เลือก agent จากรายการ หรือสร้างใหม่' : errorText(agent.error)}</EmptyState>;
  }

  const dirty = draft !== undefined;
  const changedOnDisk = draft !== undefined && saved !== undefined && saved !== draft.base;
  const canSave = dirty && check.result !== null && check.result.state !== 'error' && !save.isPending;
  const change = (text: string) => {
    if (save.isSuccess || save.isError) save.reset();
    // Back at the file, also when only the editor's line ends differ: nothing to save.
    setDraft(name, typeof saved === 'string' && sameText(text, saved) ? null : { content: text, base: draft ? draft.base : (saved ?? null) });
  };
  const submit = () => {
    if (!canSave) return;
    // What was typed while saving stays a draft, now based on the saved text.
    save.mutate(content, {
      onSuccess: () => {
        const now = useUi.getState().agentDrafts[name];
        setDraft(name, now && now.content !== content ? { content: now.content, base: content } : null);
      },
    });
  };

  return (
    <section aria-label={`AGENT.md ของ ${name}`} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="m-0 mr-auto text-card font-semibold">{name}</h2>
        {dirty ? (
          <Button variant="ghost" disabled={save.isPending} onClick={() => setDraft(name, null)}>
            ทิ้งที่แก้
          </Button>
        ) : null}
        <Button disabled={!canSave} onClick={submit}>
          {save.isPending ? 'กำลังบันทึก…' : 'บันทึก'}
        </Button>
      </div>
      {changedOnDisk ? (
        <p role="status" className="m-0 rounded-[8px] border border-warn px-3 py-2">
          ไฟล์นี้เปลี่ยนไปหลังจากคุณเริ่มแก้ ถ้าบันทึกจะทับของใหม่ กดทิ้งที่แก้เพื่อดูของใหม่
        </p>
      ) : null}
      <AgentModelPicker content={content} saved={saved ?? content} readable={check.readable} onChange={change} />
      <Suspense fallback={<p className="m-0 text-muted">กำลังโหลด editor…</p>}>
        <AgentEditor value={content} label={`AGENT.md ของ ${name}`} issues={check.issues} onChange={change} onSave={submit} />
      </Suspense>
      {save.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
          บันทึกไม่ได้: {errorText(save.error)}
        </p>
      ) : null}
      <div aria-live="polite" className="flex flex-col gap-1">
        {check.error ? <p className="m-0">ตรวจไม่ได้: {check.error}</p> : null}
        {!check.error && !check.result ? <p className="m-0 text-muted">กำลังตรวจ…</p> : null}
        {save.isSuccess && !dirty ? <p className="m-0">บันทึกแล้ว มีผลกับ session ใหม่</p> : check.result?.issues.length === 0 ? <p className="m-0 text-muted">ไม่พบปัญหา</p> : null}
        <Issues issues={check.issues} />
      </div>
    </section>
  );
}

/** The model and the effort of the text in the editor, which it follows. A pick changes only their two lines, and like typing it is saved only with บันทึก. */
function AgentModelPicker({ content, saved, readable, onChange }: { content: string; saved: string; readable: boolean; onChange: (text: string) => void }) {
  const models = useModels().data;
  const id = useId();
  const now = readAgentModel(content);
  const before = readAgentModel(saved);
  const problem = 'problem' in now ? now.problem : readable ? null : 'YAML ใน front matter ผิด ดูปัญหาใต้ editor';
  const model = 'problem' in now ? '' : (now.model ?? '');
  const levels = effortChoice(models, model, 'problem' in now ? null : (Effort.safeParse(now.effort).data ?? null));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <div className="min-w-0 flex-[0_1_340px]">
          <Label htmlFor={`${id}-model`} className="mb-1.5 block">
            Model
          </Label>
          {problem ? (
            <NativeSelect id={`${id}-model`} disabled aria-describedby={`${id}-hint`} value="">
              <option value="">{model || 'อ่านไม่ได้'}</option>
            </NativeSelect>
          ) : (
            <ModelSelect
              id={`${id}-model`}
              kinds
              unlisted
              value={model}
              original={'problem' in before ? undefined : (before.model ?? undefined)}
              aria-describedby={`${id}-hint`}
              onChange={(next) => onChange(writeAgentModel(content, { model: next }))}
            />
          )}
        </div>
        {!problem && model && levels.options.length > 0 ? (
          <div className="flex-none">
            <Label htmlFor={`${id}-effort`} className="mb-1.5 block">
              Effort
            </Label>
            <EffortSelect id={`${id}-effort`} choice={levels} onChange={(effort) => onChange(writeAgentModel(content, { effort }))} />
          </div>
        ) : null}
      </div>
      <p id={`${id}-hint`} className="m-0 text-small text-muted">
        {problem ? `เลือกตรงนี้ไม่ได้: ${problem} แก้ใน editor ก่อน` : KINDS_HINT}
      </p>
    </div>
  );
}

function Issues({ issues }: { issues: readonly AgentIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul aria-label="ปัญหาใน AGENT.md" className="m-0 flex list-none flex-col gap-1 p-0">
      {issues.map((issue, i) => (
        <li key={i} className="flex gap-2.5">
          <Lamp small lamp={issue.severity === 'error' ? 'err' : 'hold'} className="mt-[7px]" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <strong className="font-semibold">{issue.severity === 'error' ? 'ผิดพลาด' : 'คำเตือน'}</strong>
            {issue.line ? ` บรรทัด ${issue.line}` : ''}: {issue.message}
          </span>
        </li>
      ))}
    </ul>
  );
}

const VALIDATE_DELAY_MS = 300;

const NO_ISSUES: readonly AgentIssue[] = [];

type Validation = {
  /** Null until this exact text is checked. */
  result: ValidateAgentResponse | null;
  /** Both of the last check, so that they do not blink while the user types. `readable`: whether the front matter can be read at all. */
  issues: readonly AgentIssue[];
  readable: boolean;
  error: string | null;
};

/** Checks the text a moment after the last change. */
function useValidation(name: string, content: string | null): Validation {
  const [last, setLast] = useState<{ content: string; result: ValidateAgentResponse | null; error: string | null } | null>(null);
  useEffect(() => {
    if (content === null) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      validateAgent(name, content, abort.signal).then(
        (result) => setLast({ content, result, error: null }),
        (error: unknown) => {
          if (!abort.signal.aborted) setLast({ content, result: null, error: errorText(error) });
        },
      );
    }, VALIDATE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [name, content]);
  const current = last?.content === content ? last : null;
  return { result: current?.result ?? null, error: current?.error ?? null, issues: last?.result?.issues ?? NO_ISSUES, readable: last?.result?.readable ?? true };
}
