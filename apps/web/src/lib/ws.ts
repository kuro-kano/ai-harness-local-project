import type { QueryClient } from '@tanstack/react-query';
import { HARNESS_EVENT, WsEvent } from '@harness/shared';
import { transcripts } from '@/stores/transcripts.ts';
import { queryKeys } from './queries.ts';

/**
 * WS /ws: app pushes events; each one invalidates the queries it affects, and the ones of a
 * session also go to its transcript. After a reconnect everything is read again. Reconnects
 * with backoff; the cookie authenticates the upgrade, the browser sends Origin.
 */
export function connectEvents(qc: QueryClient, onStatus?: (connected: boolean) => void): () => void {
  let socket: WebSocket | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let wasConnected = false;

  const handle = (event: WsEvent) => {
    switch (event.type) {
      case 'task.updated':
      case 'plan.updated':
        void qc.invalidateQueries({ queryKey: queryKeys.tasks });
        void qc.invalidateQueries({ queryKey: queryKeys.task(event.taskId) });
        break;
      case 'session.updated':
        void qc.invalidateQueries({ queryKey: queryKeys.task(event.taskId) });
        void qc.invalidateQueries({ queryKey: queryKeys.tasks });
        // A turn began or ended: there may be a new snapshot, other files, and nobody at work any more.
        void qc.invalidateQueries({ queryKey: queryKeys.allSnapshots });
        break;
      case 'approval.created':
      case 'approval.resolved':
        void qc.invalidateQueries({ queryKey: queryKeys.tasks });
        // `resolved` does not name its task. Only the one on screen is fetched.
        void qc.invalidateQueries({ queryKey: queryKeys.allTasks });
        break;
      case 'models.updated':
        void qc.invalidateQueries({ queryKey: queryKeys.models });
        // The warnings of agents and plans go by the list, and so does the select in Settings.
        void qc.invalidateQueries({ queryKey: queryKeys.agents });
        void qc.invalidateQueries({ queryKey: queryKeys.settings });
        void qc.invalidateQueries({ queryKey: queryKeys.allTasks });
        break;
      case 'usage.updated':
        void qc.invalidateQueries({ queryKey: queryKeys.usage });
        if (event.taskId) void qc.invalidateQueries({ queryKey: queryKeys.task(event.taskId) });
        break;
      case 'session.event':
        transcripts.event(event.sessionId, { seq: event.seq, type: event.eventType, payload: event.payload, createdAt: Date.now() });
        // A failed login turns Claude red.
        if (event.eventType === HARNESS_EVENT.error) void qc.invalidateQueries({ queryKey: queryKeys.health });
        break;
      case 'session.delta':
        transcripts.delta(event.sessionId, event.delta);
        break;
    }
  };

  const open = () => {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    socket = new WebSocket(url);
    socket.onopen = () => {
      attempt = 0;
      onStatus?.(true);
      if (wasConnected) {
        void qc.invalidateQueries();
        transcripts.reconnected();
      }
      wasConnected = true;
    };
    socket.onmessage = (message) => {
      if (typeof message.data !== 'string') return;
      try {
        const parsed = WsEvent.safeParse(JSON.parse(message.data));
        if (parsed.success) handle(parsed.data);
      } catch {
        // ignore malformed frames
      }
    };
    socket.onclose = () => {
      onStatus?.(false);
      if (stopped) return;
      const delay = Math.min(30_000, 500 * 2 ** attempt++);
      timer = setTimeout(open, delay);
    };
  };

  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    socket?.close();
  };
}
