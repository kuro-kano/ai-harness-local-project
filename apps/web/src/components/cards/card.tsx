import { useEffect, useId, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { Lamp as LampKind } from '@harness/shared';
import { ApiRequestError } from '@/lib/api.ts';
import { errorText } from '@/lib/error-text.ts';
import { Lamp } from '../lamp.tsx';

/** Nothing the user is working with would lose the focus: no text, and no other card. */
function focusIsFree(): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  return active instanceof HTMLTextAreaElement && active.value === '';
}

/**
 * The frame of every card (docs/ui States.dc.html). Ctrl+Enter inside it presses the main button.
 * The first card takes the focus when that is free: itself and never one of its buttons, so that
 * no single key answers it.
 */
export function Card({
  lamp,
  title,
  aside,
  first = false,
  takeFocus = false,
  onPrimary,
  error,
  children,
}: {
  lamp: LampKind;
  title: string;
  aside?: ReactNode;
  first?: boolean;
  /** The user just opened this card: it takes the focus from whatever has it, and its top is in view. */
  takeFocus?: boolean;
  /** Missing or null: Ctrl+Enter does nothing. */
  onPrimary?: (() => void) | null;
  error?: unknown;
  children: ReactNode;
}) {
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (first && focusIsFree()) ref.current?.focus({ preventScroll: true });
  }, [first]);
  useEffect(() => {
    const card = ref.current;
    if (!takeFocus || !card) return;
    card.focus({ preventScroll: true });
    if (card.getBoundingClientRect().top < 0) card.scrollIntoView({ block: 'start' });
  }, [takeFocus]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    // Also without a main action: the focused button must not take it as a press.
    e.preventDefault();
    if (!e.repeat) onPrimary?.();
  };

  return (
    <article
      ref={ref}
      tabIndex={-1}
      aria-labelledby={id}
      onKeyDown={onKeyDown}
      className="flex flex-col gap-3 rounded-[12px] border border-line bg-surface px-5 py-4 focus:outline-2 focus:outline-offset-0 focus:outline-accent"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <Lamp lamp={lamp} />
        <h2 id={id} className="m-0 text-body leading-[1.3] font-semibold">
          {title}
        </h2>
        {aside ? <span className="ml-auto text-small text-muted tabular-nums">{aside}</span> : null}
      </div>
      {children}
      {error ? <ErrorText error={error} /> : null}
    </article>
  );
}

/** An error in Thai, with the list app sent along (`error.details`), such as why a plan does not pass. */
export function ErrorText({ error, prefix = '' }: { error: unknown; prefix?: string }) {
  const details = error instanceof ApiRequestError ? error.details : [];
  return (
    <div role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
      <p className="m-0">
        {prefix}
        {errorText(error)}
      </p>
      {details.length > 0 ? (
        <ul className="mt-1 mb-0 pl-5 font-mono [overflow-wrap:anywhere]">
          {details.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export const CardButtons = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap gap-2">{children}</div>;
export const CardText = ({ children }: { children: ReactNode }) => <p className="m-0 text-body leading-[1.65]">{children}</p>;
/** Something to know that stops nothing. What stops something is an error. */
export const CardWarning = ({ children }: { children: ReactNode }) => (
  <p className="m-0 flex items-start gap-2 text-small">
    <span className="pt-1.5">
      <Lamp small lamp="hold" />
    </span>
    <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
  </p>
);
export const CardHint = ({ children }: { children: ReactNode }) => <p className="m-0 text-small text-muted [overflow-wrap:anywhere]">{children}</p>;
