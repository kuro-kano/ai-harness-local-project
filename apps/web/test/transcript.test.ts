import { FilePen, Globe, Plug, Search, Terminal, Wrench } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import type { SessionEventDto } from '@harness/shared';
import { changeOf, changedFiles, outcomeText, toolArg, toolIcon } from '@/lib/tools.ts';
import { EMPTY_TRANSCRIPT, applyDelta, applyEvents } from '@/lib/transcript.ts';
import type { ToolItem, Transcript } from '@/lib/transcript.ts';
import { assistant, event, textBlock, toolBlock, toolResult } from './events.ts';

const start = (id: string) => ({ type: 'message_start', message: { id } });
const blockStart = (index: number, content_block: object) => ({ type: 'content_block_start', index, content_block });
const textDelta = (index: number, text: string) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const deltas = (state: Transcript, ...all: unknown[]) => all.reduce<Transcript>(applyDelta, state);
const build = (...events: SessionEventDto[]) => applyEvents(EMPTY_TRANSCRIPT, events);
const writing = (t: Transcript) => t.partial?.blocks.map((b) => b.text);

describe('streaming', () => {
  it('shows text while it is written and then exactly once', () => {
    let t = deltas(EMPTY_TRANSCRIPT, start('m1'), blockStart(0, { type: 'text', text: '' }), textDelta(0, 'Hel'), textDelta(0, 'lo'));
    expect(writing(t)).toEqual(['Hello']);
    t = applyEvents(t, [event(1, 'assistant', assistant('m1', textBlock('Hello')))]);
    expect(writing(t)).toEqual([]);
    expect(t.items).toMatchObject([{ kind: 'text', text: 'Hello' }]);
    // The rest of the stream of that block changes nothing.
    expect(writing(deltas(t, textDelta(0, '!'), { type: 'content_block_stop', index: 0 }))).toEqual([]);
  });

  it('ends only the block that is complete', () => {
    const t = deltas(EMPTY_TRANSCRIPT, start('m1'), blockStart(0, { type: 'text' }), textDelta(0, 'one'), blockStart(1, { type: 'tool_use', name: 'Bash' }));
    const next = applyEvents(t, [event(1, 'assistant', assistant('m1', textBlock('one')))]);
    expect(next.partial?.blocks).toMatchObject([{ index: 1, type: 'tool_use', toolName: 'Bash' }]);
  });

  it('ends a block whose final text came with the history before its last deltas', () => {
    const final = event(1, 'assistant', assistant('m1', textBlock('Hello')));
    const t = deltas(build(final), start('m1'), blockStart(0, { type: 'text' }), textDelta(0, 'Hello'));
    const next = applyEvents(t, [final]);
    expect(writing(next)).toEqual([]);
    expect(next.items).toHaveLength(1);
  });

  it('ignores a block whose start was missed', () => {
    expect(deltas(EMPTY_TRANSCRIPT, textDelta(0, 'lf a sentence'))).toEqual(EMPTY_TRANSCRIPT);
    expect(writing(deltas(EMPTY_TRANSCRIPT, start('m1'), textDelta(3, 'lf a sentence')))).toEqual([]);
  });

  it('a result ends whatever was being written', () => {
    const t = deltas(EMPTY_TRANSCRIPT, start('m1'), blockStart(0, { type: 'text' }), textDelta(0, 'cut o'));
    expect(applyEvents(t, [event(1, 'result', { type: 'result' })]).partial).toBeNull();
  });
});

describe('stored events', () => {
  it('pairs calls with their results, also when several run at once', () => {
    const t = build(
      event(1, 'assistant', assistant('m1', toolBlock('a', 'Read', { file_path: '/w/a.ts' }))),
      event(2, 'assistant', assistant('m1', toolBlock('b', 'Bash', { command: 'npm test' }))),
      event(3, 'user', toolResult('b', 'boom', true)),
      event(4, 'user', toolResult('a', [{ type: 'text', text: '1\tx\n2\ty' }])),
    );
    expect(t.items).toMatchObject([
      { toolUseId: 'a', result: { text: '1\tx\n2\ty', isError: false } },
      { toolUseId: 'b', result: { text: 'boom', isError: true } },
    ]);
    expect(t.items.map((i) => outcomeText(i as ToolItem))).toEqual(['2 บรรทัด', 'boom']);
  });

  it('marks a call whose card expired, and one the user denied', () => {
    const t = build(
      event(1, 'assistant', assistant('m1', toolBlock('a', 'Bash', { command: 'x' }))),
      event(2, 'harness.not_run', { toolUseId: 'a', toolName: 'Bash' }),
      event(3, 'assistant', assistant('m2', toolBlock('b', 'Bash', { command: 'y' }))),
      event(4, 'user', toolResult('b', 'The user denied this call.', true)),
    );
    expect(t.items.map((i) => outcomeText(i as ToolItem))).toEqual(['ไม่ได้รัน', 'ไม่อนุญาต']);
  });

  it('ignores events it already has and puts a page in order', () => {
    const one = event(1, 'harness.message', { text: 'one', origin: 'user' });
    const two = event(2, 'harness.message', { text: 'two', origin: 'harness' });
    const t = applyEvents(build(two, one), [one, two]);
    expect(t.items).toMatchObject([{ text: 'one', origin: 'user' }, { text: 'two', origin: 'harness' }]);
    expect(t.lastSeq).toBe(2);
  });

  it("keeps app's errors instead of the text Claude Code writes for them", () => {
    const t = build(
      event(1, 'system', { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10 }),
      event(2, 'assistant', { ...assistant('m1', textBlock('API Error: 401'), '<synthetic>'), error: 'authentication_failed' }),
      event(3, 'harness.error', { code: 'auth_failed', message: 'API Error: 401' }),
      event(4, 'harness.limited', { window: 'five_hour', resetsAt: 1, extraUsage: false }),
      event(5, 'user', { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
    );
    expect(t.items.map((i) => i.kind)).toEqual(['error', 'limited', 'note']);
    expect(t.retry).toBeNull();
  });

  it('reads permission mode, tools and folder from init, and survives unknown events', () => {
    const t = build(
      event(1, 'system', { type: 'system', subtype: 'init', cwd: '/w', permissionMode: 'acceptEdits', tools: ['Read', 7] }),
      event(2, 'something_new', null),
      event(3, 'assistant', 'not an object'),
    );
    expect(t.info).toEqual({ cwd: '/w', permissionMode: 'acceptEdits', tools: ['Read'] });
    expect(t).toMatchObject({ items: [], lastSeq: 3 });
  });
});

describe('changes', () => {
  /** "+x", "-x", " x" and "@x". */
  const show = (...args: Parameters<typeof changeOf>) => changeOf(...args)?.lines.map((l) => ({ add: '+', del: '-', context: ' ', hunk: '@' })[l.type] + l.text);
  const hunk = (start: number, lines: string[]) => ({ oldStart: start, oldLines: 2, newStart: start, newLines: 3, lines });
  const edit = { old_string: 'from', new_string: 'the input' };

  it('reads added, removed and context lines from the patch', () => {
    const output = { structuredPatch: [hunk(1, [' a', '-b', '+B', '+', ' +c', '\\ No newline at end of file'])] };
    expect(show('Edit', edit, output)).toEqual([' a', '-b', '+B', '+', ' +c', '@\\ No newline at end of file']);
    expect(show('MultiEdit', {}, output)).toEqual(show('Edit', edit, output));
  });

  it('names the position of a hunk only when there are several', () => {
    const output = { structuredPatch: [hunk(1, ['+a']), hunk(40, ['-b'])] };
    expect(show('Edit', edit, output)).toEqual(['@@@ -1,2 +1,3 @@', '+a', '@@@ -40,2 +40,3 @@', '-b']);
  });

  it('compares the input of an edit that has no patch', () => {
    const input = { old_string: 'a\nb\nc', new_string: 'a\nB\nB2\nc' };
    for (const output of [undefined, 'Error: no match', { structuredPatch: [] }, { structuredPatch: 'x' }]) {
      expect(show('Edit', input, output)).toEqual([' a', '-b', '+B', '+B2', ' c']);
    }
    expect(show('Edit', { old_string: 'a\na', new_string: 'a' })).toEqual([' a', '-a']);
    expect(show('Edit', { old_string: 'a', new_string: '' })).toEqual(['-a']);
    expect(show('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c\nd', new_string: 'c' }] })).toEqual(['-a', '+b', ' c', '-d']);
    expect(changeOf('Read', {})).toBeNull();
  });

  it('tells a new file from an overwritten one', () => {
    const input = { content: 'x\ny\n' };
    const created = { lines: [{ type: 'add', text: 'x' }, { type: 'add', text: 'y' }], isNew: true };
    expect(changeOf('Write', input, { type: 'create', structuredPatch: [], originalFile: null })).toEqual(created);
    expect(changeOf('Write', input, { type: 'update', structuredPatch: [hunk(1, [' x', '-z', '+y'])] })).toMatchObject({ isNew: false, lines: [{ type: 'context' }, { type: 'del' }, { type: 'add' }] });
    expect(show('Write', input, { type: 'update', structuredPatch: [], originalFile: 'x\ny\n' })).toEqual([' x', ' y']);
    // Nothing to compare with: before the call ran, and when the old file was too large.
    expect(changeOf('Write', input)).toEqual(created);
    expect(changeOf('Write', input, { type: 'update', structuredPatch: [], originalFile: null })).toEqual(created);
  });

  it('compares a notebook cell with its old source', () => {
    expect(show('NotebookEdit', { new_source: 'x = 2' }, { old_source: 'x = 1' })).toEqual(['-x = 1', '+x = 2']);
    expect(show('NotebookEdit', { new_source: '', edit_mode: 'delete' }, { old_source: 'x = 1' })).toEqual(['-x = 1']);
    expect(changeOf('NotebookEdit', { new_source: 'x', edit_mode: 'insert' })).toMatchObject({ isNew: false, lines: [{ type: 'add' }] });
    expect(changeOf('NotebookEdit', { new_source: 'x' })).toMatchObject({ isNew: true });
    expect(changeOf('NotebookEdit', { new_source: '', edit_mode: 'delete' })).toBeNull();
  });

  it('takes the patch from the stored result of the call', () => {
    const patch = { structuredPatch: [hunk(1, ['-old', '+new', '+er'])] };
    const t = build(event(1, 'assistant', assistant('m1', toolBlock('a', 'Write', { file_path: '/w/a', content: 'new\ner' }))), event(2, 'user', { ...toolResult('a', 'ok'), tool_use_result: patch }));
    expect(changedFiles(t.items)[0]!.changes).toMatchObject([{ isNew: false, lines: [{ type: 'del' }, { type: 'add' }, { type: 'add' }] }]);
  });
});

describe('tool rows and changed files', () => {
  it('names a call by what it works on', () => {
    expect(toolArg('Read', { file_path: '/w/src/auth.ts' }, '/w')).toBe('src/auth.ts');
    expect(toolArg('Read', { file_path: '/w-other/a.ts' }, '/w')).toBe('/w-other/a.ts');
    expect(toolArg('Bash', { command: 'npm test', description: 'x' })).toBe('npm test');
    expect(toolArg('Grep', { pattern: 'TODO', path: '/w/src' }, '/w')).toBe('TODO ใน src');
    expect(toolArg('mcp__x__y', {})).toBe('');
  });

  it.each([
    [Search, ['Read', 'Glob', 'Grep']],
    [FilePen, ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']],
    [Terminal, ['Bash']],
    [Globe, ['WebSearch', 'WebFetch']],
    [Plug, ['mcp__harness__spawn_worker', 'mcp__files__Read']],
    [Wrench, ['TodoWrite', 'AskUserQuestion', 'SomethingNew', 'constructor', '']],
  ])('gives a tool the icon of its kind (%#)', (icon, names) => {
    for (const name of names) expect(toolIcon(name)).toBe(icon);
  });

  it('lists files whose change succeeded, once each', () => {
    const edit = (id: string, file: string) => toolBlock(id, 'Edit', { file_path: file, old_string: 'a', new_string: 'b' });
    const t = build(
      event(1, 'assistant', assistant('m1', edit('1', '/w/a.ts'))),
      event(2, 'user', toolResult('1', 'ok')),
      event(3, 'assistant', assistant('m2', edit('2', '/w/b.ts'))),
      event(4, 'user', toolResult('2', 'no match', true)),
      event(5, 'assistant', assistant('m3', edit('3', '/w/a.ts'))),
      event(6, 'user', toolResult('3', 'ok')),
    );
    expect(changedFiles(t.items, '/w').map((f) => [f.path, f.changes.length])).toEqual([['a.ts', 2]]);
  });
});
