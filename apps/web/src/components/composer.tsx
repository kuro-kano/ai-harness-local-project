import { ArrowUp } from 'lucide-react';
import { useId } from 'react';

/**
 * The composer at the bottom of the Task view. It sends to the session picked in the
 * session line from Phase 1 on; in Phase 0 it is the frame only.
 */
export function Composer({ target }: { target: string }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-small text-muted">
        ข้อความในช่องนี้ส่งถึง {target}
      </label>
      <div className="flex items-end gap-2 rounded-[12px] border border-line py-1.5 pr-1.5 pl-3.5">
        <textarea
          id={id}
          rows={2}
          disabled
          placeholder="ส่งข้อความได้ตั้งแต่ Phase 1"
          className="min-w-0 flex-1 resize-none border-0 bg-transparent py-2 text-body leading-normal outline-none placeholder:text-muted disabled:cursor-not-allowed"
        />
        <button
          type="button"
          disabled
          aria-label={`ส่งถึง ${target}`}
          className="grid size-11 flex-none cursor-pointer place-items-center rounded-[8px] border-0 bg-ink text-on-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          <ArrowUp aria-hidden="true" className="size-5" strokeWidth={2} />
        </button>
      </div>
    </div>
  );
}
