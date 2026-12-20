import { ACTIVE_STATUSES, RESUMABLE_STATUSES } from '@harness/shared';
import type { SessionDto } from '@harness/shared';

type Session = Pick<SessionDto, 'status' | 'lastError'>;

/** Claude Code has not said that its last turn is over. Only Stop helps, because the session still has the write lock (DESIGN.md "Write lock"). */
export const isUnclear = ({ status, lastError }: Session) => status === 'error' && lastError?.code === 'turn_unclear';
export const canStop = (session: Session) => ACTIVE_STATUSES.includes(session.status) || isUnclear(session);
export const canResume = (session: Session) => RESUMABLE_STATUSES.includes(session.status) && !isUnclear(session);
