import type { QueryClient } from '@tanstack/react-query';
import { WsEvent } from '@harness/shared';
import { queryKeys } from './queries.ts';

/**
 * WS /ws: app pushes events; each one invalidates the queries it affects. Reconnects
 * with backoff; the cookie authenticates the upgrade, the browser sends Origin.
 */
export function connectEvents(qc: QueryClient, onStatus?: (connected: boolean) => void): () => void {
  let socket: WebSocket | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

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
        break;
      case 'approval.created':
      case 'approval.resolved':
        void qc.invalidateQueries({ queryKey: queryKeys.tasks });
        break;
      case 'usage.updated':
        void qc.invalidateQueries({ queryKey: queryKeys.usage });
        if (event.taskId) void qc.invalidateQueries({ queryKey: queryKeys.task(event.taskId) });
        break;
      case 'session.event':
      case 'session.delta':
        // The transcript consumes these from P1 on.
        break;
    }
  };

  const open = () => {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    socket = new WebSocket(url);
    socket.onopen = () => {
      attempt = 0;
      onStatus?.(true);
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
