import { describe, expect, it } from 'vitest';
import { ZERO_USAGE } from '@harness/shared';
import { UsageTracker } from '../src/sessions/usage-tracker.ts';

const MODEL = 'claude-sonnet-5-5';
const usage = (input: number, output: number, extra: object = {}) => ({ input_tokens: input, output_tokens: output, ...extra });
const start = (id: string, u: object) => ({ type: 'stream_event', event: { type: 'message_start', message: { id, model: MODEL, usage: u } } });
const delta = (u: object) => ({ type: 'stream_event', event: { type: 'message_delta', usage: u } });
const STOP = { type: 'stream_event', event: { type: 'message_stop' } };
const assistant = (id: string, u: object, model = MODEL) => ({ type: 'assistant', message: { id, model, usage: u, content: [] } });

/** Plays messages into a ledger the way SessionManager does; returns its rows. */
function ledger(...messages: ({ type: string } | 'gap')[]) {
  const tracker = new UsageTracker();
  const rows: object[] = [];
  let writes = 0;
  for (const message of messages) {
    if (message === 'gap') {
      tracker.gap();
      continue;
    }
    const tracked = tracker.read(message);
    if (!tracked) continue;
    writes++;
    tracked.rowId ??= rows.push({}) - 1;
    rows[tracked.rowId] = { ...tracked.tokens };
  }
  return { rows, writes };
}
const tokens = (input: number, output: number, extra: object = {}) => ({ ...ZERO_USAGE, input, output, ...extra });

describe('UsageTracker', () => {
  it('keeps one row for an API message that arrives in three parts, with the final output', () => {
    const part = assistant('m1', usage(100, 1));
    const { rows, writes } = ledger(start('m1', usage(100, 1)), part, part, part, delta(usage(100, 250, { server_tool_use: { web_search_requests: 2 } })), STOP);
    expect(rows).toEqual([tokens(100, 250, { webSearches: 2 })]);
    // Repeats write nothing.
    expect(writes).toBe(2);
  });

  it('falls back to the assistant message when stream events were dropped', () => {
    expect(ledger(assistant('m1', usage(100, 3)), assistant('m1', usage(100, 7)), assistant('m2', usage(5, 1))).rows).toEqual([tokens(100, 7), tokens(5, 1)]);
  });

  it('never puts a message_delta on another message after a gap', () => {
    const late = delta(usage(9, 999));
    expect(ledger(late).rows).toEqual([]);
    expect(ledger(start('m1', usage(100, 1)), 'gap', late).rows).toEqual([tokens(100, 1)]);
    expect(ledger(start('m1', usage(100, 1)), STOP, late).rows).toEqual([tokens(100, 1)]);
    // The end of m1 and the start of m2 are missing.
    expect(ledger(start('m1', usage(100, 1)), assistant('m2', usage(5, 1)), late).rows).toEqual([tokens(100, 1), tokens(5, 1)]);
  });

  it('still knows a message after a gap', () => {
    expect(ledger(start('m1', usage(100, 1)), 'gap', assistant('m1', usage(100, 4))).rows).toEqual([tokens(100, 4)]);
  });

  it('does not count a cache write twice when only one message splits it by TTL', () => {
    const total = usage(1, 1, { cache_creation_input_tokens: 500 });
    const split = { ...total, cache_creation: { ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 0 } };
    const expected = [tokens(1, 1, { cacheWrite1h: 500 })];
    expect(ledger(assistant('m1', total), assistant('m1', split)).rows).toEqual(expected);
    expect(ledger(start('m1', split), assistant('m1', split), delta(total)).rows).toEqual(expected);
  });

  it('ignores messages Claude Code wrote itself, and messages it cannot read', () => {
    expect(ledger(assistant('e1', usage(0, 0), '<synthetic>'), { type: 'assistant' }, { type: 'stream_event' }, { type: 'user' }).rows).toEqual([]);
  });

  it('starts again after a result', () => {
    expect(ledger(start('m1', usage(1, 1)), { type: 'result' }, delta(usage(1, 50))).rows).toEqual([tokens(1, 1)]);
  });

  it('asks for the row again when it could not be written', () => {
    const tracker = new UsageTracker();
    expect(tracker.read(assistant('m1', usage(1, 1)))).not.toBeNull();
    expect(tracker.read(assistant('m1', usage(1, 1)))).toMatchObject({ rowId: null });
  });
});
