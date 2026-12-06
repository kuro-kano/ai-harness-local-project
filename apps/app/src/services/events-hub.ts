import type { WebSocket } from 'ws';
import { WsEvent } from '@harness/shared';

/** Browser sockets on WS /ws. Every event goes to every logged-in tab (single user). */
export class EventsHub {
  readonly #sockets = new Set<WebSocket>();

  get size(): number {
    return this.#sockets.size;
  }

  add(socket: WebSocket): void {
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
    socket.on('error', () => this.#sockets.delete(socket));
  }

  broadcast(event: WsEvent): void {
    const text = JSON.stringify(WsEvent.parse(event));
    for (const socket of this.#sockets) {
      if (socket.readyState === socket.OPEN) socket.send(text);
    }
  }

  closeAll(): void {
    for (const socket of this.#sockets) socket.close(1001, 'app is shutting down');
    this.#sockets.clear();
  }
}
