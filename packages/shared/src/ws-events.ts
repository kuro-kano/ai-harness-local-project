import { z } from 'zod';
import { ApprovalKind } from './enums.ts';

/** Events app pushes to the browser over WS /ws (DESIGN.md "Browser ↔ app"). */
export const WsEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.updated'), taskId: z.string() }),
  z.object({ type: z.literal('session.updated'), taskId: z.string(), sessionId: z.string() }),
  z.object({
    type: z.literal('session.event'),
    sessionId: z.string(),
    seq: z.number().int(),
    eventType: z.string(),
    payload: z.unknown(),
  }),
  /** Streaming text from partial messages; never stored. */
  z.object({ type: z.literal('session.delta'), sessionId: z.string(), delta: z.unknown() }),
  z.object({ type: z.literal('plan.updated'), taskId: z.string(), planId: z.string() }),
  z.object({
    type: z.literal('approval.created'),
    approvalId: z.string(),
    taskId: z.string().nullable(),
    sessionId: z.string().nullable(),
    kind: ApprovalKind,
  }),
  z.object({ type: z.literal('approval.resolved'), approvalId: z.string() }),
  z.object({ type: z.literal('models.updated') }),
  z.object({ type: z.literal('usage.updated'), taskId: z.string().nullable() }),
]);
export type WsEvent = z.infer<typeof WsEvent>;
export type WsEventType = WsEvent['type'];
