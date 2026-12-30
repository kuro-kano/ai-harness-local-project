import { ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Effort, OLLAMA_PREFIX, PLAN_TITLE_MAX, assumedOption, clipText, diffPlans, validatePlan } from '@harness/shared';
import type { LastDraft, Plan, PlanMain, PlanVersionDto, PlanWorker, TaskDetail } from '@harness/shared';
import { plannerErrorText } from '@/lib/error-text.ts';
import { estimateTokens, formatReset, formatTime, formatUsd, parseUsd, usdInputText } from '@/lib/format.ts';
import { answerOf, usePlanEditsState } from '@/lib/plan-edits.ts';
import type { AnswerDraft, PlanEdits } from '@/lib/plan-edits.ts';
import { RUN_TEXT, afterText } from '@/lib/plan-history.ts';
import { useAnswerPlanner, useApprovePlan, useModelLabel, useTaskAction } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';
import { AutoAcceptSwitch } from './auto-accept-switch.tsx';
import { Card, CardButtons, CardHint, CardText, ErrorText } from './cards/card.tsx';
import { Question } from './cards/question-card.tsx';
import { focusPlannerComposer } from './composer.tsx';
import { Lamp } from './lamp.tsx';
import { Button } from './ui/button.tsx';
import { Input } from './ui/input.tsx';
import { NativeSelect } from './ui/native-select.tsx';
import { Textarea } from './ui/textarea.tsx';

/** Every session's budget in the plan. */
export const planBudget = (plan: Plan) => plan.main.budget_usd + plan.workers.reduce((sum, w) => sum + w.budget_usd, 0);

const NO_ANSWER: AnswerDraft = { chosen: [], typed: '' };

/**
 * The plan that waits for you (DESIGN.md "Plan card"), top to bottom: version and total budget,
 * the title and summary, the sessions, main's prompt and the workers' briefs, the Planner's
 * questions, its assumptions and the checks, then Confirm, แก้แผน and Cancel. The edits are kept
 * by `edits` and saved as they are made. While a new version is drafted, only Cancel works.
 */
export function PlanCard({
  detail,
  version,
  edits,
  onApproved,
}: {
  detail: TaskDetail;
  version: PlanVersionDto;
  edits: PlanEdits;
  onApproved: (sessionId: string) => void;
}) {
  const { draft, autoAccept, savingAutoAccept, answers, saving, error: saveError } = usePlanEditsState(edits);
  const drafting = detail.planner.state === 'drafting';
  const approve = useApprovePlan(edits);
  const answer = useAnswerPlanner(edits);
  const cancel = useTaskAction(detail.task.id);
  const busy = drafting || approve.isPending || answer.isPending;
  const confirm = () => {
    if (!busy) approve.mutate(undefined, { onSuccess: ({ sessionId }) => onApproved(sessionId) });
  };
  // What Confirm checks, with the numbers app sent along (DESIGN.md "Plan"), so they follow each edit.
  const warnings = validatePlan(draft, detail.planValidation);
  const answered = Object.values(answers).some((a) => answerOf(a).length > 0);
  const lastDraft = detail.planner.state === 'waiting' ? detail.planner.lastDraft : null;
  // A save that failed under Confirm or revise is said once, under the edits.
  const actionError = [approve.error, answer.error, cancel.error].find((e) => e && e !== saveError) ?? null;

  return (
    <Card
      lamp="need"
      title="แผนรอยืนยัน"
      aside={
        <>
          v{version.version} · budget รวม <strong className="text-ink">{formatUsd(planBudget(draft))}</strong>
        </>
      }
      first={!drafting}
      onPrimary={drafting ? null : confirm}
      error={actionError}
    >
      {lastDraft && lastDraft.outcome !== 'plan' ? <RevisionNote taskId={detail.task.id} lastDraft={lastDraft} version={version.version} /> : null}
      <TitleField edits={edits} title={draft.title} disabled={busy} />
      {draft.summary_th ? <CardText>{draft.summary_th}</CardText> : null}
      <SessionsTable plan={draft} autoAccept={autoAccept} savingAutoAccept={savingAutoAccept} modelIds={detail.planValidation.modelIds} disabled={busy} edits={edits} />
      <TextSection
        label="prompt ของ main"
        text={draft.main.prompt}
        disabled={busy}
        onChange={(prompt) => edits.edit((d) => ({ ...d, main: { ...d.main, prompt } }))}
      />
      {draft.workers.map((w) => (
        <TextSection
          key={w.key}
          label={`brief ของ ${w.key}`}
          text={w.brief}
          disabled={busy}
          onChange={(brief) => edits.edit((d) => ({ ...d, workers: d.workers.map((x) => (x.key === w.key ? { ...x, brief } : x)) }))}
        />
      ))}
      {draft.questions.length > 0 ? (
        <div className="flex flex-col gap-4 border-t border-hair pt-3">
          {draft.questions.map((q) => {
            const picked = answers[q.question] ?? NO_ANSWER;
            const assumed = assumedOption(q);
            return (
              <Question
                key={q.question}
                lead="Planner ถาม: "
                question={{ question: q.question, multiSelect: q.multi_select, options: q.options }}
                draft={picked}
                disabled={busy}
                onChange={(next) => edits.setAnswer(q.question, next)}
              >
                {/* Only when `assumed` names one of the options (DESIGN.md "Plan", a soft check). */}
                {answerOf(picked).length === 0 && assumed ? <CardHint>ถ้าไม่ตอบ แผนนี้ใช้ {assumed.label}</CardHint> : null}
              </Question>
            );
          })}
          {answered ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button variant="outline" className="border-ink" disabled={busy} onClick={() => answer.mutate()}>
                ส่งคำตอบให้ Planner
              </Button>
              <CardHint>Planner จะร่าง v{version.version + 1} จากคำตอบนี้ คำถามที่ไม่ตอบใช้ตามแผนนี้</CardHint>
            </div>
          ) : null}
        </div>
      ) : null}
      {draft.assumptions.length > 0 ? <CardHint>Planner สมมติว่า {draft.assumptions.join(' · ')}</CardHint> : null}
      {warnings.length > 0 ? (
        <section aria-label="คำเตือนจากการตรวจ" className="rounded-[8px] border border-line-strong px-3 py-2 text-small">
          <p className="m-0 font-medium">คำเตือนจากการตรวจ: ยืนยันไม่ได้จนกว่าจะแก้ ในการ์ดหรือให้ Planner แก้</p>
          <ul className="mt-1 mb-0 pl-5 font-mono [overflow-wrap:anywhere]">
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </section>
      ) : null}
      <EditsLine plan={version.plan} draft={draft} saving={saving} failed={saveError !== null} disabled={busy} onReset={() => edits.reset()} />
      {saveError ? <ErrorText error={saveError} prefix="บันทึกการแก้ไม่ได้: " /> : null}
      {drafting ? <CardHint>Planner กำลังร่าง version ใหม่ หยุดร่างก่อนจึงยืนยันหรือแก้แผนนี้ได้</CardHint> : null}
      <CardButtons>
        <Button variant="accent" disabled={busy} onClick={confirm}>
          ยืนยันแผน
          <kbd className="rounded-[4px] bg-[color-mix(in_srgb,currentColor_22%,transparent)] px-1.5 font-sans text-small font-medium">Ctrl+Enter</kbd>
        </Button>
        <Button variant="outline" disabled={drafting} onClick={() => focusPlannerComposer(detail.task.id)}>
          แก้แผน
        </Button>
        <Button variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate('cancel')}>
          ยกเลิก
        </Button>
      </CardButtons>
    </Card>
  );
}

/**
 * A revision that stopped or failed while this plan waits (`planner.lastDraft`, DESIGN.md
 * "Planner"): what happened and when, with Retry. The plan stays: it can still be confirmed or revised.
 */
function RevisionNote({ taskId, lastDraft, version }: { taskId: string; lastDraft: LastDraft; version: number }) {
  const retry = useTaskAction(taskId);
  const failed = lastDraft.outcome === 'failed';
  const error = failed ? lastDraft.error : null;
  const copy = error ? plannerErrorText(error) : null;
  const next = `v${version + 1}`;
  const title = failed ? `ร่าง ${next} ไม่สำเร็จ${copy ? `: ${copy.title}` : ''}` : `หยุดร่าง ${next} แล้ว`;
  const when = [
    lastDraft.finishedAt !== null ? `เมื่อ ${formatTime(lastDraft.finishedAt)}` : null,
    error?.code === 'limited' ? (error.resetsAt ? `รีเซ็ต ${formatReset(error.resetsAt)}` : 'ไม่รู้เวลารีเซ็ต') : null,
  ].filter((part) => part !== null);
  return (
    <section aria-label="ร่างล่าสุด" className="flex flex-col gap-2 rounded-[8px] border border-line bg-sunken px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <Lamp lamp={failed ? 'err' : 'hold'} small />
        <p className="m-0 font-medium">{title}</p>
        {when.length > 0 ? <span className="ml-auto text-small text-muted tabular-nums">{when.join(' · ')}</span> : null}
      </div>
      {copy?.help ? <CardHint>{copy.help}</CardHint> : null}
      {error?.message ? (
        <pre tabIndex={0} className="code-block m-0 max-h-32 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap">
          {error.message}
        </pre>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button variant="outline" size="sm" disabled={retry.isPending} onClick={() => retry.mutate('planner/retry')}>
          ลองใหม่
        </Button>
        {copy?.settings ? <Link to="/settings">เปิด Settings</Link> : null}
        <CardHint>แผน v{version} นี้ยังยืนยันหรือแก้ต่อได้</CardHint>
      </div>
      {retry.isError ? <ErrorText error={retry.error} /> : null}
    </section>
  );
}

/** The title, editable in place, cut at PLAN_TITLE_MAX characters as validatePlan counts them. */
function TitleField({ edits, title, disabled }: { edits: PlanEdits; title: string; disabled: boolean }) {
  const counter = useId();
  return (
    <div className="flex items-baseline gap-3">
      <Input
        aria-label="ชื่องาน"
        aria-describedby={counter}
        value={title}
        disabled={disabled}
        onChange={(e) => edits.edit((d) => ({ ...d, title: clipText(e.target.value, PLAN_TITLE_MAX) }))}
        // An empty title would name the task nothing: back to the Planner's.
        onBlur={() => edits.edit((d) => (d.title.trim() ? d : { ...d, title: edits.plan.title }))}
        className="-ml-3 border-transparent font-condensed text-card leading-[1.3] font-semibold"
      />
      <span id={counter} className="flex-none text-small text-muted tabular-nums">
        {[...title].length}/{PLAN_TITLE_MAX}
      </span>
    </div>
  );
}

/** As wide as its longest option. With `w-full` alone a narrow window shrinks the select to its arrow instead of scrolling the table. */
const CELL_SELECT = 'w-auto min-w-full';

/** Session, Agent, Model, Effort, Budget, อนุมัติอัตโนมัติ and เริ่ม of main and each worker. */
function SessionsTable({
  plan,
  autoAccept,
  savingAutoAccept,
  modelIds,
  disabled,
  edits,
}: {
  plan: Plan;
  autoAccept: readonly string[];
  savingAutoAccept: readonly string[];
  modelIds: string[];
  disabled: boolean;
  edits: PlanEdits;
}) {
  const row = (key: string) => ({
    name: key,
    modelIds,
    disabled,
    autoAccept: autoAccept.includes(key),
    autoAcceptWaiting: savingAutoAccept.includes(key),
    onAutoAccept: (on: boolean) => edits.setAutoAccept(key, on),
  });
  const setMain = (patch: Partial<PlanMain>) => edits.edit((d) => ({ ...d, main: { ...d.main, ...patch } }));
  const setWorker = (key: string, patch: Partial<PlanWorker>) =>
    edits.edit((d) => ({ ...d, workers: d.workers.map((w) => (w.key === key ? { ...w, ...patch } : w)) }));
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <caption className="sr-only">Session ตามแผนนี้</caption>
        <thead>
          <tr className="text-left text-small text-muted">
            {['Session', 'Agent', 'Model', 'Effort', 'Budget', 'อนุมัติอัตโนมัติ', 'เริ่ม'].map((name) => (
              <th key={name} scope="col" className="pr-3 pb-1.5 font-medium last:pr-0">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <SessionRow {...row('main')} session={plan.main} onChange={setMain}>
            <span className="text-muted">ทันที</span>
          </SessionRow>
          {plan.workers.map((w) => (
            <SessionRow key={w.key} {...row(w.key)} session={w} onChange={(patch) => setWorker(w.key, patch)}>
              <NativeSelect
                aria-label={`การเริ่มของ ${w.key}`}
                value={w.run}
                disabled={disabled}
                onChange={(e) => setWorker(w.key, { run: e.target.value === 'manual' ? 'manual' : 'auto' })}
                className={CELL_SELECT}
              >
                <option value="auto">{RUN_TEXT.auto}</option>
                <option value="manual">{RUN_TEXT.manual}</option>
              </NativeSelect>
              {w.depends_on.length > 0 ? <div className="mt-0.5 text-small whitespace-nowrap text-muted">{afterText(w.depends_on)}</div> : null}
            </SessionRow>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SessionRow({
  name,
  session,
  modelIds,
  disabled,
  autoAccept,
  autoAcceptWaiting,
  onAutoAccept,
  onChange,
  children,
}: {
  name: string;
  session: Pick<PlanMain, 'agent' | 'model' | 'effort' | 'budget_usd'>;
  modelIds: string[];
  disabled: boolean;
  autoAccept: boolean;
  autoAcceptWaiting: boolean;
  onAutoAccept: (on: boolean) => void;
  onChange: (patch: Partial<Pick<PlanMain, 'model' | 'effort' | 'budget_usd'>>) => void;
  /** The เริ่ม cell. */
  children: ReactNode;
}) {
  const modelLabel = useModelLabel();
  // A family and the full ID behind it are one model: one line, and the one that the plan names wins. A model
  // that the plan names and the list does not know stays, so the select shows it; the checks say why it cannot run.
  const same = (id: string) => modelLabel(id) === modelLabel(session.model);
  const others = modelIds.filter((id, i) => !same(id) && modelIds.findIndex((other) => modelLabel(other) === modelLabel(id)) === i);
  const at = modelIds.findIndex(same);
  const before = modelIds.slice(0, Math.max(at, 0)).filter((id) => others.includes(id));
  const models = at === -1 ? [...others, session.model] : [...before, session.model, ...others.slice(before.length)];
  // Ollama has no effort (DESIGN.md "AGENT.md") and always asks: both cells are empty. The plan keeps its effort.
  const local = session.model.startsWith(OLLAMA_PREFIX);
  const notOnOllama = <span className="sr-only">ไม่ใช้กับ Ollama</span>;
  return (
    <tr className="border-t border-hair">
      <th scope="row" className="py-1.5 pr-3 text-left font-semibold">
        {name}
      </th>
      <td className="py-1.5 pr-3">{session.agent}</td>
      <td className="py-1.5 pr-3">
        <NativeSelect
          aria-label={`Model ของ ${name}`}
          value={session.model}
          disabled={disabled}
          onChange={(e) => onChange({ model: e.target.value })}
          className={CELL_SELECT}
        >
          {models.map((id) => (
            <option key={id} value={id}>
              {modelIds.includes(id) ? modelLabel(id) : `${modelLabel(id)} (ไม่มีในรายการ model)`}
            </option>
          ))}
        </NativeSelect>
      </td>
      <td className="py-1.5 pr-3">
        {local ? (
          notOnOllama
        ) : (
          <NativeSelect
            aria-label={`Effort ของ ${name}`}
            value={session.effort}
            disabled={disabled}
            onChange={(e) => onChange({ effort: Effort.options.find((o) => o === e.target.value) ?? session.effort })}
            className={CELL_SELECT}
          >
            {Effort.options.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </NativeSelect>
        )}
      </td>
      <td className="py-1.5 pr-3">
        <BudgetInput label={`Budget ของ ${name}`} value={session.budget_usd} disabled={disabled} onChange={(budget_usd) => onChange({ budget_usd })} />
      </td>
      <td className="py-1.5 pr-3">
        {local ? (
          notOnOllama
        ) : (
          <AutoAcceptSwitch
            aria-label={`อนุมัติอัตโนมัติของ ${name}`}
            checked={autoAccept}
            disabled={disabled}
            waiting={autoAcceptWaiting}
            onChange={onAutoAccept}
            className="align-middle"
          />
        )}
      </td>
      <td className="py-1.5">{children}</td>
    </tr>
  );
}

/**
 * A budget in dollars. Each amount that parses goes into the plan as it is typed; one that does
 * not is marked and goes back to the plan's amount when the field is left.
 */
function BudgetInput({ label, value, disabled, onChange }: { label: string; value: number; disabled: boolean; onChange: (value: number) => void }) {
  const [text, setText] = useState(() => usdInputText(value));
  const [shown, setShown] = useState(value);
  const [typing, setTyping] = useState(false);
  if (!typing && value !== shown) {
    // Changed elsewhere ("ใช้แผนของ Planner"), never while typed in.
    setShown(value);
    setText(usdInputText(value));
  }
  const invalid = parseUsd(text) === null;
  return (
    <span
      className={cn(
        'inline-flex min-h-11 items-center gap-0.5 rounded-[8px] border bg-surface px-2.5 focus-within:border-accent',
        invalid ? 'border-err' : 'border-line',
        disabled && 'opacity-50',
      )}
    >
      <span aria-hidden="true">$</span>
      <input
        aria-label={label}
        aria-invalid={invalid}
        inputMode="decimal"
        value={text}
        disabled={disabled}
        onFocus={() => setTyping(true)}
        onBlur={() => {
          setTyping(false);
          if (invalid) setText(usdInputText(value));
        }}
        onChange={(e) => {
          setText(e.target.value);
          const amount = parseUsd(e.target.value);
          if (amount !== null) {
            setShown(amount);
            onChange(amount);
          }
        }}
        className="w-16 border-0 bg-transparent p-0 text-ink tabular-nums outline-none disabled:cursor-not-allowed"
      />
    </span>
  );
}

/** Main's prompt or a worker's brief: folded, with its size, and editable in place. Without `onChange` it is only read. */
export function TextSection({ label, text, disabled = false, onChange }: { label: string; text: string; disabled?: boolean; onChange?: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="border-t border-hair pt-1.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2 border-0 bg-transparent p-0 text-left font-medium text-ink"
      >
        <ChevronDown aria-hidden="true" className={cn('size-[18px] transition-transform', open && 'rotate-180')} strokeWidth={1.75} />
        {open ? `ซ่อน ${label}` : `ดู ${label}`}
        <span className="font-normal text-muted">ภาษาอังกฤษ ประมาณ {estimateTokens(text).toLocaleString('en-US')} tokens</span>
      </button>
      {open ? (
        <div id={id} className="mt-1 flex flex-col gap-1.5">
          <Textarea
            aria-label={label}
            rows={8}
            value={text}
            disabled={disabled}
            readOnly={!onChange}
            onChange={(e) => onChange?.(e.target.value)}
            className="resize-y bg-code px-4 py-3 font-mono text-small leading-[1.6]"
          />
          {onChange ? <CardHint>แก้ได้ในที่ บันทึกเป็นแผนที่แก้แล้วโดยไม่ต้องให้ Planner ร่างใหม่</CardHint> : null}
        </div>
      ) : null}
    </div>
  );
}

/** How many fields the card changed, whether app has them yet, and the way back to the Planner's plan. */
function EditsLine({
  plan,
  draft,
  saving,
  failed,
  disabled,
  onReset,
}: {
  plan: Plan;
  draft: Plan;
  saving: boolean;
  failed: boolean;
  disabled: boolean;
  onReset: () => void;
}) {
  const changes = diffPlans(plan, draft).length;
  const state = saving ? 'กำลังบันทึก…' : failed ? 'ยังไม่ได้บันทึก' : 'บันทึกแล้ว';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <p role="status" className="m-0 text-small text-muted">
        {changes > 0 ? `แก้ในการ์ด ${changes} จุด · ${state}` : saving || failed ? state : 'ปรับชื่องาน, model, effort, budget, การเริ่ม และ prompt ในการ์ดได้เลย ไม่ต้องให้ Planner ร่างใหม่'}
      </p>
      {changes > 0 ? (
        <Button variant="ghost" size="sm" disabled={disabled} onClick={onReset}>
          ใช้แผนของ Planner
        </Button>
      ) : null}
    </div>
  );
}
