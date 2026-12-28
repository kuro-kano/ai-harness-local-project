import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeState, SessionNode, TaskDetail } from '@harness/shared';
import { nodeText } from '@/components/session-line.tsx';
import { formatReset } from '@/lib/format.ts';
import { useUi } from '@/stores/ui.ts';
import { session, taskDetail } from './events.ts';
import { renderApp, signedInApi } from './utils.tsx';

/** What each node of the session line says, from the states that app sends (DESIGN.md "Session line"). */

beforeEach(() => {
  useUi.setState({ liveConnected: null, selectedSession: {} });
});

describe('the words of a node', () => {
  it.each<[NodeState, string | null]>([
    [{ kind: 'approval', card: 'tool' }, 'รอคุณอนุมัติ'],
    [{ kind: 'approval', card: 'question' }, 'รอคุณตอบ'],
    [{ kind: 'approval', card: 'budget' }, 'หยุดที่ budget รอคุณ'],
    [{ kind: 'cards', cards: [{ key: 'r1', planned: false }] }, 'รอคุณอนุมัติ r1'],
    [{ kind: 'cards', cards: [{ key: 'w2', planned: true }] }, 'รอคุณกดเริ่ม w2'],
    [{ kind: 'cards', cards: [{ key: 'r1', planned: false }, { key: 'w2', planned: true }, { key: 'r2', planned: false }] }, 'รอคุณอนุมัติ r1, r2 และกดเริ่ม w2'],
    [{ kind: 'card', planned: false }, 'รอคุณอนุมัติ'],
    [{ kind: 'card', planned: true }, 'รอคุณกดเริ่ม'],
    [{ kind: 'refused', planned: false }, 'คุณไม่อนุมัติ'],
    [{ kind: 'refused', planned: true }, 'คุณไม่ให้เริ่ม'],
    [{ kind: 'held', blocked: ['w1'], refused: [] }, 'พักไว้ เพราะ w1 ติดปัญหา'],
    [{ kind: 'held', blocked: [], refused: ['w3'] }, 'พักไว้ เพราะ w3 ยังไม่เริ่ม'],
    [{ kind: 'held', blocked: ['w1', 'w2'], refused: ['w3'] }, 'พักไว้ เพราะ w1, w2 ติดปัญหา และ w3 ยังไม่เริ่ม'],
    [{ kind: 'depends_on', keys: ['w1', 'w2'] }, 'รอ report จาก w1, w2'],
    [{ kind: 'lock', key: 'main' }, 'รอ main เขียนไฟล์เสร็จ'],
    [{ kind: 'lock', key: 'w1' }, 'รอ w1 เขียนไฟล์เสร็จ'],
    [{ kind: 'lock', key: null }, 'รองานอื่นใน workspace เขียนไฟล์เสร็จ'],
    [{ kind: 'queued', hold: 'slot' }, 'รอคิว'],
    [{ kind: 'queued', hold: 'runner' }, 'รอ runner เชื่อมต่อ'],
    [{ kind: 'queued', hold: 'own_turn' }, 'รอ turn เดิมจบ'],
    [{ kind: 'queued', hold: 'ollama' }, 'รอ Ollama ว่าง'],
    [{ kind: 'limit', resetsAt: null }, 'รอ limit รีเซ็ต'],
    [{ kind: 'not_started' }, 'ยังไม่เริ่ม'],
    [{ kind: 'asked' }, 'รอคำตอบจาก main'],
    [{ kind: 'reported', status: 'done' }, 'เสร็จแล้ว'],
    [{ kind: 'reported', status: 'partial' }, 'เสร็จบางส่วน'],
    [{ kind: 'reported', status: 'blocked' }, 'ติดปัญหา'],
    [{ kind: 'waits_for', keys: ['w1', 'w2'] }, 'รอ report จาก w1, w2'],
    // The session's own line: what it does, or its status.
    [{ kind: 'working' }, null],
    [{ kind: 'status' }, null],
  ])('%o', (state, text) => {
    expect(nodeText(state)).toBe(text);
  });

  it('writes the reset time of a limit as the rail meters do: the time today, the day too on another day', () => {
    const now = new Date(2026, 11, 29, 9, 0).getTime();
    const today = new Date(2026, 11, 29, 14, 30).getTime();
    const tomorrow = new Date(2026, 11, 30, 9, 15).getTime();
    expect(nodeText({ kind: 'limit', resetsAt: today }, now)).toBe('รอ limit รีเซ็ต 14:30');
    expect(nodeText({ kind: 'limit', resetsAt: tomorrow }, now)).toBe(`รอ limit รีเซ็ต ${formatReset(tomorrow, now)}`);
    expect(formatReset(tomorrow, now)).not.toBe('09:15');
  });
});

/** Main waits for two cards, and seven workers are each at another point. */
function busyTask(): TaskDetail {
  const worker = (key: string, overrides: Parameters<typeof session>[0] = {}) =>
    session({ id: `s-${key}`, role: 'worker', key, agent: 'reader', parentId: 's1', effort: 'low', ...overrides });
  const sessions = [
    session({ status: 'idle' }),
    worker('w1', { status: 'done' }),
    worker('w2', { status: 'done' }),
    worker('w3', { status: 'queued' }),
    worker('w6', { status: 'running', agent: 'coder' }),
    worker('w7', { status: 'queued', agent: 'coder' }),
  ];
  const node = (key: string, state: NodeState, agent = 'reader'): SessionNode => ({ key, sessionId: sessions.find((s) => s.key === key)?.id ?? null, agent, state });
  return taskDetail(
    {},
    {
      sessions,
      nodes: [
        node('main', { kind: 'cards', cards: [{ key: 'x1', planned: false }, { key: 'w4', planned: true }] }, 'coder'),
        node('w1', { kind: 'reported', status: 'partial' }),
        node('w2', { kind: 'reported', status: 'blocked' }),
        node('w3', { kind: 'held', blocked: ['w2'], refused: [] }),
        node('w4', { kind: 'card', planned: true }),
        node('w5', { kind: 'not_started' }),
        node('w6', { kind: 'working' }, 'coder'),
        node('w7', { kind: 'lock', key: 'w6' }, 'coder'),
        node('x1', { kind: 'card', planned: false }),
        node('x2', { kind: 'refused', planned: false }),
      ],
    },
  );
}

function openBusyTask() {
  const calls = signedInApi({
    'GET /tasks/t1': () => busyTask(),
    'GET /sessions/s1/events': { events: [], hasMore: false },
    'GET /sessions/s-w6/events': { events: [], hasMore: false },
  });
  return { ...renderApp('/tasks/t1'), calls };
}

const LINE = { name: 'Session ของงานนี้' } as const;
/** The big lamps of the line in order: the Planner, main, then the workers. */
const lamps = (line: HTMLElement) => [...line.querySelectorAll('.lamp:not(.lamp-sm)')].map((lamp) => lamp.getAttribute('data-lamp'));
const dots = (line: HTMLElement) => [...line.querySelectorAll('.lamp-sm')].map((lamp) => lamp.getAttribute('data-lamp'));

describe('the session line', () => {
  it('draws every worker of the plan and outside it, each with what app says about it, and blue only where something waits for the user', async () => {
    openBusyTask();
    const line = await screen.findByRole('region', LINE);
    const view = within(line);
    expect(view.getByRole('button', { name: /^main coder/ })).toHaveTextContent(/^main coderรอคุณอนุมัติ x1 และกดเริ่ม w4$/);
    expect(view.getByRole('button', { name: /^w1 reader/ })).toHaveTextContent(/^w1 readerเสร็จบางส่วน$/);
    expect(view.getByRole('button', { name: /^w2 reader/ })).toHaveTextContent(/^w2 readerติดปัญหา$/);
    expect(view.getByRole('button', { name: /^w3 reader/ })).toHaveTextContent(/^w3 readerพักไว้ เพราะ w2 ติดปัญหา$/);
    // Before the first call of its turn a session that works shows its model.
    expect(view.getByRole('button', { name: /^w6 coder/ })).toHaveTextContent(/^w6 coderSonnet 5\.5, effort low$/);
    expect(view.getByRole('button', { name: /^w7 coder/ })).toHaveTextContent(/^w7 coderรอ w6 เขียนไฟล์เสร็จ$/);
    for (const [key, text] of [['w4', 'รอคุณกดเริ่ม'], ['w5', 'ยังไม่เริ่ม'], ['x1', 'รอคุณอนุมัติ'], ['x2', 'คุณไม่อนุมัติ']]) {
      expect(view.getByText(text!, { selector: 'span' }).closest('div')).toHaveTextContent(`${key} reader${text}`);
    }
    // Planner (skipped), main, w1 to w7, x1, x2.
    expect(lamps(line)).toEqual(['done', 'need', 'done', 'done', 'queue', 'need', 'queue', 'run', 'queue', 'need', 'queue']);
    // The dots of the report rows; no status colour on the words.
    expect(dots(line)).toEqual(['hold', 'err']);
    expect(line.querySelector('[class*="text-err"], [class*="text-ok"], [class*="text-hold"], [class*="text-accent"]')).toBeNull();
  });

  it('cannot select a worker that has no session: there is no transcript to open', async () => {
    const { user } = openBusyTask();
    const line = await screen.findByRole('region', LINE);
    const view = within(line);
    expect(view.getAllByRole('button').map((button) => /^(Planner|main|[wx]\d)/.exec(button.textContent ?? '')?.[1])).toEqual(['Planner', 'main', 'w1', 'w2', 'w3', 'w6', 'w7']);
    await user.click(view.getByText('w5'));
    await user.click(view.getByText('x1'));
    expect(view.getByRole('button', { name: /^main coder/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('textbox')).toHaveAccessibleName(/ส่งถึง main/);
  });

  it('says the same after a reload and in a second tab', async () => {
    const first = openBusyTask();
    const line = await screen.findByRole('region', LINE);
    await waitFor(() => expect(line).toHaveTextContent('รอ w6 เขียนไฟล์เสร็จ'));
    const before = { text: line.textContent, lamps: lamps(line), dots: dots(line) };
    first.unmount();

    // A reload.
    openBusyTask();
    const again = await screen.findByRole('region', LINE);
    await waitFor(() => expect(again).toHaveTextContent('รอ w6 เขียนไฟล์เสร็จ'));
    expect({ text: again.textContent, lamps: lamps(again), dots: dots(again) }).toEqual(before);

    // A second tab beside it.
    renderApp('/tasks/t1');
    await waitFor(() => expect(screen.getAllByRole('region', LINE)).toHaveLength(2));
    const [, second] = screen.getAllByRole('region', LINE);
    await waitFor(() => expect(second).toHaveTextContent('รอ w6 เขียนไฟล์เสร็จ'));
    expect({ text: second!.textContent, lamps: lamps(second!), dots: dots(second!) }).toEqual(before);
  });
});
