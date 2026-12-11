import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import type { PendingApproval, UserQuestion } from '@harness/shared';
import { formatTime } from '@/lib/format.ts';
import { useDecide } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Input } from '../ui/input.tsx';
import { Card, CardButtons } from './card.tsx';

type QuestionApproval = Extract<PendingApproval, { kind: 'question' }>;
export type Draft = { chosen: string[]; typed: string };

const EMPTY: Draft = { chosen: [], typed: '' };
const answerOf = ({ chosen, typed }: Draft) => (typed.trim() ? [...chosen, typed.trim()] : chosen);

/** AskUserQuestion: option chips, several per question when it allows that, and free text. */
export function QuestionCard({ card, who, first }: { card: QuestionApproval; who: string; first: boolean }) {
  const decide = useDecide(card.id);
  const { questions } = card.request;
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const busy = decide.isPending || decide.isSuccess;
  const answers = Object.fromEntries(questions.map((q) => [q.question, answerOf(drafts[q.question] ?? EMPTY)]));
  const complete = Object.values(answers).every((a) => a.length > 0);
  const send = () => {
    if (complete && !busy) decide.mutate({ kind: 'question', answers });
  };

  return (
    <Card lamp="need" title={`${who} ถาม`} aside={formatTime(card.createdAt)} first={first} onPrimary={send} error={decide.error}>
      {questions.map((q) => (
        <Question
          key={q.question}
          question={q}
          draft={drafts[q.question] ?? EMPTY}
          disabled={busy}
          onChange={(draft) => setDrafts((all) => ({ ...all, [q.question]: draft }))}
        />
      ))}
      <CardButtons>
        <Button variant="accent" disabled={!complete || busy} onClick={send}>
          ส่งคำตอบ
        </Button>
      </CardButtons>
    </Card>
  );
}

/**
 * Option chips, several when the question allows that, and free text. The Plan card uses it for
 * the Planner's questions too (DESIGN.md "Plan card"), with a lead before the question and a line under it.
 */
export function Question({
  question: q,
  draft,
  disabled,
  onChange,
  lead,
  children,
}: {
  question: Pick<UserQuestion, 'question' | 'multiSelect' | 'options'>;
  draft: Draft;
  disabled: boolean;
  onChange: (draft: Draft) => void;
  lead?: string;
  children?: ReactNode;
}) {
  const id = useId();
  const pick = (label: string) => {
    if (draft.chosen.includes(label)) onChange({ ...draft, chosen: draft.chosen.filter((c) => c !== label) });
    // One answer: an option replaces the typed text, and the other way round.
    else onChange(q.multiSelect ? { ...draft, chosen: [...draft.chosen, label] } : { chosen: [label], typed: '' });
  };
  const preview = q.options.find((o) => o.preview && o.label === draft.chosen.at(-1))?.preview;
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-2">
      <p id={id} className="m-0 text-body leading-[1.65]">
        {lead}
        {q.question}
        {q.multiSelect ? <span className="text-small text-muted"> (เลือกได้หลายข้อ)</span> : null}
      </p>
      <div className="flex flex-wrap gap-2">
        {q.options.map((o) => {
          const on = draft.chosen.includes(o.label);
          return (
            <button
              key={o.label}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              onClick={() => pick(o.label)}
              className={cn(
                'flex min-h-11 cursor-pointer flex-col items-start justify-center rounded-[12px] border bg-surface px-3.5 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-50',
                on ? 'border-ink bg-sunken shadow-[inset_0_0_0_1px_var(--ink)]' : 'border-line hover:border-line-strong',
              )}
            >
              <span className={on ? 'font-medium' : undefined}>{o.label}</span>
              {o.description ? <span className="text-small text-muted">{o.description}</span> : null}
            </button>
          );
        })}
      </div>
      {preview ? (
        <pre tabIndex={0} className="code-block max-h-60 overflow-y-auto">
          {preview}
        </pre>
      ) : null}
      <Input
        aria-label={`ตอบเอง: ${q.question}`}
        placeholder="หรือพิมพ์คำตอบเอง"
        value={draft.typed}
        disabled={disabled}
        onChange={(e) => onChange({ chosen: q.multiSelect || !e.target.value ? draft.chosen : [], typed: e.target.value })}
      />
      {children}
    </div>
  );
}
