import { ArrowUp } from 'lucide-react';
import { useId, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { SessionDto } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { sessionName } from '@/lib/format.ts';
import { useSendMessage } from '@/lib/queries.ts';

const HINT: Partial<Record<SessionDto['status'], string>> = {
  running: 'พิมพ์เพิ่มได้ระหว่างทำงาน agent จะอ่านหลัง tool call ปัจจุบัน',
  waiting: 'ตอบการ์ดด้านบน หรือพิมพ์บอกเพิ่ม',
  done: 'ส่งข้อความเพื่อเปิดงานนี้ต่อ',
};

/** Sends to the session picked in the session line; a closed one is resumed by app. */
export function Composer({ session }: { session: SessionDto }) {
  const id = useId();
  const [text, setText] = useState('');
  const send = useSendMessage(session.id);
  const name = sessionName(session);
  const ready = text.trim() !== '' && !send.isPending;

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
        ข้อความในช่องนี้ส่งถึง {name} (Enter ส่ง, Shift+Enter ขึ้นบรรทัดใหม่)
      </label>
      <div className="flex items-end gap-2 rounded-[12px] border border-line py-1.5 pr-1.5 pl-3.5 focus-within:border-accent">
        <textarea
          id={id}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={HINT[session.status] ?? `พิมพ์ถึง ${name}`}
          className="field-sizing-content max-h-60 min-w-0 flex-1 resize-none border-0 bg-transparent py-2 text-body leading-normal outline-none placeholder:text-muted"
        />
        <button
          type="submit"
          disabled={!ready}
          aria-label={`ส่งถึง ${name}`}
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
