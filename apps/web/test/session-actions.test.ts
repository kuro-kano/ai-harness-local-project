import { describe, expect, it } from 'vitest';
import type { SessionDto } from '@harness/shared';
import { canResume, canStop } from '@/lib/session-actions.ts';

describe('what the user can do with a session', () => {
  it.each([
    ['queued', null, { stop: true, resume: false }],
    ['running', null, { stop: true, resume: false }],
    ['idle', null, { stop: false, resume: false }],
    ['interrupted', null, { stop: false, resume: true }],
    ['error', 'api_error', { stop: false, resume: true }],
    // It still has the write lock, which only Stop frees.
    ['error', 'turn_unclear', { stop: true, resume: false }],
  ] as const)('%s, %s', (status, code, expected) => {
    const session: Pick<SessionDto, 'status' | 'lastError'> = { status, lastError: code && { code, message: '' } };
    expect({ stop: canStop(session), resume: canResume(session) }).toEqual(expected);
  });
});
