import { and, asc, desc, eq, gt, gte, inArray, max, sql } from 'drizzle-orm';
import { HARNESS_EVENT } from '@harness/shared';
import type { SessionEventDto, SessionEventsResponse } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { events } from '../db/schema.ts';
import type { EventsHub } from './events-hub.ts';

const DTO = { seq: events.seq, type: events.type, payload: events.payloadJson, createdAt: events.createdAt };

export type StoredEvent = SessionEventDto & { id: number; sessionId: string };

/** The transcript of each session (DESIGN.md `events`): a growing `seq` per session, no deltas. */
export class SessionEventsService {
  readonly #db: Db;
  readonly #hub: Pick<EventsHub, 'broadcast'>;

  constructor(db: Db, hub: Pick<EventsHub, 'broadcast'>) {
    this.#db = db;
    this.#hub = hub;
  }

  /** Stores an event and sends it to the browser. */
  add(sessionId: string, type: string, payload: unknown): void {
    this.announce(this.store(sessionId, type, payload));
  }

  /** Stores an event the browser does not see until announce(). */
  store(sessionId: string, type: string, payload: unknown): StoredEvent {
    return this.#db.transaction((tx) => {
      const last = tx.select({ seq: max(events.seq) }).from(events).where(eq(events.sessionId, sessionId)).get();
      const row = tx
        .insert(events)
        .values({ sessionId, seq: (last?.seq ?? 0) + 1, type, payloadJson: payload, createdAt: Date.now() })
        .returning()
        .get();
      return { id: row.id, sessionId, seq: row.seq, type, payload, createdAt: row.createdAt };
    });
  }

  /** Also for an event that the browser has already: it takes the new payload of a `seq` that it knows. */
  announce(event: Pick<StoredEvent, 'sessionId' | 'seq' | 'type' | 'payload'>): void {
    this.#hub.broadcast({ type: 'session.event', sessionId: event.sessionId, seq: event.seq, eventType: event.type, payload: event.payload });
  }

  /** Changes an event that is stored already. The browser sees it when the event is announced or read again. */
  amend(sessionId: string, seq: number, payload: unknown): void {
    this.#db.update(events).set({ payloadJson: payload }).where(and(eq(events.sessionId, sessionId), eq(events.seq, seq))).run();
  }

  /** Takes back an event that was never announced. */
  remove(event: StoredEvent): void {
    this.#db.delete(events).where(eq(events.id, event.id)).run();
  }

  list(sessionId: string, after: number, limit = 500): SessionEventsResponse {
    const rows = this.#db
      .select(DTO)
      .from(events)
      .where(and(eq(events.sessionId, sessionId), gt(events.seq, after)))
      .orderBy(asc(events.seq))
      .limit(limit + 1)
      .all();
    return { events: rows.slice(0, limit), hasMore: rows.length > limit };
  }

  /** Every event of a type, oldest first. */
  ofType(sessionId: string, type: string): SessionEventDto[] {
    return this.#db.select(DTO).from(events).where(and(eq(events.sessionId, sessionId), eq(events.type, type))).orderBy(asc(events.seq)).all();
  }

  /** Messages that wait for the session's turn, oldest first (`unsent` of HarnessMessageEvent). */
  unsent(sessionId: string): StoredEvent[] {
    return this.#db
      .select({ id: events.id, sessionId: events.sessionId, ...DTO })
      .from(events)
      .where(and(eq(events.sessionId, sessionId), eq(events.type, HARNESS_EVENT.message), sql`json_extract(${events.payloadJson}, '$.unsent')`))
      .orderBy(asc(events.seq))
      .all();
  }

  /** The newest text that the model wrote, or null. One assistant message holds one content block. */
  lastText(sessionId: string): string | null {
    const row = this.#db
      .select({ payload: events.payloadJson })
      .from(events)
      .where(and(eq(events.sessionId, sessionId), eq(events.type, 'assistant'), sql`json_extract(${events.payloadJson}, '$.message.content[0].type') = 'text'`))
      .orderBy(desc(events.seq))
      .limit(1)
      .get();
    const text = (row?.payload as { message: { content: { text?: unknown }[] } } | undefined)?.message.content[0]?.text;
    return typeof text === 'string' ? text : null;
  }

  /**
   * Whether the conversation was compacted or cleared at that time or later: what its last request held before says
   * nothing about the next one.
   */
  shortenedSince(sessionId: string, at: number): boolean {
    const row = this.#db
      .select({ seq: events.seq })
      .from(events)
      .where(
        and(
          eq(events.sessionId, sessionId),
          // First: the time stands behind the payload, which can be large.
          inArray(events.type, ['conversation_reset', 'system']),
          sql`(${events.type} = 'conversation_reset' OR json_extract(${events.payloadJson}, '$.subtype') = 'compact_boundary')`,
          gte(events.createdAt, at),
        ),
      )
      .limit(1)
      .get();
    return row !== undefined;
  }

  /** The newest event of a type, or null. */
  last(sessionId: string, type: string): SessionEventDto | null {
    const row = this.#db
      .select(DTO)
      .from(events)
      .where(and(eq(events.sessionId, sessionId), eq(events.type, type)))
      .orderBy(desc(events.seq))
      .limit(1)
      .get();
    return row ?? null;
  }
}
