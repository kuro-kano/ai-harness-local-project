import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEventDto, WsEvent } from '@harness/shared';
import { useUi } from '@/stores/ui.ts';
import { assistant, event, taskDetail, textBlock, toolBlock, toolResult } from './events.ts';
import { errorResponse, renderApp, signedInApi } from './utils.tsx';

/** WS /ws, played by the test. */
class FakeSocket {
  static all: FakeSocket[] = [];
  static get last(): FakeSocket {
    return FakeSocket.all.at(-1)!;
  }
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    FakeSocket.all.push(this);
  }
  close(): void {}
  connect = () => act(() => this.onopen?.());
  drop = () => act(() => this.onclose?.());
  send = (e: WsEvent) => act(() => this.onmessage?.({ data: JSON.stringify(e) }));
  event = ({ seq, type, payload }: SessionEventDto) => this.send({ type: 'session.event', sessionId: 's1', seq, eventType: type, payload });
  delta = (delta: unknown) => this.send({ type: 'session.delta', sessionId: 's1', delta });
}

const said = (seq: number, text: string) => event(seq, 'assistant', assistant(`m${seq}`, textBlock(text)));

/** `stored` is what app has. Tests add to it what the socket did not bring. */
async function openTask(stored: SessionEventDto[], extra: Parameters<typeof signedInApi>[0] = {}) {
  const calls = signedInApi({
    'GET /tasks/t1': () => taskDetail(),
    'GET /sessions/s1/events': (req: { path: string }) => {
      const after = Number(new URLSearchParams(req.path.split('?')[1]).get('after'));
      return { events: stored.filter((e) => e.seq > after).slice(0, 2), hasMore: stored.filter((e) => e.seq > after).length > 2 };
    },
    ...extra,
  });
  const view = renderApp('/tasks/t1');
  const transcript = within(await screen.findByRole('region', { name: 'Transcript' }));
  const fetches = () => calls.filter((c) => c.path.startsWith('/sessions/s1/events')).map((c) => c.path.split('after=')[1]);
  return { ...view, calls, transcript, fetches };
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  useUi.setState({ liveConnected: null });
});

describe('live transcript', () => {
  it('labels the approved prompt with the version of its plan', async () => {
    const { transcript } = await openTask([event(1, 'harness.message', { text: 'Write the README.', origin: 'plan', planVersion: 2 })]);
    expect(await transcript.findByText('Write the README.')).toBeInTheDocument();
    expect(transcript.getByText('prompt จากแผน v2')).toBeInTheDocument();
    expect(transcript.queryByText('คุณ')).not.toBeInTheDocument();
  });

  it.each([
    ['drafting', 'กำลังร่างแผน', 'run'],
    ['waiting', 'รอคุณยืนยัน', 'need'],
    ['stopped', 'หยุดร่างแล้ว', 'hold'],
    ['failed', 'ร่างไม่สำเร็จ', 'err'],
    ['approved', 'ยืนยัน v1 แล้ว', 'done'],
    ['cancelled', 'ยกเลิกแล้ว', 'done'],
    ['skipped', 'ข้าม Planner', 'done'],
  ] as const)('shows a %s Planner in the session line', async (state, text, lamp) => {
    const detail = taskDetail();
    await openTask([], { 'GET /tasks/t1': () => ({ ...detail, planner: { ...detail.planner, state } }) });
    const node = screen.getByRole('button', { name: /Planner/ });
    expect(node).toHaveTextContent(text);
    expect(node.querySelector('[data-lamp]')).toHaveAttribute('data-lamp', lamp);
  });

  it('reads all pages of the history, then shows streamed text once', async () => {
    const { transcript, fetches } = await openTask([event(1, 'harness.message', { text: 'hi there', origin: 'user' }), said(2, 'two'), said(3, 'three')]);
    expect(await transcript.findByText('three')).toBeInTheDocument();
    expect(transcript.getByText('hi there')).toBeInTheDocument();
    expect(fetches()).toEqual(['0', '2']);

    const ws = FakeSocket.last;
    ws.connect();
    ws.delta({ type: 'message_start', message: { id: 'm4' } });
    ws.delta({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    ws.delta({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'stream' } });
    ws.delta({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ing' } });
    expect(await transcript.findByText('streaming')).toBeInTheDocument();
    ws.event(said(4, 'streaming'));
    expect(transcript.getAllByText('streaming')).toHaveLength(1);
    expect(fetches()).toHaveLength(2);
  });

  it('fetches what is missing when an event skips a seq', async () => {
    const stored = [said(1, 'one')];
    const { transcript, fetches } = await openTask(stored);
    await transcript.findByText('one');
    stored.push(said(2, 'two'), said(3, 'three'));
    FakeSocket.last.event(stored[2]!);
    expect(await transcript.findByText('three')).toBeInTheDocument();
    expect(transcript.getAllByText(/^(one|two|three)$/).map((e) => e.textContent)).toEqual(['one', 'two', 'three']);
    expect(fetches()).toEqual(['0', '1']);
  });

  it('after a reconnect, fetches the gap, drops half a sentence and reads the task again', async () => {
    const stored = [said(1, 'one')];
    const { transcript, fetches, calls } = await openTask(stored);
    await transcript.findByText('one');
    const ws = FakeSocket.last;
    ws.connect();
    ws.delta({ type: 'message_start', message: { id: 'm2' } });
    ws.delta({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'half a sent' } });
    await transcript.findByText('half a sent');
    expect(screen.queryByText(/การเชื่อมต่อสดหลุด/)).not.toBeInTheDocument();
    ws.drop();
    expect(screen.getByText(/การเชื่อมต่อสดหลุด/)).toBeInTheDocument();

    stored.push(said(2, 'half a sentence'));
    const taskReads = () => calls.filter((c) => c.path === '/tasks/t1').length;
    const before = taskReads();
    await waitFor(() => expect(FakeSocket.all).toHaveLength(2), { timeout: 2000 });
    FakeSocket.last.connect();
    expect(await transcript.findByText('half a sentence')).toBeInTheDocument();
    expect(transcript.queryByText('half a sent')).not.toBeInTheDocument();
    expect(screen.queryByText(/การเชื่อมต่อสดหลุด/)).not.toBeInTheDocument();
    expect(fetches()).toEqual(['0', '1']);
    await waitFor(() => expect(taskReads()).toBeGreaterThan(before));
  });

  it('offers a retry when the history cannot be read', async () => {
    let broken = true;
    const { transcript, user } = await openTask([], {
      'GET /sessions/s1/events': () => (broken ? errorResponse(500, 'internal', 'disk full') : { events: [said(1, 'one')], hasMore: false }),
    });
    expect(await transcript.findByRole('alert')).toHaveTextContent('disk full');
    broken = false;
    await user.click(transcript.getByRole('button', { name: 'ลองใหม่' }));
    expect(await transcript.findByText('one')).toBeInTheDocument();
    expect(transcript.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows calls as rows that open, with a lamp only for one that waits or failed', async () => {
    const pending = {
      id: 'a1', taskId: 't1', sessionId: 's1', createdAt: 0, kind: 'tool' as const,
      request: { toolUseId: 'c', toolName: 'Bash', input: { command: 'rm x' }, title: null, description: null, decisionReason: null, blockedPath: null, alwaysRules: null, defaultToNo: false },
    };
    const history = [
      event(1, 'system', { type: 'system', subtype: 'init', cwd: '/w', permissionMode: 'acceptEdits', tools: ['Read', 'Bash'] }),
      event(2, 'assistant', assistant('m1', toolBlock('a', 'Edit', { file_path: '/w/src/a.ts', old_string: 'old', new_string: 'new' }))),
      event(3, 'user', toolResult('a', 'updated')),
      event(4, 'assistant', assistant('m2', toolBlock('b', 'Bash', { command: 'npm test' }))),
      event(5, 'user', toolResult('b', 'Exit code 1\nboom', true)),
      event(6, 'assistant', assistant('m3', toolBlock('c', 'Bash', { command: 'rm x' }))),
    ];
    const { transcript, user } = await openTask(history, { 'GET /tasks/t1': taskDetail({ status: 'waiting' }, { pendingApprovals: [pending] }) });
    const waiting = await transcript.findByRole('button', { name: /rm x/ });
    const edit = transcript.getByRole('button', { name: /src\/a\.ts/ });
    const failed = transcript.getByRole('button', { name: /npm test/ });
    const lamp = (row: HTMLElement) => row.querySelector('[data-lamp]')?.getAttribute('data-lamp') ?? null;
    expect([edit, failed, waiting].map(lamp)).toEqual([null, 'err', 'need']);
    expect(waiting).toHaveTextContent('รอคุณ');
    await user.click(failed);
    expect(failed).toHaveAttribute('aria-expanded', 'true');
    expect(transcript.getByText(/boom/)).toBeInTheDocument();
  });
});

describe('status strip', () => {
  const strip = () => screen.getByRole('group', { name: 'สถานะของ main' });
  const openDetails = async (user: Awaited<ReturnType<typeof openTask>>['user']) => {
    await user.click(screen.getByRole('button', { name: 'รายละเอียดของ main' }));
    return within(await screen.findByRole('dialog', { name: 'รายละเอียดของ main' }));
  };

  it('shows one line, and ⋯ opens the details until Esc or a click outside', async () => {
    const history = [
      event(1, 'system', { type: 'system', subtype: 'init', cwd: '/w', permissionMode: 'acceptEdits', tools: ['Read', 'Bash'] }),
      event(2, 'assistant', assistant('m1', toolBlock('a', 'Edit', { file_path: '/w/src/a.ts', old_string: 'old', new_string: 'new' }))),
      event(3, 'user', toolResult('a', 'updated')),
    ];
    const { transcript, user } = await openTask(history);
    await transcript.findByRole('button', { name: /src\/a\.ts/ });
    expect(strip()).toHaveTextContent('main · Sonnet 5.5 · high · context —');
    expect(strip().querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'run');
    expect(screen.queryByRole('complementary', { name: /รายละเอียด/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const details = await openDetails(user);
    expect(details.getByText('Sonnet 5.5 · effort high')).toBeInTheDocument();
    expect(details.getByRole('meter', { name: 'Context ที่ใช้ไป' })).not.toHaveAttribute('aria-valuenow');
    expect(details.getByText('acceptEdits')).toBeInTheDocument();
    expect(details.getByText('src/a.ts')).toBeInTheDocument();
    expect(details.getByText('+1 −1')).toBeInTheDocument();
    const tools = details.getByText('Tools 2').closest('details')!;
    expect(tools.open).toBe(false);
    expect(tools).toHaveTextContent('Read, Bash');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await openDetails(user);
    await user.click(screen.getByRole('textbox', { name: /ส่งถึง main/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    [3.99, 5, false],
    [4, 5, true],
    [1.2, 1.5, true],
    [5.2, 5, true],
  ])('with $%d of $%d used, the budget bar shows: %s', async (costUsd, budgetUsd, shown) => {
    const { user } = await openTask([], { 'GET /tasks/t1': taskDetail({ costUsd, budgetUsd }) });
    const details = await openDetails(user);
    expect(details.queryByRole('meter', { name: /Budget/ }) !== null).toBe(shown);
    expect(details.queryByText(/เทียบราคา API/)).not.toBeInTheDocument();
    expect(details.queryByText('ไฟล์ที่แก้')).not.toBeInTheDocument();
  });
});

describe('composer and task actions', () => {
  it('sends with Enter, starts a new line with Shift+Enter, and waits for the input method', async () => {
    const { user, calls } = await openTask([], { 'POST /sessions/s1/messages': { ok: true } });
    const sent = () => calls.filter((c) => c.method === 'POST').map((c) => c.body);
    const box = screen.getByRole('textbox', { name: /ส่งถึง main.*Enter ส่ง, Shift\+Enter ขึ้นบรรทัดใหม่/ });
    await user.type(box, '{Enter}one{Shift>}{Enter}{/Shift}two');
    expect(box).toHaveValue('one\ntwo');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(box, { key: 'Enter', repeat: true });
    expect(sent()).toEqual([]);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(box).toHaveValue(''));
    expect(sent()).toEqual([{ text: 'one\ntwo' }]);
  });

  it('sends with Ctrl+Enter too, and keeps the text when that fails', async () => {
    let offline = true;
    const { user, calls } = await openTask([], { 'POST /sessions/s1/messages': () => (offline ? errorResponse(503, 'runner_offline') : { ok: true }) });
    const box = screen.getByRole('textbox', { name: /ส่งถึง main/ });
    await user.type(box, 'also add tests{Shift>}{Enter}{/Shift}please');
    const sent = () => calls.filter((c) => c.method === 'POST').map((c) => c.body);
    expect(sent()).toEqual([]);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(await screen.findByText(/ส่งไม่ได้: runner ไม่ได้เชื่อมต่อ/)).toBeInTheDocument();
    expect(box).toHaveValue('also add tests\nplease');
    offline = false;
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(box).toHaveValue(''));
    expect(sent()).toEqual([{ text: 'also add tests\nplease' }, { text: 'also add tests\nplease' }]);
  });

  it('stops the task and the session, and closes a task where nothing runs', async () => {
    let status: 'running' | 'idle' = 'running';
    const { user, calls } = await openTask([], {
      'GET /tasks/t1': () => taskDetail({ status }),
      'POST /sessions/s1/interrupt': { ok: true },
      'POST /tasks/t1/stop': () => {
        status = 'idle';
        return { ok: true };
      },
      'POST /tasks/t1/done': { ok: true },
    });
    await user.click(screen.getByRole('button', { name: 'รายละเอียดของ main' }));
    await user.click(await screen.findByRole('button', { name: 'หยุด session นี้' }));
    await user.click(screen.getByRole('button', { name: 'หยุดงาน' }));
    await user.click(await screen.findByRole('button', { name: 'ปิดงาน' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/sessions/s1/interrupt', '/tasks/t1/stop', '/tasks/t1/done']));
  });
});
