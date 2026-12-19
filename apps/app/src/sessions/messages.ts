import type { SessionErrorCode } from '@harness/shared';
import { BUDGET_EXCEEDED_PREFIX } from '../gateway/errors.ts';

/**
 * What app reads from the SDK's messages (checked against SDK 0.3.337). The runner forwards them
 * unchecked, so every field can be missing.
 */
export type SdkMessage = {
  type: string;
  subtype?: string;
  session_id?: string;
  /** On `system/init`. */
  tools?: unknown;
  /** On `system/init` too: the mode the turn runs in. */
  permissionMode?: unknown;
  /** On `assistant`: why the API call failed. */
  error?: unknown;
  /** On `stream_event`. */
  event?: unknown;
  /** On `system/session_state_changed`. */
  state?: unknown;
  /** On `rate_limit_event`. */
  rate_limit_info?: unknown;
  message?: unknown;
  is_error?: boolean;
  api_error_status?: number | null;
  terminal_reason?: string;
  result?: unknown;
  errors?: unknown;
};

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function asSdkMessage(value: unknown): SdkMessage | null {
  return isRecord(value) && typeof value.type === 'string' ? (value as SdkMessage) : null;
}

/** How a turn ended. `aborted` and `budget` say nothing new: app itself caused them and has set the status. */
export type TurnOutcome =
  | { kind: 'success' | 'aborted' | 'budget' }
  | { kind: 'error'; code: Extract<SessionErrorCode, 'auth_failed' | 'max_turns' | 'api_error' | 'execution_error'>; status: number | null; message: string };

/**
 * Reads a `result`. A failed API call has subtype `success` with is_error true. `authFailed`
 * says whether an assistant message of the turn carried `authentication_failed`.
 */
export function turnOutcome(result: SdkMessage, authFailed: boolean): TurnOutcome {
  if (result.terminal_reason?.startsWith('aborted')) return { kind: 'aborted' };
  if (!result.is_error) return { kind: 'success' };
  const status = result.api_error_status ?? null;
  const details = typeof result.result === 'string' ? result.result : Array.isArray(result.errors) ? result.errors.join('\n') : '';
  const message = details.trim() || `The turn ended with ${result.subtype ?? 'an error'}.`;
  if (status === 400 && message.includes(BUDGET_EXCEEDED_PREFIX)) return { kind: 'budget' };
  if (result.subtype === 'error_max_turns') return { kind: 'error', code: 'max_turns', status, message };
  if (authFailed || status === 401) return { kind: 'error', code: 'auth_failed', status, message };
  return { kind: 'error', code: status !== null || result.terminal_reason === 'api_error' ? 'api_error' : 'execution_error', status, message };
}

/** Most bytes of one tool result that are stored (DESIGN.md `events`). */
export const TOOL_RESULT_MAX_BYTES = 32 * 1024;

/** The message as it is stored and shown: tool results are cut, everything else is unchanged. */
export function storedMessage(message: SdkMessage): unknown {
  if (message.type !== 'user') return message;
  const { tool_use_result: structured, ...rest } = message as SdkMessage & { tool_use_result?: unknown };
  // The same result again as data. The transcript shows the patch of an edit from it.
  const kept = [structured, withoutFiles(structured)].find((data) => data !== undefined && size(data) <= TOOL_RESULT_MAX_BYTES);
  const inner = isRecord(message.message) ? message.message : null;
  return {
    ...rest,
    ...(kept !== undefined && { tool_use_result: kept }),
    ...(inner && Array.isArray(inner.content) && { message: { ...inner, content: inner.content.map(cutToolResult) } }),
  };
}

/** The result of an edit without the whole file before and after it, so that the patch of a large file still fits. */
function withoutFiles(structured: unknown): unknown {
  if (!isRecord(structured) || !('structuredPatch' in structured || 'notebook_path' in structured)) return undefined;
  const { content: _content, originalFile: _originalFile, original_file: _before, updated_file: _after, ...rest } = structured;
  return rest;
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');

function cutToolResult(block: unknown): unknown {
  if (!isRecord(block) || block.type !== 'tool_result') return block;
  if (typeof block.content === 'string') return { ...block, content: cutText(block.content, TOOL_RESULT_MAX_BYTES) };
  if (!Array.isArray(block.content)) return block;
  let left = TOOL_RESULT_MAX_BYTES;
  const content = block.content.map((part: unknown) => {
    const bytes = size(part);
    const room = left;
    left = Math.max(0, left - bytes);
    if (bytes <= room) return part;
    if (isRecord(part) && typeof part.text === 'string') return { ...part, text: cutText(part.text, room) };
    // Half an image is no use.
    return { type: 'text', text: `[${isRecord(part) ? String(part.type) : 'content'} of ${bytes} bytes not stored]` };
  });
  return { ...block, content };
}

function cutText(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Back to the start of a character.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString('utf8')}\n[${bytes.length - end} more bytes not stored]`;
}
