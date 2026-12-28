import type { PendingApproval } from '@harness/shared';
import type { Cooldown } from '@/lib/cooldown.ts';
import { formatTime } from '@/lib/format.ts';
import { useDecide } from '@/lib/queries.ts';
import { askText } from '@/lib/tools.ts';
import { ToolInput } from '../tool-row.tsx';
import { Button } from '../ui/button.tsx';
import { Card, CardButtons, CardHint } from './card.tsx';

type ToolCard = Extract<PendingApproval, { kind: 'tool' }>;

/**
 * Allow once, always for this agent, deny (DESIGN.md "การ์ด approval"). Without `alwaysRules`
 * there is no "always", and with `defaultToNo` Ctrl+Enter does not allow. The approval cards of a
 * session share `cooldown`: after an answer on one of them, a click or a key that lands on the next
 * one does nothing for a moment, so no call is answered unread.
 */
export function ApprovalCard({
  card,
  who,
  agent,
  first,
  cooldown,
}: {
  card: ToolCard;
  who: string;
  agent: string;
  first: boolean;
  cooldown: Cooldown;
}) {
  const decide = useDecide(card.id);
  const { toolName, input, description, decisionReason, blockedPath, alwaysRules, defaultToNo } = card.request;
  // Until the card is gone, so that a second press cannot answer twice.
  const busy = decide.isPending || decide.isSuccess;
  const answer = (decision: 'allow_once' | 'allow_always' | 'deny') => {
    if (busy || cooldown.active()) return;
    cooldown.start();
    decide.mutate({ kind: 'tool', decision });
  };
  const why = toolName === 'Bash' && typeof input.description === 'string' ? input.description : description;

  return (
    <Card
      lamp="need"
      title={`${who} ${askText(toolName, input)}`}
      aside={formatTime(card.createdAt)}
      first={first}
      onPrimary={defaultToNo ? null : () => answer('allow_once')}
      error={decide.error}
    >
      <ToolInput name={toolName} input={input} />
      {why ? <p className="m-0 text-muted">{why}</p> : null}
      {blockedPath ? (
        <CardHint>
          นอก workspace: <code className="font-mono">{blockedPath}</code>
        </CardHint>
      ) : null}
      {decisionReason ? <CardHint>เหตุผลที่ถาม: {decisionReason}</CardHint> : null}
      {defaultToNo ? <CardHint>Claude Code แนะนำให้ตรวจคำสั่งนี้ก่อน จึงไม่รับ Ctrl+Enter</CardHint> : null}
      {alwaysRules ? (
        <CardHint>
          กฎที่จะเก็บถ้าอนุญาตเสมอ: <code className="font-mono">{alwaysRules.join(', ')}</code>
        </CardHint>
      ) : null}
      <CardButtons>
        <Button variant="accent" disabled={busy} onClick={() => answer('allow_once')}>
          อนุญาตครั้งนี้
        </Button>
        {alwaysRules ? (
          <Button variant="outline" disabled={busy} onClick={() => answer('allow_always')}>
            อนุญาตเสมอสำหรับ {agent}
          </Button>
        ) : null}
        <Button variant={defaultToNo ? 'outline' : 'ghost'} disabled={busy} onClick={() => answer('deny')}>
          ไม่อนุญาต
        </Button>
      </CardButtons>
    </Card>
  );
}
