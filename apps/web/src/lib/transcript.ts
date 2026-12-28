import {
  HARNESS_EVENT,
  HarnessAutoAcceptEvent,
  HarnessMessageEvent,
  HarnessNotRunEvent,
  HarnessProgressEvent,
  HarnessResultEvent,
  HarnessSnapshotFailedEvent,
  SessionError,
  SessionLimit,
} from '@harness/shared';
import type { SessionEventDto } from '@harness/shared';

/**
 * The transcript of one session, built from its stored events (`seq` grows, nothing is missing
 * for long) and from the deltas of the message that is being written. Pure functions; fetching
 * and live updates are in stores/transcripts.ts.
 */

/** `key` starts with the seq of its event (lib/rounds.ts reads it from there). */
type Base = { key: string; at: number };
export type ToolItem = Base & {
  kind: 'tool';
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  /** `output` is the result as data (`tool_use_result`), when app stored it. Its shape depends on the tool. */
  result: { text: string; isError: boolean; output?: unknown } | null;
  /** Its card closed without an answer. */
  notRun: boolean;
};
export type TranscriptItem =
  | ToolItem
  | (Base & { kind: 'message' } & HarnessMessageEvent)
  | (Base & { kind: 'text'; text: string })
  /** A summary of what the model thought, or its note on what it does next. Never empty. */
  | (Base & { kind: 'thinking'; text: string })
  | (Base & { kind: 'error'; error: SessionError })
  | (Base & { kind: 'limited'; limit: SessionLimit })
  | (Base & { kind: 'auto-accept' } & HarnessAutoAcceptEvent)
  | (Base & { kind: 'snapshot-failed' } & HarnessSnapshotFailedEvent)
  /** In main's transcript: what worker `worker` said with report_progress. Not a message: main never gets it. */
  | (Base & { kind: 'progress'; worker: string; text: string })
  | (Base & { kind: 'note'; note: 'stopped' | 'compacted' });

/** A content block that is still being written. */
export type PartialBlock = { index: number; type: string; text: string; toolName: string | null };

export type Transcript = {
  lastSeq: number;
  items: TranscriptItem[];
  partial: { messageId: string; blocks: PartialBlock[] } | null;
  /** From the newest system/init. `permissionMode` also follows the changes during a turn. */
  info: { cwd: string; permissionMode: string; tools: string[] } | null;
  /** Claude Code is trying a failed API call again. */
  retry: { attempt: number; max: number } | null;
  /** The first item of the turn that runs, or that comes next. A message sent during a turn does not start one. */
  turnFrom: number;
  /** Of main: which of its texts app took for the result of a round, oldest first (DESIGN.md "ผลของงาน"). */
  results: HarnessResultEvent[];
};

export const EMPTY_TRANSCRIPT: Transcript = { lastSeq: 0, items: [], partial: null, info: null, retry: null, turnFrom: 0, results: [] };

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const blocksOf = (message: unknown): Json[] => {
  const content = isRecord(message) ? message.content : undefined;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isRecord) : [];
};

/**
 * Adds stored events. Those it already has only end what was being written, or bring the new payload of a
 * message that app changed: one that waited has gone out (its `unsent` is gone).
 */
export function applyEvents(state: Transcript, events: readonly SessionEventDto[]): Transcript {
  const next = { ...state, items: [...state.items] };
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    // The final block can arrive with the history before its last deltas arrive live.
    if (event.type === 'assistant') endPartial(next, event.payload);
    if (event.seq <= next.lastSeq) {
      if (event.type === HARNESS_EVENT.message) changeMessage(next, event);
      continue;
    }
    next.lastSeq = event.seq;
    addEvent(next, event);
  }
  return next;
}

/** Where it stands and the time that it shows stay as they were. */
function changeMessage(t: Transcript, { seq, payload }: SessionEventDto): void {
  const key = String(seq);
  const i = t.items.findIndex((item) => item.key === key && item.kind === 'message');
  const message = HarnessMessageEvent.safeParse(payload).data;
  if (i < 0 || !message) return;
  t.items[i] = { kind: 'message', key, at: t.items[i]!.at, ...message };
}

function addEvent(t: Transcript, { seq, type, payload, createdAt: at }: SessionEventDto): void {
  const key = String(seq);
  switch (type) {
    case HARNESS_EVENT.message: {
      const message = HarnessMessageEvent.safeParse(payload).data;
      if (message) t.items.push({ kind: 'message', key, at, ...message });
      return;
    }
    case HARNESS_EVENT.error: {
      const error = SessionError.safeParse(payload).data;
      if (error) t.items.push({ kind: 'error', key, at, error });
      return;
    }
    case HARNESS_EVENT.limited: {
      const limit = SessionLimit.safeParse(payload).data;
      if (limit) t.items.push({ kind: 'limited', key, at, limit });
      return;
    }
    case HARNESS_EVENT.autoAccept: {
      const change = HarnessAutoAcceptEvent.safeParse(payload).data;
      if (change) t.items.push({ kind: 'auto-accept', key, at, ...change });
      return;
    }
    case HARNESS_EVENT.snapshotFailed: {
      const failure = HarnessSnapshotFailedEvent.safeParse(payload).data;
      if (failure) t.items.push({ kind: 'snapshot-failed', key, at, ...failure });
      return;
    }
    case HARNESS_EVENT.progress: {
      const progress = HarnessProgressEvent.safeParse(payload).data;
      if (progress) t.items.push({ kind: 'progress', key, at, worker: progress.key, text: progress.text });
      return;
    }
    case HARNESS_EVENT.result: {
      const result = HarnessResultEvent.safeParse(payload).data;
      if (result) t.results = [...t.results, result];
      return;
    }
    case HARNESS_EVENT.notRun: {
      const call = HarnessNotRunEvent.safeParse(payload).data;
      if (call) updateTool(t, call.toolUseId, { notRun: true });
      return;
    }
  }
  // Messages of subagents: the Agent tool is always denied, so this is only a safeguard.
  if (!isRecord(payload) || payload.parent_tool_use_id) return;

  if (type === 'system') {
    if (payload.subtype === 'init') {
      t.turnFrom = t.items.length;
      const tools = Array.isArray(payload.tools) ? payload.tools.filter((x) => typeof x === 'string') : [];
      t.info = { cwd: str(payload.cwd), permissionMode: str(payload.permissionMode), tools };
    } else if (payload.subtype === 'status') {
      if (t.info && str(payload.permissionMode)) t.info = { ...t.info, permissionMode: str(payload.permissionMode) };
    } else if (payload.subtype === 'compact_boundary') {
      t.items.push({ kind: 'note', key, at, note: 'compacted' });
    } else if (payload.subtype === 'api_retry') {
      t.retry = { attempt: Number(payload.attempt) || 1, max: Number(payload.max_retries) || 0 };
    }
    return;
  }
  if (type === 'assistant') {
    t.retry = null;
    // Claude Code writes these itself when a call fails; harness.error and harness.limited say it better.
    if (payload.error && isRecord(payload.message) && payload.message.model === '<synthetic>') return;
    blocksOf(payload.message).forEach((block, i) => {
      if (block.type === 'text' && str(block.text).trim()) t.items.push({ kind: 'text', key: `${seq}.${i}`, at, text: str(block.text) });
      // Most blocks have no text: the API sends it only to sessions that ask for summaries.
      if (block.type === 'thinking' && str(block.thinking).trim()) t.items.push({ kind: 'thinking', key: `${seq}.${i}`, at, text: str(block.thinking).trim() });
      if (block.type === 'tool_use') {
        const input = isRecord(block.input) ? block.input : {};
        t.items.push({ kind: 'tool', key: `${seq}.${i}`, at, toolUseId: str(block.id), name: str(block.name), input, result: null, notRun: false });
      }
    });
    return;
  }
  if (type === 'user') {
    const blocks = blocksOf(payload.message);
    // It belongs to the message, and the SDK sends one message per result.
    const output = blocks.filter((b) => b.type === 'tool_result').length === 1 ? payload.tool_use_result : undefined;
    for (const block of blocks) {
      if (block.type === 'tool_result') updateTool(t, str(block.tool_use_id), { result: { text: resultText(block.content), isError: block.is_error === true, output } });
      else if (str(block.text).startsWith('[Request interrupted by user')) t.items.push({ kind: 'note', key, at, note: 'stopped' });
    }
    return;
  }
  if (type === 'result') {
    t.turnFrom = t.items.length;
    t.partial = null;
    t.retry = null;
  }
}

function updateTool(t: Transcript, toolUseId: string, change: Partial<ToolItem>): void {
  const index = t.items.findLastIndex((item) => item.kind === 'tool' && item.toolUseId === toolUseId);
  if (index >= 0) t.items[index] = { ...(t.items[index] as ToolItem), ...change };
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isRecord)
    .map((part) => (part.type === 'text' ? str(part.text) : `[${str(part.type)}]`))
    .join('\n');
}

/** The SDK sends one assistant message per content block, in order, all with the same message id. */
function endPartial(t: Transcript, payload: unknown): void {
  const message = isRecord(payload) ? payload.message : undefined;
  if (!t.partial || !isRecord(message) || message.id !== t.partial.messageId) return;
  let blocks = t.partial.blocks;
  for (const { type } of blocksOf(message)) {
    const done = blocks.find((b) => b.type === type);
    if (done) blocks = blocks.filter((b) => b !== done);
  }
  t.partial = { ...t.partial, blocks };
}

/** One streaming event of the Messages API (`session.delta`). A block whose start was missed stays hidden until it is final. */
export function applyDelta(state: Transcript, delta: unknown): Transcript {
  if (!isRecord(delta)) return state;
  if (delta.type === 'message_start') {
    return { ...state, retry: null, partial: { messageId: isRecord(delta.message) ? str(delta.message.id) : '', blocks: [] } };
  }
  const { partial } = state;
  if (!partial) return state;
  if (delta.type === 'content_block_start' && isRecord(delta.content_block)) {
    const { type, text, name } = delta.content_block;
    const block: PartialBlock = { index: Number(delta.index), type: str(type), text: str(text), toolName: str(name) || null };
    return { ...state, partial: { ...partial, blocks: [...partial.blocks, block] } };
  }
  if (delta.type === 'content_block_delta' && isRecord(delta.delta) && (delta.delta.type === 'text_delta' || delta.delta.type === 'thinking_delta')) {
    const added = str(delta.delta.type === 'text_delta' ? delta.delta.text : delta.delta.thinking);
    const blocks = partial.blocks.map((b) => (b.index === delta.index ? { ...b, text: b.text + added } : b));
    return { ...state, partial: { ...partial, blocks } };
  }
  return state;
}
