import { z } from 'zod';

/** JSON-RPC 2.0 envelopes (https://www.jsonrpc.org/specification). Batches are not used. */

export const JSONRPC = '2.0';

export const RPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  // Implementation-defined codes (-32000 to -32099).
  TIMEOUT: -32000,
  NOT_CONNECTED: -32001,
  INVALID_RESULT: -32002,
  /** session.send, interrupt, close, setPermissionMode or setModel for a session the runner does not have open. */
  SESSION_NOT_LIVE: -32003,
  /** session.setPermissionMode: Claude Code does not take the mode, for example `auto` on a model without it. */
  MODE_REFUSED: -32004,
  /** session.setModel: Claude Code does not take the model, and stays on the one it had. */
  MODEL_REFUSED: -32005,
} as const;

export const RpcId = z.union([z.string(), z.number()]);
export type RpcId = z.infer<typeof RpcId>;

export const RpcErrorObject = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcErrorObject = z.infer<typeof RpcErrorObject>;

export const RpcRequestMessage = z.object({
  jsonrpc: z.literal(JSONRPC),
  id: RpcId,
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcRequestMessage = z.infer<typeof RpcRequestMessage>;

export const RpcNotificationMessage = z.object({
  jsonrpc: z.literal(JSONRPC),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcNotificationMessage = z.infer<typeof RpcNotificationMessage>;

export const RpcSuccessMessage = z.object({
  jsonrpc: z.literal(JSONRPC),
  id: RpcId,
  result: z.unknown(),
});
export type RpcSuccessMessage = z.infer<typeof RpcSuccessMessage>;

export const RpcErrorMessage = z.object({
  jsonrpc: z.literal(JSONRPC),
  id: RpcId.nullable(),
  error: RpcErrorObject,
});
export type RpcErrorMessage = z.infer<typeof RpcErrorMessage>;

export type RpcMessage = RpcRequestMessage | RpcNotificationMessage | RpcSuccessMessage | RpcErrorMessage;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }

  toObject(): RpcErrorObject {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}
