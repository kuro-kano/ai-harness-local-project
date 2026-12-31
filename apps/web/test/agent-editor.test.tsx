import { act, render } from '@testing-library/react';
import * as monaco from 'monaco-editor/editor';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import AgentEditor from '@/components/agent-editor.tsx';
import { sameText, writeAgentModel } from '@/lib/agent-text.ts';

/** The real Monaco, which the other tests replace with a text field: showing a file is no edit, and a pick is one. */

vi.mock('monaco-editor/editor/editor.worker?worker', () => ({
  default: class {
    postMessage() {}
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  },
}));
// jsdom has neither fonts nor a canvas to measure letters with.
beforeAll(() => {
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const FILE = '---\nname: a\nmodel: sonnet\neffort: low\n---\nHelp.\n';
/** Files that another editor wrote. Monaco has one kind of line end for a whole text, and keeps a BOM aside. */
const FILES = [
  ['LF', FILE],
  ['CRLF', FILE.replaceAll('\n', '\r\n')],
  ['mixed line ends, more LF', FILE.replace('name: a\n', 'name: a\r\n')],
  ['mixed line ends, more CRLF', FILE.replaceAll('\n', '\r\n').replace('name: a\r\n', 'name: a\n')],
  ['a BOM', `\uFEFF${FILE}`],
] as const;

function open(value: string) {
  const onChange = vi.fn<(text: string) => void>();
  const at = (text: string) => <AgentEditor value={text} label="AGENT.md" issues={[]} onChange={onChange} onSave={() => {}} />;
  const view = render(at(value));
  const editor = monaco.editor.getEditors().at(-1)!;
  return {
    editor,
    onChange,
    /** The page has another text, as after a pick. */
    set: (text: string) => view.rerender(at(text)),
    press: (id: 'undo' | 'redo') => act(() => editor.trigger('test', id, null)),
    type: (text: string) => act(() => editor.trigger('keyboard', 'type', { text })),
  };
}

describe.each(FILES)('a file with %s', (_, file) => {
  it('is shown without a change, and there is nothing to undo', () => {
    const { editor, onChange, press } = open(file);
    expect(sameText(editor.getValue(), file)).toBe(true);
    press('undo');
    expect(sameText(editor.getValue(), file)).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a pick is one undo step, the cursor stays, and the page keeps the text that it wrote', () => {
    const { editor, onChange, set, press } = open(file);
    const cursor = { lineNumber: 6, column: 4 };
    editor.setPosition(cursor);
    const picked = writeAgentModel(file, { model: 'ollama:qwen3:8b' });
    set(picked);
    expect(sameText(editor.getValue(), picked)).toBe(true);
    expect(editor.getPosition()).toMatchObject({ lineNumber: 5, column: 4 });
    // It would come back with other line ends.
    expect(onChange).not.toHaveBeenCalled();
    press('undo');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(sameText(onChange.mock.lastCall![0], file)).toBe(true);
    expect(editor.getPosition()).toMatchObject(cursor);
    press('redo');
    expect(sameText(onChange.mock.lastCall![0], picked)).toBe(true);
  });

  it('what is typed reaches the page, and a BOM stays', () => {
    const { editor, onChange, type } = open(file);
    editor.setPosition({ lineNumber: 6, column: 6 });
    type('!');
    const text = onChange.mock.lastCall![0];
    expect(sameText(text, file.replace('Help.', 'Help.!'))).toBe(true);
    expect(text.startsWith('\uFEFF')).toBe(file.startsWith('\uFEFF'));
  });
});
