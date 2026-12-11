import type { UseMutationResult } from '@tanstack/react-query';
import { ArrowUp } from 'lucide-react';
import { useId, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { SessionDto, TaskDetail } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { sessionName } from '@/lib/format.ts';
import { answerOf, usePlanEditsState } from '@/lib/plan-edits.ts';
import type { PlanEdits } from '@/lib/plan-edits.ts';
import { usePlannerMessage, useSendMessage } from '@/lib/queries.ts';

const HINT: Partial<Record<SessionDto['status'], string>> = {
  running: 'พิมพ์เพิ่มได้ระหว่างทำงาน agent จะอ่านหลัง tool call ปัจจุบัน',
  waiting: 'ตอบการ์ดด้านบน หรือพิมพ์บอกเพิ่ม',
  done: 'ส่งข้อความเพื่อเปิดงานนี้ต่อ',
};

/** Sends to the session picked in the session line; a closed one is resumed by app. */
export function Composer({ session }: { session: SessionDto }) {
  const send = useSendMessage(session.id);
  const name = sessionName(session);
  return <MessageBox to={name} label={`ข้อความในช่องนี้ส่งถึง ${name}`} placeholder={HINT[session.status] ?? `พิมพ์ถึง ${name}`} send={send} />;
}

/** The id of the Planner's composer, which "แก้แผน" focuses. */
export const plannerComposerId = (taskId: string) => `planner-composer-${taskId}`;

/** "แก้แผน": the composer below talks to the Planner while planning. */
export const focusPlannerComposer = (taskId: string) => document.getElementById(plannerComposerId(taskId))?.focus();

/**
 * While planning the composer talks to the Planner (DESIGN.md "ช่องพิมพ์"): a revision of the
 * proposed plan, or without one a message that asks for a plan. Nothing goes while a draft runs.
 * A revision waits for the card's edits to be saved and takes the answers picked in the card along.
 * When app answers that a plan has just arrived (409 `plan_proposed`) or a newer one has
 * (`plan_superseded`), the task is read again and the text stays, to send to that plan.
 */
export function PlannerComposer({ detail, edits }: { detail: TaskDetail; edits: PlanEdits | null }) {
  const send = usePlannerMessage(detail.task.id, edits);
  const answers = usePlanEditsState(edits)?.answers ?? {};
  const withAnswers = Object.values(answers).some((a) => answerOf(a).length > 0);
  const drafting = detail.planner.state === 'drafting';
  return (
    <MessageBox
      id={plannerComposerId(detail.task.id)}
      to="Planner"
      label={edits ? 'ข้อความในช่องนี้ส่งถึง Planner เพื่อแก้แผน' : 'ข้อความในช่องนี้ส่งถึง Planner เพื่อขอแผน'}
      note={withAnswers ? 'คำตอบที่เลือกในการ์ดจะส่งไปกับข้อความนี้' : undefined}
      placeholder={drafting ? 'รอ Planner ร่างเสร็จ หรือกด Stop ก่อนแล้วจึงส่ง' : 'เช่น ไม่ต้องใช้ researcher ให้ coder หาข้อมูลเอง'}
      blocked={drafting}
      send={send}
    />
  );
}

function MessageBox({
  id: givenId,
  to,
  label,
  note,
  placeholder,
  blocked = false,
  send,
}: {
  id?: string;
  /** Who gets the text, for the send button. */
  to: string;
  label: string;
  /** What else goes with the text. */
  note?: string;
  placeholder: string;
  /** Text can be typed but not sent. */
  blocked?: boolean;
  send: UseMutationResult<unknown, Error, string>;
}) {
  const ownId = useId();
  const id = givenId ?? ownId;
  const [text, setText] = useState('');
  const ready = text.trim() !== '' && !send.isPending && !blocked;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    const sent = text;
    // Kept until app has it. What was typed in the meantime stays.
    send.mutate(sent, { onSuccess: () => setText((now) => (now === sent ? '' : now)) });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.key !== 'Enter' || (e.shiftKey && !ctrl)) return;
    // This Enter picks a word in the input method. Safari ends the composition first and sends 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!e.repeat) submit();
  };

  return (
    <form onSubmit={submit}>
      <label htmlFor={id} className="mb-1.5 block text-small text-muted">
        {label} (Enter ส่ง, Shift+Enter ขึ้นบรรทัดใหม่)
      </label>
      {note ? (
        <p id={`${id}-note`} className="mt-0 mb-1.5 text-small text-muted">
          {note}
        </p>
      ) : null}
      <div className="flex items-end gap-2 rounded-[12px] border border-line py-1.5 pr-1.5 pl-3.5 focus-within:border-accent">
        <textarea
          id={id}
          aria-describedby={note ? `${id}-note` : undefined}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          className="field-sizing-content max-h-60 min-w-0 flex-1 resize-none border-0 bg-transparent py-2 text-body leading-normal outline-none placeholder:text-muted"
        />
        <button
          type="submit"
          disabled={!ready}
          aria-label={`ส่งถึง ${to}`}
          className="grid size-11 flex-none cursor-pointer place-items-center rounded-[8px] border-0 bg-ink text-on-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          <ArrowUp aria-hidden="true" className="size-5" strokeWidth={2} />
        </button>
      </div>
      {send.isError ? (
        <p role="alert" className="mt-2 mb-0 rounded-[8px] border border-err px-3 py-2 text-small">
          ส่งไม่ได้: {errorText(send.error)}
        </p>
      ) : null}
    </form>
  );
}
