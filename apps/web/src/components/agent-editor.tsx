import * as monaco from 'monaco-editor/editor';
import 'monaco-editor/features/register.all';
import 'monaco-editor/languages/definitions/markdown/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import { useEffect, useRef } from 'react';
import type { AgentIssue } from '@harness/shared';
import { changedSpan, editorText } from '@/lib/agent-text.ts';

/**
 * Monaco for AGENT.md. Bundled with its worker, nothing comes from a CDN, and only the Markdown
 * language is included. Loaded with React.lazy, because it is larger than the rest of the UI.
 */
self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

const MARKER_OWNER = 'agent';

/** Monaco takes plain colours, so the tokens are read from the page. */
function applyTheme(): void {
  const root = document.documentElement;
  const token = (name: string) => getComputedStyle(root).getPropertyValue(name).trim();
  monaco.editor.defineTheme('harness', {
    base: root.dataset.theme === 'light' ? 'vs' : 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': token('--sunken'),
      'editor.foreground': token('--ink'),
      'editorLineNumber.foreground': token('--muted'),
      'editorLineNumber.activeForeground': token('--ink'),
      'editorCursor.foreground': token('--ink'),
      'editorWidget.background': token('--surface'),
      'editorWidget.border': token('--line'),
    },
  });
  monaco.editor.setTheme('harness');
}

export type AgentEditorProps = {
  value: string;
  label: string;
  issues: readonly AgentIssue[];
  onChange: (value: string) => void;
  /** Ctrl+Enter or Ctrl+S. */
  onSave: () => void;
};

export default function AgentEditor({ value, label, issues, onChange, onSave }: AgentEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor>(null);
  /** While the page's own text goes in. */
  const fromPage = useRef(false);
  const latest = useRef({ value, label, onChange, onSave });
  useEffect(() => {
    latest.current = { value, label, onChange, onSave };
  });

  useEffect(() => {
    applyTheme();
    const created = monaco.editor.create(host.current!, {
      value: latest.current.value,
      language: 'markdown',
      ariaLabel: latest.current.label,
      automaticLayout: true,
      fontFamily: "'IBM Plex Mono', 'IBM Plex Sans Thai', monospace",
      fontSize: 13,
      lineHeight: 22,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      tabSize: 2,
      padding: { top: 12, bottom: 12 },
      // Tab leaves the editor, so the keyboard never gets stuck in it.
      tabFocusMode: true,
      unicodeHighlight: { ambiguousCharacters: false },
    });
    editor.current = created;
    // With the BOM of the file, if it has one.
    created.onDidChangeModelContent(() => {
      if (!fromPage.current) latest.current.onChange(created.getModel()!.getValue(undefined, true));
    });
    for (const key of [monaco.KeyCode.KeyS, monaco.KeyCode.Enter]) created.addCommand(monaco.KeyMod.CtrlCmd | key, () => latest.current.onSave());
    // Monaco measures letters once. The web font may arrive later.
    void document.fonts.ready.then(() => monaco.editor.remeasureFonts());
    const theme = new MutationObserver(applyTheme);
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    return () => {
      theme.disconnect();
      created.getModel()?.dispose();
      created.dispose();
      editor.current = null;
    };
  }, []);

  // Text from outside: the picker wrote a line, another version was loaded, or the draft was thrown away. As one
  // edit of what differs, so that the cursor and the undo steps stay. The page does not hear of it: it has this text
  // with the line ends of the file, which can differ from the editor's.
  useEffect(() => {
    const model = editor.current?.getModel();
    const wanted = editorText(value, model?.getEOL());
    if (!model || model.getValue() === wanted) return;
    const { from, to, text } = changedSpan(model.getValue(), wanted);
    fromPage.current = true;
    editor.current!.pushUndoStop();
    editor.current!.executeEdits('page', [{ range: monaco.Range.fromPositions(model.getPositionAt(from), model.getPositionAt(to)), text }]);
    editor.current!.pushUndoStop();
    fromPage.current = false;
  }, [value]);

  useEffect(() => {
    const model = editor.current?.getModel();
    if (!model) return;
    const markers = issues.map(({ severity, message, line }) => {
      const at = Math.min(line ?? 1, model.getLineCount());
      return {
        severity: severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
        message,
        startLineNumber: at,
        startColumn: model.getLineFirstNonWhitespaceColumn(at) || 1,
        endLineNumber: at,
        endColumn: model.getLineMaxColumn(at),
      };
    });
    monaco.editor.setModelMarkers(model, MARKER_OWNER, markers);
  }, [issues]);

  return <div ref={host} className="h-[60vh] min-h-80 overflow-hidden rounded-[8px] border border-line" />;
}
