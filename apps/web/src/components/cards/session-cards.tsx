import type { PlanLimitWindow, SessionDto } from '@harness/shared';
import { useFreshCooldown } from '@/lib/cooldown.ts';
import { SESSION_ERROR_TEXT } from '@/lib/error-text.ts';
import { formatReset } from '@/lib/format.ts';
import { useSessionAction, useSettings } from '@/lib/queries.ts';
import { canResume } from '@/lib/session-actions.ts';
import { Button } from '../ui/button.tsx';
import { Card, CardButtons, CardHint, CardText } from './card.tsx';

type Props = { session: SessionDto; who: string };

const WINDOW: Record<PlanLimitWindow, string> = {
  five_hour: 'limit 5 ชั่วโมงของ plan',
  seven_day: 'limit รายสัปดาห์ของ plan',
  seven_day_opus: 'limit รายสัปดาห์ของ Opus',
  seven_day_sonnet: 'limit รายสัปดาห์ของ Sonnet',
  fable_share: 'ส่วนของ Fable ใน plan',
};

/** The plan is used up. The session goes on by itself after the reset, unless that is off or cannot work. */
export function LimitCard({ session, who }: Props) {
  const action = useSessionAction(session.id);
  const settings = useSettings().data?.values;
  const { window = null, resetsAt = null, extraUsage = false } = session.limit ?? {};
  const auto = resetsAt !== null && settings?.['limits.auto_resume'] === true && settings['claude.auth_mode'] === 'subscription';
  const busy = action.isPending;
  return (
    <Card lamp="hold" title={`${who} ชน ${window ? WINDOW[window] : 'limit ของ plan'}`} aside={resetsAt ? `รีเซ็ต ${formatReset(resetsAt)}` : 'ไม่รู้เวลารีเซ็ต'} error={action.error}>
      <CardText>งานที่ทำแล้วเก็บไว้ครบ {auto ? 'ระบบจะทำต่อเองเมื่อ limit reset' : 'กดทำต่อเองหลัง limit reset'}</CardText>
      {extraUsage ? (
        <CardHint>บัญชีนี้เปิด extra usage ไว้ ระบบจึงหยุดหลัง message แรกที่เสียเงินเพิ่ม ถ้าทำต่อก่อน reset จะเสียเงินได้อีก 1 message ต่อครั้ง</CardHint>
      ) : null}
      <CardButtons>
        <Button variant="outline" disabled={busy} onClick={() => action.mutate('resume')}>
          {auto ? 'ลองต่อตอนนี้' : 'ทำต่อ'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => action.mutate('interrupt')}>
          {auto ? 'ไม่ต้องทำต่อเอง' : 'หยุด'}
        </Button>
      </CardButtons>
    </Card>
  );
}

export function ErrorCard({ session, who }: Props) {
  const action = useSessionAction(session.id);
  const { title, help } = SESSION_ERROR_TEXT[session.lastError?.code ?? 'execution_error'];
  const helps = canResume(session) ? 'resume' : 'interrupt';
  return (
    <Card lamp="err" title={`${who} ${title}`} onPrimary={() => action.mutate(helps)} error={action.error}>
      <CardText>{help}</CardText>
      {session.lastError?.message ? (
        <pre tabIndex={0} className="code-block max-h-40 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap">
          {session.lastError.message}
        </pre>
      ) : null}
      <CardButtons>
        <Button variant="accent" disabled={action.isPending} onClick={() => action.mutate(helps)}>
          {helps === 'resume' ? 'ลองต่อ' : 'หยุด'}
        </Button>
      </CardButtons>
    </Card>
  );
}

/** Stopped by the user, or by a restart. Right after it appears it ignores clicks and Ctrl+Enter, like the ทำต่อ in ⋯. */
export function InterruptedCard({ session, who }: Props) {
  const action = useSessionAction(session.id);
  const cooldown = useFreshCooldown();
  const resume = () => {
    if (!cooldown.active()) action.mutate('resume');
  };
  return (
    <Card lamp="hold" title={`${who} หยุดอยู่`} onPrimary={resume} error={action.error}>
      <CardText>งานที่ทำแล้วเก็บไว้ครบ กดทำต่อ หรือส่งข้อความเพื่อสั่งใหม่</CardText>
      <CardButtons>
        <Button variant="outline" disabled={action.isPending} onClick={resume}>
          ทำต่อ
        </Button>
      </CardButtons>
    </Card>
  );
}
