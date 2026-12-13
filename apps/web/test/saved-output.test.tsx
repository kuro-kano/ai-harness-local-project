import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEventDto } from '@harness/shared';
import { savedOutputOf, savedPaths, savedUrl, splitSaved, withSavedLabels } from '@/lib/saved-output.ts';
import { assistant, event, taskDetail, textBlock, thinkingBlock, toolBlock, toolResult } from './events.ts';
import { renderApp, signedInApi } from './utils.tsx';

/** Long tool output that Claude Code saved to a file: a chip that opens it, and no path. */

const SDK = '60697a40-cff7-42b6-b0e5-2862ac9995c8';
const file = (name: string, sessionId = 's1') => `/sessions/${sessionId}/projects/-workspaces-demo/${SDK}/tool-results/${name}`;
const PATH = file('by5yirje9.txt');
/** Claude Code's words for a long output. The contract test has the real ones. */
const saved = (path: string, size = '574.6KB') => `<persisted-output>\nOutput too large (${size}). Full output saved to: ${path}\n\nPreview (first 2KB):\n1\n2\n...\n</persisted-output>`;

describe('paths of saved outputs in a text', () => {
  const split = (text: string) => splitSaved(text, 's1');

  it('are found where they start and end', () => {
    expect(split(`Saved to ${PATH}. Next`)).toEqual(['Saved to ', { path: PATH }, '. Next']);
    expect(split(`(${PATH})`)).toEqual(['(', { path: PATH }, ')']);
    expect(split(`ไฟล์${PATH}ครับ`)).toEqual(['ไฟล์', { path: PATH }, 'ครับ']);
    expect(split(`${PATH}\n${PATH}`)).toEqual([{ path: PATH }, '\n', { path: PATH }]);
    expect(split(`"${file('toolu_01A-b.json')}", x`)).toEqual(['"', { path: file('toolu_01A-b.json') }, '", x']);
    // Outside Docker the folder is deeper, and what stands in front of a full path is not part of it.
    expect(split(`a=/home/me/harness${PATH}`)).toEqual(['a=', { path: `/home/me/harness${PATH}` }]);
    expect(split(`x${PATH}`)).toEqual(['x', { path: PATH }]);
  });

  it('are not found in another session, and no other file is one', () => {
    for (const text of [
      file('a.txt', 's2'),
      file('a.txt', 's11'),
      `/sessions/s1/projects/-workspaces-demo/${SDK}.jsonl`,
      file('a.html'),
      file('a.txt.bak'),
      file('.a.txt'),
      file('../a.txt'),
      '/workspaces/demo/tool-results/a.txt',
      'nothing here',
    ]) {
      expect(split(text), text).toEqual([text]);
      expect(withSavedLabels(text, 's1')).toBe(text);
      expect(savedPaths(text, 's1')).toEqual([]);
    }
  });

  it('do not slow a long text of path characters down', () => {
    const long = `${'/a.b-c'.repeat(50_000)}/tool-results/`;
    const start = performance.now();
    expect(split(long)).toEqual([long]);
    expect(split(`${long}${PATH}`).at(-1)).toEqual({ path: `${long}${PATH}` });
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('of the output of a call come with the size that Claude Code names', () => {
    const of = (text: string) => savedOutputOf(text, 's1');
    expect(of(saved(PATH))).toEqual({ path: PATH, size: '575 KB' });
    expect(of(saved(PATH, '1.2MB'))).toEqual({ path: PATH, size: '1.2 MB' });
    expect(of(saved(PATH, '980 bytes'))).toEqual({ path: PATH, size: '980 bytes' });
    expect(of(`Output exceeded the 64MB persist limit; only the first 64MB were saved to: ${PATH}`)).toEqual({ path: PATH, size: '64 MB' });
    expect(of(`Error: result (70,000 characters) exceeds maximum allowed tokens. Output has been saved to ${PATH}.\nFormat: JSON`)).toEqual({ path: PATH, size: null });
    // At the end of a long result, not only at its start.
    expect(of(`${'x\n'.repeat(5000)}${saved(PATH)}`)).toMatchObject({ path: PATH });
    // A file that the output only talks about, or of another session.
    expect(of(`cat ${PATH}`)).toBeNull();
    expect(of(saved(file('a.txt', 's2')))).toBeNull();
  });
});

beforeEach(() => {
  vi.stubGlobal('WebSocket', class {
    close(): void {}
  });
});

async function open(...events: SessionEventDto[]) {
  signedInApi({ 'GET /tasks/t1': () => taskDetail(), 'GET /sessions/s1/events': { events, hasMore: false } });
  const { user, container } = renderApp('/tasks/t1');
  const transcript = within(await screen.findByRole('region', { name: 'Transcript' }));
  return { user, container, transcript };
}
const seq = (path = PATH, size?: string) => [
  event(1, 'system', { type: 'system', subtype: 'init', cwd: '/workspaces/demo', permissionMode: 'default', tools: [] }),
  event(2, 'assistant', assistant('m1', toolBlock('a', 'Bash', { command: 'seq 1 99999', description: 'Count' }))),
  event(3, 'user', toolResult('a', saved(path, size))),
];
const CHIP = 'ผลลัพธ์เต็ม · 575 KB';

describe('the chip in the transcript', () => {
  it('stands next to the row of the call, and opens the file as a tab of its own', async () => {
    const { user, transcript, container } = await open(...seq());
    const chip = await transcript.findByRole('link', { name: CHIP });
    expect(chip).toHaveAttribute('href', savedUrl(PATH, 's1'));
    expect(chip.getAttribute('href')).toBe(`/api/sessions/s1/tool-result?path=${encodeURIComponent(PATH)}`);
    expect(chip).toHaveAttribute('target', '_blank');
    expect(chip.getAttribute('rel')).toContain('noopener');
    // Not inside the button, and a press on the row still opens it.
    expect(chip.closest('button')).toBeNull();
    await user.click(transcript.getByRole('button', { name: /Count/ }));
    // The opened result has the same chip in the place of the path.
    expect(transcript.getAllByRole('link', { name: CHIP })).toHaveLength(2);
    expect(transcript.getByText(/Full output saved to:/)).toHaveTextContent(`Full output saved to: ${CHIP}`);
    expect(container.innerHTML).not.toContain('>/sessions/');
    expect(container).not.toHaveTextContent('/tool-results/');
  });

  it('is there for a call that works with a saved file; the opened row keeps the real command', async () => {
    const command = `grep 42 ${PATH} | head`;
    const { user, transcript } = await open(...seq(), event(4, 'assistant', assistant('m2', toolBlock('b', 'Bash', { command }))), event(5, 'user', toolResult('b', '42')));
    const row = await transcript.findByRole('button', { name: /grep 42/ });
    expect(row).toHaveTextContent('grep 42 ผลลัพธ์เต็ม | head');
    expect(within(row.closest('li')!).getByRole('link', { name: CHIP })).toHaveAttribute('href', savedUrl(PATH, 's1'));
    await user.click(row);
    expect(transcript.getByText(command)).toBeInTheDocument();
  });

  it("takes the place of the path in the agent's text: prose, code, code blocks and links", async () => {
    const text = [
      `The output is in ${PATH}.`,
      '',
      `Or \`${PATH}\`, or \`cat ${PATH}\`.`,
      '',
      '```bash',
      `head ${PATH}`,
      '```',
      '',
      `And [here](${PATH}), not [there](https://example.com/).`,
      '',
      `- in **${PATH}** too`,
    ].join('\n');
    const { transcript, container } = await open(...seq(), event(4, 'assistant', assistant('m2', textBlock(text))));
    const prose = await transcript.findByText(/The output is in/);
    expect(prose).toHaveTextContent(`The output is in ${CHIP}.`);
    const said = within(prose.closest<HTMLElement>('.markdown')!);
    const chips = said.getAllByRole('link', { name: CHIP });
    expect(chips).toHaveLength(6);
    for (const chip of chips) expect(chip).toHaveAttribute('href', savedUrl(PATH, 's1'));
    // Alone in its code, the chip takes its place; in a command it stays inside.
    expect(chips[1]!.closest('code')).toBeNull();
    expect(chips[2]!.closest('code')).toHaveTextContent(`cat ${CHIP}`);
    expect(chips[3]!.closest('pre')).toHaveTextContent(`head ${CHIP}`);
    // Never coloured, also not once the language has loaded: that would cut the path into pieces.
    expect(chips[3]!.closest('code')).not.toHaveAttribute('data-language');
    expect(said.getByRole('link', { name: 'there' })).toHaveAttribute('href', 'https://example.com/');
    expect(container).not.toHaveTextContent('/tool-results/');
  });

  it('a code block without such a path keeps its colours, and other text its form', async () => {
    const { transcript } = await open(...seq(), event(4, 'assistant', assistant('m2', textBlock('See `a.txt`:\n\n```bash\necho hi\n```'))));
    const code = await transcript.findByText('a.txt');
    expect(code.tagName).toBe('CODE');
    await waitFor(() => expect(code.closest('.markdown')!.querySelector('pre code')).toHaveAttribute('data-highlighted'));
  });

  it('a label takes its place where a link cannot be: the lines that say what the session does, and a folded thought', async () => {
    const { user, transcript, container } = await open(
      ...seq(),
      event(4, 'assistant', assistant('m2', thinkingBlock(`I look at ${PATH} next\n\nmore`))),
      event(5, 'assistant', assistant('m3', toolBlock('b', 'Read', { file_path: PATH }))),
    );
    const activity = await transcript.findByRole('status');
    expect(activity).toHaveTextContent('Read ผลลัพธ์เต็ม');
    expect(screen.getByRole('button', { name: /main coder/ })).toHaveTextContent('Read ผลลัพธ์เต็ม');
    const thought = transcript.getByRole('button', { name: /I look at/ });
    expect(thought).toHaveTextContent('I look at ผลลัพธ์เต็ม next');
    await user.click(thought);
    expect(within(thought.closest('li')!).getByRole('link', { name: CHIP })).toBeInTheDocument();
    expect(container).not.toHaveTextContent('/tool-results/');
  });

  it('a path into another session stays text, because app would not open it', async () => {
    const other = file('a.txt', 's2');
    const { transcript } = await open(...seq(other), event(4, 'assistant', assistant('m2', textBlock(`See ${other}`))));
    expect(await transcript.findByText(`See ${other}`)).toBeInTheDocument();
    expect(transcript.queryByRole('link')).not.toBeInTheDocument();
  });

  it('has no size when no result names one', async () => {
    const { transcript } = await open(event(1, 'assistant', assistant('m1', textBlock(`See ${PATH}`))));
    expect(await transcript.findByRole('link', { name: 'ผลลัพธ์เต็ม' })).toBeInTheDocument();
  });
});
