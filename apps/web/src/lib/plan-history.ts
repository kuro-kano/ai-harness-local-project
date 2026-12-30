import { useState } from 'react';
import { OLLAMA_PREFIX, assumedOption, diffLines, diffPlans } from '@harness/shared';
import type { LineDiff, Plan, PlanChange, PlanQuestion, PlanVersionDto, PlanWorker, TaskDetail } from '@harness/shared';
import { useCooldown } from './cooldown.ts';
import type { Cooldown } from './cooldown.ts';
import { usdInputText } from './format.ts';
import type { ModelLabel } from './format.ts';
import type { Change } from './tools.ts';

/** The version list and the comparison with the current plan (DESIGN.md "ประวัติแผน"). */

// --- what a version says -----------------------------------------------------

/** A version as its card showed it last: the Planner's plan with the card's edits. Of an approved one, what was approved. */
export const shownPlan = ({ edited, plan }: Pick<PlanVersionDto, 'edited' | 'plan'>): Plan => edited ?? plan;

const sentences = new Intl.Segmenter('th', { granularity: 'sentence' });

/** The first sentence of a version's summary; its title when the summary is empty. "1." of a numbered list is no sentence. */
export function versionText(version: Pick<PlanVersionDto, 'edited' | 'plan'>): string {
  const { summary_th: summary, title } = shownPlan(version);
  const first = [...sentences.segment(summary)].find(({ segment }) => /\p{L}/u.test(segment));
  return first?.segment.trim() ?? title;
}

/** "ส่วนใหญ่อ่านจาก cache": more than half of what the draft read. */
export const mostlyCached = (rate: number | null): rate is number => rate !== null && rate > 0.5;

export const RUN_TEXT: Record<PlanWorker['run'], string> = { auto: 'เริ่มเอง', manual: 'รอฉันกด' };
export const afterText = (dependsOn: readonly string[]) => `หลัง ${dependsOn.join(', ')} ส่ง report`;
const MODE_TEXT: Record<Plan['mode'], string> = { single: 'main ตัวเดียว', orchestrated: 'main กับ workers' };

/** A question with its options in one line. */
export function questionText(q: PlanQuestion): string {
  const options = q.options.map(({ label, description }) => (description ? `${label}: ${description}` : label)).join(' / ');
  const notes = [options, q.multi_select ? 'เลือกได้หลายข้อ' : '', assumedOption(q) ? `ถ้าไม่ตอบใช้ ${q.assumed}` : ''].filter(Boolean);
  return notes.length > 0 ? `${q.question} (${notes.join(' · ')})` : q.question;
}

const budgetText = (usd: number) => `$${usdInputText(usd)}`;

function workerText(w: PlanWorker, modelLabel: ModelLabel): string {
  const effort = w.model.startsWith(OLLAMA_PREFIX) ? [] : [w.effort];
  return [w.agent, modelLabel(w.model), ...effort, budgetText(w.budget_usd), RUN_TEXT[w.run], ...(w.depends_on.length > 0 ? [afterText(w.depends_on)] : [])].join(' · ');
}

// --- the comparison ------------------------------------------------------------

/** Unchanged lines kept around a changed one, as in the diff of a file. */
const CONTEXT_LINES = 3;

/**
 * The line diff of two prompts or briefs, like the diff of a file: the changed lines with a few
 * unchanged ones around them, and `@@` headers once there are several hunks. A new text has no
 * background, like a new file.
 */
export function textDiff(before: string, after: string): Change {
  const lines = diffLines(before, after);
  const shown = lines.map((_, i) => lines.slice(Math.max(0, i - CONTEXT_LINES), i + CONTEXT_LINES + 1).some((l) => l.type !== 'context'));
  const hunks: { old: number; new: number; lines: LineDiff[] }[] = [];
  const at = { old: 1, new: 1 };
  lines.forEach((line, i) => {
    if (shown[i]) {
      if (!shown[i - 1]) hunks.push({ ...at, lines: [] });
      hunks.at(-1)!.lines.push(line);
    }
    if (line.type !== 'add') at.old++;
    if (line.type !== 'del') at.new++;
  });
  const without = (type: LineDiff['type'], all: LineDiff[]) => all.filter((l) => l.type !== type).length;
  return {
    isNew: before === '',
    lines: hunks.flatMap((hunk) => {
      const header = `@@ -${hunk.old},${without('add', hunk.lines)} +${hunk.new},${without('del', hunk.lines)} @@`;
      return hunks.length > 1 ? [{ type: 'hunk' as const, text: header }, ...hunk.lines] : hunk.lines;
    }),
  };
}

/** One change between two versions, as the page shows it. */
export type ShownChange = {
  path: string;
  label: string;
  /** The field before and after. Null for a prompt or brief, which has its lines instead. */
  values: { before: string; after: string } | null;
  /** The prompt or brief: a change of it, or the whole brief of a session that only one plan has. */
  diff: Change | null;
};

// The values are unknown to diffPlans; each field has the type `Plan` gives it.
const FIELDS: Record<string, { label: (session: string) => string; text: (value: unknown, modelLabel: ModelLabel) => string }> = {
  title: { label: () => 'ชื่องาน', text: String },
  summary_th: { label: () => 'สรุป', text: String },
  mode: { label: () => 'รูปแบบ', text: (v) => MODE_TEXT[v as Plan['mode']] },
  questions: { label: () => 'คำถามของ Planner', text: (v) => (v as PlanQuestion[]).map(questionText).join('\n') },
  assumptions: { label: () => 'สมมติฐาน', text: (v) => (v as string[]).join('\n') },
  agent: { label: (s) => `Agent ของ ${s}`, text: String },
  model: { label: (s) => `Model ของ ${s}`, text: (v, modelLabel) => modelLabel(v as string) },
  effort: { label: (s) => `Effort ของ ${s}`, text: String },
  budget_usd: { label: (s) => `Budget ของ ${s}`, text: (v) => budgetText(v as number) },
  run: { label: (s) => `การเริ่มของ ${s}`, text: (v) => RUN_TEXT[v as PlanWorker['run']] },
  depends_on: { label: (s) => `ลำดับของ ${s}`, text: (v) => ((v as string[]).length > 0 ? afterText(v as string[]) : 'ไม่รอใคร') },
};
const LONG_FIELDS = ['prompt', 'brief'];

/** `workers.w1.brief` is the brief of w1, `title` a field of the plan itself. A key may hold a dot. */
function fieldOf(path: string): { session: string; field: string } {
  const last = path.lastIndexOf('.');
  return { session: path.slice(path.startsWith('workers.') ? 'workers.'.length : 0, Math.max(last, 0)), field: path.slice(last + 1) };
}

function showChange({ path, kind, before, after }: PlanChange, modelLabel: ModelLabel): ShownChange {
  if (kind !== 'changed') {
    const worker = (kind === 'added' ? after : before) as PlanWorker;
    const text = workerText(worker, modelLabel);
    return kind === 'added'
      ? { path, label: `เพิ่ม ${worker.key}`, values: { before: '', after: text }, diff: textDiff('', worker.brief) }
      : { path, label: `ตัด ${worker.key} ออก`, values: { before: text, after: '' }, diff: textDiff(worker.brief, '') };
  }
  const { session, field } = fieldOf(path);
  if (LONG_FIELDS.includes(field)) return { path, label: `${field} ของ ${session}`, values: null, diff: textDiff(before as string, after as string) };
  const { label, text } = FIELDS[field]!;
  return { path, label: label(session), values: { before: text(before, modelLabel), after: text(after, modelLabel) }, diff: null };
}

/**
 * What changed from one plan to another, in the order of the plan. A difference that nothing on the
 * page shows is left out: the `header` of a question, or the line end after a prompt.
 */
export const planChanges = (before: Plan, after: Plan, modelLabel: ModelLabel): ShownChange[] =>
  diffPlans(before, after)
    .map((change) => showChange(change, modelLabel))
    .filter(({ values, diff }) => (values && values.before !== values.after) || (diff && diff.lines.length > 0));

// --- which version the panel shows ----------------------------------------------

export type PlanHistory = {
  /** The older version shown instead of the current plan. Null: the panel as always. */
  older: PlanVersionDto | null;
  /** Shows this version. The current one brings the panel back. */
  show: (planId: string) => void;
  /** Right after a switch: a click now may be the second half of the one that switched. */
  cooldown: Cooldown;
};

/**
 * The version picked in the list of ⋯. Whatever is new from the Planner (a draft that starts or
 * ends, a new version, the end of planning) brings the current plan back, so that it is not missed.
 */
export function usePlanHistory({ planner, plans }: Pick<TaskDetail, 'planner' | 'plans'>): PlanHistory {
  const cooldown = useCooldown();
  const [picked, setPicked] = useState<string | null>(null);
  const news = `${planner.state} ${plans[0]?.id ?? ''}`;
  const [seen, setSeen] = useState(news);
  if (news !== seen) {
    // React's "adjusting state while rendering".
    setSeen(news);
    setPicked(null);
  }
  return {
    older: plans.slice(1).find((p) => p.id === picked) ?? null,
    show: (planId) => {
      cooldown.start();
      setPicked(planId);
    },
    cooldown,
  };
}
