import { describe, expect, it } from 'vitest';
import type { SessionEventDto } from '@harness/shared';
import { foldRound, roundsOf, splitResult } from '@/lib/rounds.ts';
import { EMPTY_TRANSCRIPT, applyEvents } from '@/lib/transcript.ts';
import { assistant, calls, created, event, textBlock, toolBlock } from './events.ts';

const user = (seq: number, text: string, beginsRound?: boolean) => event(seq, 'harness.message', { text, origin: 'user', ...(beginsRound === undefined ? {} : { beginsRound }) });
const said = (seq: number, text: string) => event(seq, 'assistant', assistant(`m${seq}`, textBlock(text)));
const tool = (seq: number) => event(seq, 'assistant', assistant(`m${seq}`, toolBlock(`c${seq}`, 'Bash', { command: 'ls' })));
const report = (seq: number, key: string, status = 'done', summary = `${key} did it.`) =>
  event(seq, 'harness.message', { text: `<worker_report key="${key}" status="${status}">\n${summary}\n</worker_report>`, origin: 'worker', from: [{ type: 'report', key, status }] });
const result = (seq: number, of: number) => event(seq, 'harness.result', { seq: of });

const build = (...events: SessionEventDto[]) => applyEvents(EMPTY_TRANSCRIPT, events);
/** Each round as the text of its first message and of its result. */
function rounds(...events: SessionEventDto[]) {
  const { items, results } = build(...events);
  return roundsOf(items, results).rounds.map((r) => [(items[r.from] as { text: string }).text, r.result === null ? null : (items[r.result] as { text: string }).text]);
}

describe('rounds of main', () => {
  it('begin with a message that says so, and the result is the text that app recorded', () => {
    expect(rounds(user(1, 'Fix it', true), said(2, 'On it'), report(3, 'w1'), said(4, 'Done'), result(5, 4), user(6, 'Thanks', true), said(7, 'You are welcome'))).toEqual([
      ['Fix it', 'Done'],
      ['Thanks', null],
    ]);
  });

  it('take in a message sent during the work, and the approved plan begins one', () => {
    const plan = event(1, 'harness.message', { text: 'The plan', origin: 'plan', planVersion: 1, beginsRound: true });
    expect(rounds(plan, said(2, 'On it'), user(3, 'And the docs', false), said(4, 'Done'), result(5, 4))).toEqual([['The plan', 'Done']]);
  });

  it('lose the result when something reaches main after it, and get the next one', () => {
    const events = [user(1, 'Fix it', true), said(2, 'Done'), result(3, 2), report(4, 'w2', 'done', 'late')];
    expect(rounds(...events)).toEqual([['Fix it', null]]);
    expect(rounds(...events, said(5, 'w2 too'), result(6, 5))).toEqual([['Fix it', 'w2 too']]);
  });

  it('from before rounds: each message began one, and one that another follows has its last text', () => {
    expect(rounds(user(1, 'Fix it'), said(2, 'On it'), said(3, 'Done'), user(4, 'Thanks'), said(5, 'Bye'))).toEqual([
      ['Fix it', 'Done'],
      ['Thanks', null],
    ]);
    // Main wrote nothing after the last report.
    expect(rounds(user(1, 'Fix it'), said(2, 'Waiting for w1'), report(3, 'w1'), user(4, 'Hello?'))).toEqual([
      ['Fix it', null],
      ['Hello?', null],
    ]);
  });

  it('never give a result by the old rule to a round of today that was stopped', () => {
    expect(rounds(user(1, 'Old'), said(2, 'Done'), user(3, 'New', true), said(4, 'Waiting for w1'), user(5, 'Next', true))).toEqual([
      ['Old', 'Done'],
      ['New', null],
      ['Next', null],
    ]);
  });

  it('start after what came before the first message', () => {
    const { items, results } = build(event(1, 'system', { type: 'system', subtype: 'compact_boundary' }), user(2, 'Fix it', true));
    expect(roundsOf(items, results).before).toBe(1);
  });
});

describe('a folded round', () => {
  it('keeps the messages of the user, cuts the rest into stretches and moves what came after the result into the last one', () => {
    const { items, results } = build(
      user(1, 'Fix it', true),
      said(2, 'Asking w1'),
      report(3, 'w1', 'partial'),
      user(4, 'And the docs', false),
      user(5, 'Also the tests', false),
      tool(6),
      report(7, 'w2'),
      report(8, 'w1', 'done', 'w1 again.'),
      said(9, 'Done'),
      ...calls(10, created('1', 'Ship')),
      tool(12),
      result(13, 9),
    );
    const [round] = roundsOf(items, results).rounds;
    const fold = foldRound(items, round!);
    expect(fold.start.text).toBe('Fix it');
    expect(fold.result.text).toBe('Done');
    // No stretch between two messages, and the change of the to-do list is not a row.
    expect(fold.parts.map((p) => (p.kind === 'message' ? p.item.text : [p.workers, p.steps]))).toEqual([[['w1'], 2], 'And the docs', 'Also the tests', [['w2', 'w1'], 4]]);
    // The newest report of each worker, in the order of the first.
    expect(fold.reports.map((r) => [r.key, r.block.status])).toEqual([
      ['w1', 'done'],
      ['w2', 'done'],
    ]);
  });
});

describe('the text of a result', () => {
  const workers = [
    { key: 'w1', agent: 'coder' },
    { key: 'w2', agent: 'reviewer' },
  ];

  it('gives the headline, the line about each worker, and the rest', () => {
    const text = '# แก้ login แล้ว\n\n- **w1 coder**: แก้ `auth.ts` แล้ว\n- w2: **ตรวจแล้ว** ไม่มีปัญหา\n\nเหลือ deploy';
    const parts = splitResult(text, workers);
    expect(parts.headline).toBe('แก้ login แล้ว');
    expect([...parts.lines]).toEqual([
      ['w1', 'แก้ `auth.ts` แล้ว'],
      ['w2', '**ตรวจแล้ว** ไม่มีปัญหา'],
    ]);
    expect(parts.rest).toBe('เหลือ deploy');
  });

  it.each([
    ['- w1: ok', 'ok'],
    ['* **w1:** ok', 'ok'],
    ['1. **w1**: ok', 'ok'],
    ['- **w1: ok**', '**ok**'],
    ['- `w1`：ok', 'ok'],
    ['- w1 (coder): ok', 'ok'],
    ['+ __w1 coder__: ok', 'ok'],
  ])('reads %j', (line, about) => {
    expect(splitResult(line, workers).lines.get('w1')).toBe(about);
  });

  it.each([
    ['a link', '- w1: see [the PR](https://example.com/1)'],
    ['an address', '- w1: see https://example.com'],
    ['a reference link', '- w1: see [the PR]\n\n[the PR]: https://example.com'],
    ['another worker', '- w3: ok'],
    ['another agent', '- w1 writer: ok'],
    ['no colon', '- w1 ok'],
    ['a second line', '- w1: ok\n  and more'],
    ['a nested list', '- w1: ok\n  - detail'],
    ['a lazy line', '- w1: ok\nmore'],
    ['a code block', '```\n- w1: ok\n```'],
    ['an empty line', '- w1:'],
    ['a quote', '> - w1: ok'],
    ['an indented item', '  - w1: ok'],
  ])('leaves the line in the text when it has %s', (_, text) => {
    const parts = splitResult(text, workers);
    expect(parts.lines.size).toBe(0);
    expect(parts.rest).toBe(text);
  });

  it('takes the first line about a worker; a second stays in the text', () => {
    const parts = splitResult('- w1: first\n- w1: second', workers);
    expect(parts.lines.get('w1')).toBe('first');
    expect(parts.rest).toBe('- w1: second');
  });

  it('keeps every other line as it was, also the empty lines of code', () => {
    const text = '# Done\n\nIntro\n\n- w1: ok\n\n```\na\n\n\nb\n```\n\n- w2: ok\n\n    indented code';
    expect(splitResult(text, workers).rest).toBe('Intro\n\n```\na\n\n\nb\n```\n\n    indented code');
  });

  it('without the form loses nothing', () => {
    const text = 'เสร็จแล้ว ทุกอย่างผ่าน\n\n## รายละเอียด\n\n- แก้ไฟล์ a\n- w1 ทำส่วนแรก';
    expect(splitResult(text, workers)).toEqual({ headline: null, lines: new Map(), rest: text });
  });

  it('takes a heading only at the start', () => {
    expect(splitResult('\n\n## Done ##\nText', []).headline).toBe('Done');
    expect(splitResult('Text\n# Not a headline', []).headline).toBeNull();
    expect(splitResult('#hashtag', []).headline).toBeNull();
  });
});
