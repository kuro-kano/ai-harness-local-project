import type { z } from 'zod';
import {
  JSONRPC,
  RPC_ERROR,
  RpcError,
  RpcErrorMessage,
  RpcRequestMessage,
  RpcSuccessMessage,
} from './jsonrpc.ts';
import type { RpcErrorObject, RpcId } from './jsonrpc.ts';
import type { Contract, NotificationDef, RequestDef } from './methods.ts';

/**
 * One end of a bidirectional JSON-RPC 2.0 channel, independent of the transport.
 * The owner passes every incoming text frame to `receive()`, provides `send()`, and calls
 * `close()` when the transport goes away. Params and results are validated with the Zod
 * schemas of the contracts on both sides.
 *
 * `L` is the contract this end serves; `R` is the contract of the other end.
 */

export type RequestHandler<D extends RequestDef> = (
  params: z.output<D['params']>,
) => z.input<D['result']> | Promise<z.input<D['result']>>;

export type NotificationHandler<D extends NotificationDef> = (params: z.output<D['params']>) => void | Promise<void>;

export type RequestOptions = {
  /** Milliseconds to wait for the answer; null waits forever (approval cards can take hours). */
  timeoutMs?: number | null;
};

export type PeerOptions<L extends Contract, R extends Contract> = {
  local: L;
  remote: R;
  send: (text: string) => void;
  defaultTimeoutMs?: number;
  /** Problems that cannot be answered on the wire (bad notifications, stray responses). */
  onError?: (error: unknown, context: string) => void;
};

type Pending = {
  method: string;
  result: z.ZodType;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export class JsonRpcPeer<L extends Contract, R extends Contract> {
  readonly #local: L;
  readonly #remote: R;
  readonly #send: (text: string) => void;
  readonly #defaultTimeoutMs: number;
  readonly #onError: (error: unknown, context: string) => void;
  readonly #pending = new Map<RpcId, Pending>();
  readonly #requestHandlers = new Map<string, (params: unknown) => unknown>();
  readonly #notificationHandlers = new Map<string, (params: unknown) => void | Promise<void>>();
  #nextId = 1;
  #closed = false;

  constructor(options: PeerOptions<L, R>) {
    this.#local = options.local;
    this.#remote = options.remote;
    this.#send = options.send;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.#onError = options.onError ?? (() => {});
  }

  get closed(): boolean {
    return this.#closed;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  handle<M extends keyof L['requests'] & string>(method: M, handler: RequestHandler<L['requests'][M]>): this {
    this.#requestHandlers.set(method, handler as (params: unknown) => unknown);
    return this;
  }

  on<M extends keyof L['notifications'] & string>(method: M, handler: NotificationHandler<L['notifications'][M]>): this {
    this.#notificationHandlers.set(method, handler as (params: unknown) => void | Promise<void>);
    return this;
  }

  request<M extends keyof R['requests'] & string>(
    method: M,
    params: z.input<R['requests'][M]['params']>,
    options: RequestOptions = {},
  ): Promise<z.output<R['requests'][M]['result']>> {
    if (this.#closed) return Promise.reject(new RpcError(RPC_ERROR.NOT_CONNECTED, 'Not connected'));
    const def = this.#remote.requests[method] as RequestDef | undefined;
    if (!def) return Promise.reject(new RpcError(RPC_ERROR.METHOD_NOT_FOUND, `Unknown method: ${method}`));
    const parsed = def.params.safeParse(params);
    if (!parsed.success) {
      return Promise.reject(new RpcError(RPC_ERROR.INVALID_PARAMS, `Invalid params for ${method}`, parsed.error.issues));
    }

    const id = this.#nextId++;
    const timeoutMs = options.timeoutMs === undefined ? this.#defaultTimeoutMs : options.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(new RpcError(RPC_ERROR.TIMEOUT, `${method} timed out after ${timeoutMs} ms`));
            }, timeoutMs);
      this.#pending.set(id, { method, result: def.result, resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.#send(JSON.stringify({ jsonrpc: JSONRPC, id, method, params: parsed.data }));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new RpcError(RPC_ERROR.NOT_CONNECTED, `Could not send ${method}: ${String(error)}`));
      }
    });
  }

  notify<M extends keyof R['notifications'] & string>(method: M, params: z.input<R['notifications'][M]['params']>): void {
    if (this.#closed) throw new RpcError(RPC_ERROR.NOT_CONNECTED, 'Not connected');
    const def = this.#remote.notifications[method] as NotificationDef | undefined;
    if (!def) throw new RpcError(RPC_ERROR.METHOD_NOT_FOUND, `Unknown notification: ${method}`);
    const parsed = def.params.safeParse(params);
    if (!parsed.success) {
      throw new RpcError(RPC_ERROR.INVALID_PARAMS, `Invalid params for ${method}`, parsed.error.issues);
    }
    this.#send(JSON.stringify({ jsonrpc: JSONRPC, method, params: parsed.data }));
  }

  /** Feed one incoming text frame. Resolves after a request's answer has been sent. */
  async receive(text: string): Promise<void> {
    if (this.#closed) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.#reply(null, { code: RPC_ERROR.PARSE_ERROR, message: 'Parse error' });
      return;
    }
    if (!isRecord(message) || message.jsonrpc !== JSONRPC) {
      this.#reply(null, { code: RPC_ERROR.INVALID_REQUEST, message: 'Invalid request (batches are not supported)' });
      return;
    }
    if (typeof message.method === 'string') {
      if (message.id === undefined) await this.#onNotification(message);
      else await this.#onRequest(message);
      return;
    }
    if ('result' in message || 'error' in message) {
      this.#onResponse(message);
      return;
    }
    this.#reply(null, { code: RPC_ERROR.INVALID_REQUEST, message: 'Invalid request' });
  }

  /** Reject every pending request and stop accepting traffic. */
  close(reason = 'Connection closed'): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new RpcError(RPC_ERROR.NOT_CONNECTED, `${pending.method}: ${reason}`));
      this.#pending.delete(id);
    }
  }

  async #onRequest(message: Record<string, unknown>): Promise<void> {
    const parsed = RpcRequestMessage.safeParse(message);
    if (!parsed.success) {
      this.#reply(null, { code: RPC_ERROR.INVALID_REQUEST, message: 'Invalid request' });
      return;
    }
    const { id, method, params } = parsed.data;
    const def = this.#local.requests[method] as RequestDef | undefined;
    const handler = this.#requestHandlers.get(method);
    if (!def || !handler) {
      this.#reply(id, { code: RPC_ERROR.METHOD_NOT_FOUND, message: `Method not available: ${method}` });
      return;
    }
    const input = def.params.safeParse(params ?? {});
    if (!input.success) {
      this.#reply(id, { code: RPC_ERROR.INVALID_PARAMS, message: `Invalid params for ${method}`, data: input.error.issues });
      return;
    }
    let output: unknown;
    try {
      output = await handler(input.data);
    } catch (error) {
      this.#reply(
        id,
        error instanceof RpcError
          ? error.toObject()
          : { code: RPC_ERROR.INTERNAL_ERROR, message: error instanceof Error ? error.message : String(error) },
      );
      return;
    }
    const result = def.result.safeParse(output);
    if (!result.success) {
      this.#onError(result.error, `handler for ${method} returned an invalid result`);
      this.#reply(id, { code: RPC_ERROR.INTERNAL_ERROR, message: `Handler for ${method} returned an invalid result` });
      return;
    }
    this.#write({ jsonrpc: JSONRPC, id, result: result.data ?? null });
  }

  async #onNotification(message: Record<string, unknown>): Promise<void> {
    const method = message.method as string;
    const def = this.#local.notifications[method] as NotificationDef | undefined;
    const handler = this.#notificationHandlers.get(method);
    if (!def || !handler) {
      this.#onError(new RpcError(RPC_ERROR.METHOD_NOT_FOUND, `No handler for notification ${method}`), 'notification');
      return;
    }
    const input = def.params.safeParse(message.params ?? {});
    if (!input.success) {
      this.#onError(input.error, `invalid params for notification ${method}`);
      return;
    }
    try {
      await handler(input.data);
    } catch (error) {
      this.#onError(error, `notification handler for ${method}`);
    }
  }

  #onResponse(message: Record<string, unknown>): void {
    const id = message.id;
    const pending = id === null || id === undefined ? undefined : this.#pending.get(id as RpcId);
    if (!pending) {
      const err = RpcErrorMessage.safeParse(message);
      this.#onError(err.success ? new RpcError(err.data.error.code, err.data.error.message) : message, 'unmatched response');
      return;
    }
    this.#pending.delete(id as RpcId);
    clearTimeout(pending.timer);

    if ('error' in message) {
      const err = RpcErrorMessage.safeParse(message);
      pending.reject(
        err.success
          ? new RpcError(err.data.error.code, err.data.error.message, err.data.error.data)
          : new RpcError(RPC_ERROR.INVALID_RESULT, `Malformed error response to ${pending.method}`),
      );
      return;
    }
    const ok = RpcSuccessMessage.safeParse(message);
    const result = ok.success ? pending.result.safeParse(ok.data.result) : undefined;
    if (!result?.success) {
      pending.reject(
        new RpcError(RPC_ERROR.INVALID_RESULT, `Invalid result for ${pending.method}`, result?.error.issues),
      );
      return;
    }
    pending.resolve(result.data);
  }

  #reply(id: RpcId | null, error: RpcErrorObject): void {
    this.#write({ jsonrpc: JSONRPC, id, error });
  }

  #write(message: object): void {
    try {
      this.#send(JSON.stringify(message));
    } catch (error) {
      this.#onError(error, 'send failed');
    }
  }
}
