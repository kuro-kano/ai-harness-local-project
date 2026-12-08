import { useEffect } from 'react';
import { create } from 'zustand';
import { SessionEventsResponse } from '@harness/shared';
import type { SessionEventDto } from '@harness/shared';
import { api } from '@/lib/api.ts';
import { EMPTY_TRANSCRIPT, applyDelta, applyEvents } from '@/lib/transcript.ts';
import type { Transcript } from '@/lib/transcript.ts';

export type OpenTranscript = { transcript: Transcript; loading: boolean; error: string | null };

type Feed = {
  id: string;
  /** Live events that wait for the history in front of them. */
  waiting: SessionEventDto[];
  fetching: boolean;
  /** Asked to fetch while a fetch was running. */
  again: boolean;
};

const useStore = create<Record<string, OpenTranscript>>(() => ({}));
const feeds = new Map<string, Feed>();

const update = (id: string, change: (open: OpenTranscript) => Partial<OpenTranscript>) =>
  useStore.setState((all) => (all[id] ? { [id]: { ...all[id], ...change(all[id]) } } : all));
const lastSeq = (id: string) => useStore.getState()[id]?.transcript.lastSeq ?? 0;

/**
 * Fetches everything after the last known event. The answer is complete, so a `seq` that is
 * missing in it does not exist (app takes back a message it could not deliver).
 */
async function catchUp(feed: Feed): Promise<void> {
  if (feed.fetching) {
    feed.again = true;
    return;
  }
  feed.fetching = true;
  const isOpen = () => feeds.get(feed.id) === feed;
  try {
    let more = true;
    while (more && isOpen()) {
      feed.again = false;
      const page = await api(`/sessions/${encodeURIComponent(feed.id)}/events?after=${lastSeq(feed.id)}`, { schema: SessionEventsResponse });
      if (!isOpen()) return;
      update(feed.id, ({ transcript }) => ({ transcript: applyEvents(transcript, page.events) }));
      more = page.hasMore || feed.again || !takeWaiting(feed);
    }
    if (isOpen()) update(feed.id, () => ({ loading: false, error: null }));
  } catch (error) {
    if (isOpen()) update(feed.id, () => ({ loading: false, error: error instanceof Error ? error.message : String(error) }));
  } finally {
    feed.fetching = false;
  }
}

/** Adds the live events that follow on what is known. False when there is a gap before one of them. */
function takeWaiting(feed: Feed): boolean {
  feed.waiting.sort((a, b) => a.seq - b.seq);
  while (feed.waiting.length > 0 && feed.waiting[0]!.seq <= lastSeq(feed.id) + 1) {
    const event = feed.waiting.shift()!;
    update(feed.id, ({ transcript }) => ({ transcript: applyEvents(transcript, [event]) }));
  }
  return feed.waiting.length === 0;
}

/** What WS /ws brings. Sessions that are not on screen are ignored; they are fetched when opened. */
export const transcripts = {
  event(sessionId: string, event: SessionEventDto): void {
    const feed = feeds.get(sessionId);
    if (!feed) return;
    feed.waiting.push(event);
    if (!feed.fetching && !takeWaiting(feed)) void catchUp(feed);
  },
  delta(sessionId: string, delta: unknown): void {
    update(sessionId, ({ transcript }) => ({ transcript: applyDelta(transcript, delta) }));
  },
  /** After a reconnect: events are fetched, but the deltas in between are gone. */
  reconnected(): void {
    for (const feed of feeds.values()) {
      update(feed.id, ({ transcript }) => ({ transcript: { ...transcript, partial: null } }));
      void catchUp(feed);
    }
  },
  retry(sessionId: string): void {
    const feed = feeds.get(sessionId);
    if (feed) void catchUp(feed);
  },
  open(sessionId: string): () => void {
    const feed: Feed = { id: sessionId, waiting: [], fetching: false, again: false };
    feeds.set(sessionId, feed);
    useStore.setState({ [sessionId]: { transcript: EMPTY_TRANSCRIPT, loading: true, error: null } });
    void catchUp(feed);
    return () => {
      if (feeds.get(sessionId) !== feed) return;
      feeds.delete(sessionId);
      useStore.setState(({ [sessionId]: _closed, ...rest }) => rest, true);
    };
  },
};

const NOT_OPEN: OpenTranscript = { transcript: EMPTY_TRANSCRIPT, loading: true, error: null };

/** The transcript of the session on screen, kept up to date while the component is mounted. */
export function useTranscript(sessionId: string | undefined): OpenTranscript {
  useEffect(() => (sessionId ? transcripts.open(sessionId) : undefined), [sessionId]);
  return useStore((all) => (sessionId ? all[sessionId] : undefined)) ?? NOT_OPEN;
}
