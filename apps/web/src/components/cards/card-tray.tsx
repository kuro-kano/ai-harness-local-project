import type { PendingApproval, TaskDetail } from '@harness/shared';
import { useCooldowns } from '@/lib/cooldown.ts';
import { sessionName } from '@/lib/format.ts';
import { ApprovalCard } from './approval-card.tsx';
import { BudgetCard } from './budget-card.tsx';
import { PlanDeltaCard } from './plan-delta-card.tsx';
import { QuestionCard } from './question-card.tsx';
import { ErrorCard, InterruptedCard, LimitCard } from './session-cards.tsx';

/** Every card of the task, above the composer, so it is seen from each of its sessions. */
export function CardTray({ detail }: { detail: TaskDetail }) {
  // Here and not in the cards: it also holds for a card that comes after the last one is gone.
  const cooldowns = useCooldowns();
  const sessions = new Map(detail.sessions.map((s) => [s.id, s]));
  const label = (id: string) => {
    const session = sessions.get(id);
    return session ? `${sessionName(session)} ${session.agent}` : 'session';
  };
  // Both ways (DESIGN.md "Plan delta card", decision 7): its answer holds the approval cards of every session, and an answer on any of them holds it.
  const pending = detail.pendingApprovals;
  const everyCard = cooldowns.every([...detail.sessions.map(({ id }) => id), ...pending.map((c) => c.sessionId)]);
  const stopped = detail.sessions.filter((s) => s.status === 'limited' || s.status === 'error' || s.status === 'interrupted');
  if (pending.length === 0 && stopped.length === 0) return null;

  const card = (c: PendingApproval, i: number) => {
    const props = { who: label(c.sessionId), first: i === 0 };
    switch (c.kind) {
      case 'tool':
        return <ApprovalCard {...props} key={c.id} card={c} agent={sessions.get(c.sessionId)?.agent ?? ''} cooldown={cooldowns.of(c.sessionId)} />;
      case 'question':
        return <QuestionCard {...props} key={c.id} card={c} />;
      case 'budget':
        return <BudgetCard {...props} key={c.id} card={c} />;
      case 'plan_delta':
        return <PlanDeltaCard {...props} key={c.id} card={c} cooldown={everyCard} />;
    }
  };

  return (
    <section aria-label="การ์ด" className="-m-1 flex max-h-[60vh] flex-col gap-3 overflow-y-auto p-1">
      {pending.map(card)}
      {stopped.map((session) => {
        const props = { session, who: label(session.id) };
        if (session.status === 'limited') return <LimitCard key={session.id} {...props} />;
        if (session.status === 'error') return <ErrorCard key={session.id} {...props} />;
        return <InterruptedCard key={session.id} {...props} />;
      })}
    </section>
  );
}
