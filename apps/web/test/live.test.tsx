import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { outsideRefusal } from '@harness/shared';
import type { SessionEventDto, TaskListItem, WsEvent } from '@harness/shared';
import { UNSENT_AFTER_MS } from '@/components/transcript.tsx';
import { CLICK_COOLDOWN_MS } from '@/lib/cooldown.ts';
import { useUi } from '@/stores/ui.ts';
import { assistant, calls as answered, created, event, session, taskDetail, textBlock, thinkingBlock, toolBlock, toolResult, updated } from './events.ts';
import { errorResponse, modelsResponse, renderApp, signedInApi, stopTheClock, untilItTakesClicks } from './utils.tsx';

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
  useUi.setState({ liveConnected: null, selectedSession: {} });
});

describe('live transcript', () => {
  it('labels the approved prompt with the version of its plan', async () => {
    const { transcript } = await openTask([event(1, 'harness.message', { text: 'Write the README.', origin: 'plan', planVersion: 2 })]);
    expect(await transcript.findByText('Write the README.')).toBeInTheDocument();
    expect(transcript.getByText('prompt จากแผน v2')).toBeInTheDocument();
    expect(transcript.queryByText('คุณ')).not.toBeInTheDocument();
  });

  it('says which messages main and its workers wrote', async () => {
    const { transcript } = await openTask([
      event(1, 'harness.message', { text: 'Read the code.', origin: 'main', type: 'brief' }),
      event(2, 'harness.message', { text: 'Use SQLite.', origin: 'main', type: 'answer' }),
      event(3, 'harness.message', { text: 'And the tests.', origin: 'main', type: 'instruction' }),
      event(4, 'harness.message', { text: '<worker_report>', origin: 'worker', from: [{ type: 'report', key: 'w1', status: 'done' }] }),
      event(5, 'harness.message', { text: 'Your turn ended without a report. If the work is finished', origin: 'harness' }),
      event(6, 'harness.message', { text: 'Workers on hold:\n- w2: w1 reported blocked, so w2 does not start.\n- w-3: w1 reported blocked, so w-3 does not start.', origin: 'harness' }),
    ]);
    expect(await transcript.findByText('Read the code.')).toBeInTheDocument();
    for (const who of ['brief จาก main', 'คำตอบจาก main', 'ข้อความจาก main', 'report จาก w1']) expect(transcript.getByText(who)).toBeInTheDocument();
    // What main wrote is the block of a prompt, as in the sketch, under the label of its kind.
    for (const text of ['Read the code.', 'Use SQLite.', 'And the tests.']) expect(transcript.getByText(text)).toSatisfy((pre: HTMLElement) => pre.tagName === 'PRE' && pre.classList.contains('code-block'));
    // Not one that app wrote: it stays text, so nothing is lost.
    expect(transcript.getByText('<worker_report>')).toBeInTheDocument();
    expect(transcript.getByText(/เตือนให้ส่ง report$/)).toBeInTheDocument();
    expect(transcript.getByText(/w2, w-3 ยังไม่เริ่ม เพราะ worker ที่มันรออยู่ส่ง report blocked$/)).toBeInTheDocument();
    expect(transcript.queryByText('คุณ')).not.toBeInTheDocument();
  });

  it('shows my answer to a Plan delta card as one line in Thai, not what main read, and so a card that was withdrawn', async () => {
    const { transcript } = await openTask([
      event(1, 'harness.message', { text: 'The user approved worker w3 (coder). It has started.', origin: 'harness', approval: { key: 'w3', agent: 'coder', outcome: 'approved' } }),
      event(2, 'harness.message', { text: 'The user refused worker w4 (coder).', origin: 'harness', approval: { key: 'w4', agent: 'coder', outcome: 'refused', reason: 'ทำเอง' } }),
      event(3, 'harness.message', { text: 'The user refused worker w5 (writer).', origin: 'harness', approval: { key: 'w5', agent: 'writer', outcome: 'refused' } }),
      event(4, 'harness.message', { text: 'The request for worker w6 (coder) was withdrawn, so w6 has not started.', origin: 'harness', approval: { key: 'w6', agent: 'coder', outcome: 'withdrawn' } }),
      event(5, 'harness.message', { text: 'The user refused worker w7 (coder).\nWorkers on hold: …', origin: 'harness', approval: { key: 'w7', agent: 'coder', outcome: 'refused', held: ['w8', 'w9'] } }),
      // A "รอฉันกด" worker of the plan: the words of the card's buttons.
      event(6, 'harness.message', { text: 'The user started worker d1 (coder).', origin: 'harness', approval: { key: 'd1', agent: 'coder', planned: true, outcome: 'approved' } }),
      event(7, 'harness.message', { text: 'The user refused worker d2 (coder).', origin: 'harness', approval: { key: 'd2', agent: 'coder', planned: true, outcome: 'refused', reason: 'พรุ่งนี้', held: ['d3'] } }),
      event(8, 'harness.message', { text: 'The user refused worker d4 (writer).', origin: 'harness', approval: { key: 'd4', agent: 'writer', planned: true, outcome: 'refused' } }),
      event(9, 'harness.message', { text: 'The user approved worker x1 (coder).', origin: 'harness', approval: { key: 'x1', agent: 'coder', planned: false, outcome: 'approved' } }),
    ]);
    expect(await transcript.findByText(/ คุณอนุมัติ w3 coder แล้ว$/)).toBeInTheDocument();
    expect(transcript.getByText(/ คุณไม่อนุมัติ w4 coder: ทำเอง$/)).toBeInTheDocument();
    expect(transcript.getByText(/ คุณไม่อนุมัติ w5 writer$/)).toBeInTheDocument();
    expect(transcript.getByText(/ ถอนคำขอ w6 coder แล้ว w6 ยังไม่เริ่ม$/)).toBeInTheDocument();
    // The workers that a refusal holds (decision 4).
    expect(transcript.getByText(/ คุณไม่อนุมัติ w7 coder \(w8, w9 ที่รอ w7 จึงยังไม่เริ่ม\)$/)).toBeInTheDocument();
    expect(transcript.getByText(/ คุณกดเริ่ม d1 coder แล้ว$/)).toBeInTheDocument();
    expect(transcript.getByText(/ คุณไม่ให้เริ่ม d2 coder: พรุ่งนี้ \(d3 ที่รอ d2 จึงยังไม่เริ่ม\)$/)).toBeInTheDocument();
    expect(transcript.getByText(/ คุณไม่ให้เริ่ม d4 writer$/)).toBeInTheDocument();
    // Outside the plan, and decisions stored before `planned` (w3 to w7), keep the old words.
    expect(transcript.getByText(/ คุณอนุมัติ x1 coder แล้ว$/)).toBeInTheDocument();
    expect(transcript.queryByText(/The user|The request|Workers on hold/)).not.toBeInTheDocument();
  });

  describe('reports and questions of workers', () => {
    const block = (tag: string, attributes: string, content: string) => `<${tag}${attributes}>\n${content}\n</${tag}>`;
    const reports = [
      block('worker_report', ' key="w1" status="done"', 'Fixed the login. All 20 tests pass.\n\nArtifacts:\n- src/auth.ts\n\nOpen issues:\n- No test for <b>expiry</b>'),
      block('worker_question', ' key="w2"', 'SQLite or Postgres?\nThe brief says neither.'),
      block('worker_report', ' key="w3" status="partial"', 'The last message of the worker:\nครึ่งหนึ่งเสร็จ\n\nOpen issues:\n- The worker did not hand in a report, so the harness wrote this one. Check what is done before you build on it.'),
      block('worker_report', ' key="w4" status="blocked"', 'Cannot reach the API.'),
    ].join('\n\n');
    const from = [
      { type: 'report', key: 'w1', status: 'done' },
      { type: 'question', key: 'w2' },
      { type: 'report', key: 'w3', status: 'partial' },
      { type: 'report', key: 'w4', status: 'blocked' },
    ];
    const workers = ['w1', 'w2', 'w3', 'w4'].map((key, i) => session({ id: `s-${key}`, role: 'worker', key, agent: ['coder', 'researcher', 'writer', 'reviewer'][i], parentId: 's1', costUsd: 0.5 + i }));
    const withWorkers = () => taskDetail({}, { sessions: [session(), ...workers] });

    it('are rows like a Bash call, one for each, in order, and never their tags', async () => {
      const { transcript } = await openTask([event(1, 'harness.message', { text: reports, origin: 'worker', from })], { 'GET /tasks/t1': withWorkers });
      const list = await transcript.findByRole('list', { name: 'report จาก w1, คำถามจาก w2, report จาก w3, report จาก w4' });
      const rows = within(list).getAllByRole('button');
      expect(rows.map((row) => row.textContent)).toEqual([
        'w1coderFixed the login.เสร็จแล้ว',
        'w2researcherSQLite or Postgres?คำถาม',
        'w3writerThe last message of the worker:เสร็จบางส่วน',
        'w4reviewerCannot reach the API.ติดปัญหา',
      ]);
      // A dot only where it needs a look.
      expect(rows.map((row) => row.querySelector('[data-lamp]')?.getAttribute('data-lamp') ?? null)).toEqual([null, null, 'hold', 'err']);
      expect(transcript.queryByText(/worker_(report|question)/u)).not.toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/<\/?worker_/u);
    });

    it('open to the report as plain text, its files and open issues, the cost, the time and the worker', async () => {
      const { transcript, user } = await openTask([event(1, 'harness.message', { text: reports, origin: 'worker', from })], { 'GET /tasks/t1': withWorkers });
      const row = await transcript.findByRole('button', { name: /^w1coder/u });
      await user.click(row);
      expect(row).toHaveAttribute('aria-expanded', 'true');
      const opened = within(document.getElementById(row.getAttribute('aria-controls')!)!);
      expect(opened.getByText('Fixed the login. All 20 tests pass.').tagName).toBe('PRE');
      expect(opened.getByText('src/auth.ts')).toBeInTheDocument();
      // Text from the web stays text.
      expect(opened.getByText('No test for <b>expiry</b>')).toBeInTheDocument();
      expect(document.querySelector('b')).toBeNull();
      expect(opened.getByText('w1 ใช้ไป $0.50')).toBeInTheDocument();
      expect(opened.getByText(/^ส่ง report \d\d:\d\d$/u)).toBeInTheDocument();
      expect(opened.queryByText(/app เขียน report นี้แทน/u)).not.toBeInTheDocument();
      await user.click(opened.getByRole('button', { name: 'เปิด session ของ w1' }));
      expect(useUi.getState().selectedSession.t1).toBe('s-w1');
    });

    it('say when app wrote the report, and show a question whole', async () => {
      const { transcript, user } = await openTask([event(1, 'harness.message', { text: reports, origin: 'worker', from })], { 'GET /tasks/t1': withWorkers });
      await user.click(await transcript.findByRole('button', { name: /^w3writer/u }));
      expect(transcript.getByText('app เขียน report นี้แทน w3 เพราะ w3 ไม่ได้ส่งเอง')).toBeInTheDocument();
      await user.click(transcript.getByRole('button', { name: /^w2researcher/u }));
      expect(transcript.getByText('SQLite or Postgres? The brief says neither.')).toHaveProperty('textContent', 'SQLite or Postgres?\nThe brief says neither.');
      expect(transcript.getByText(/^ถาม \d\d:\d\d$/u)).toBeInTheDocument();
    });

    it('at the end of a brief are rows below the words of main', async () => {
      const brief = `Review what w1 did.\n\n${block('worker_report', ' key="w1" status="done"', 'Fixed the login.')}`;
      const { transcript } = await openTask([event(1, 'harness.message', { text: brief, origin: 'main', type: 'brief' })], { 'GET /tasks/t1': withWorkers });
      expect(await transcript.findByText('Review what w1 did.')).toBeInTheDocument();
      expect(transcript.getByText('Review what w1 did.').tagName).toBe('PRE');
      expect(transcript.getByText('brief จาก main')).toBeInTheDocument();
      expect(within(transcript.getByRole('list', { name: 'report ที่แนบมา' })).getByRole('button')).toHaveTextContent('w1coderFixed the login.เสร็จแล้ว');
      expect(document.body.textContent).not.toMatch(/<\/?worker_/u);
    });
  });

  describe('the result of a round', () => {
    const ask = (seq: number, text: string, beginsRound?: boolean) => event(seq, 'harness.message', { text, origin: 'user', ...(beginsRound === undefined ? {} : { beginsRound }) });
    const report = (seq: number, key: string, status: string, summary: string) =>
      event(seq, 'harness.message', { text: `<worker_report key="${key}" status="${status}">\n${summary}\n\nArtifacts:\n- src/${key}.ts\n</worker_report>`, origin: 'worker', from: [{ type: 'report', key, status }] });
    const recorded = (seq: number, of: number) => event(seq, 'harness.result', { seq: of });
    const final = '# แก้ login แล้ว\n\n- **w1 coder**: แก้ `auth.ts` แล้ว\n- w2: ตรวจแล้ว ไม่มีปัญหา\n\nเหลือ deploy อย่างเดียว';
    const work = [ask(1, 'Fix the login', true), said(2, 'ให้ w1 แก้ และ w2 ตรวจ'), report(3, 'w1', 'done', 'Fixed the login.'), said(4, 'w1 เสร็จแล้ว รอ w2'), report(5, 'w2', 'partial', 'Reviewed most of it.'), said(6, final)];
    const workers = [session({ id: 's-w1', role: 'worker', key: 'w1', agent: 'coder', parentId: 's1', status: 'idle' }), session({ id: 's-w2', role: 'worker', key: 'w2', agent: 'reviewer', parentId: 's1', status: 'idle' })];
    const detail = () => taskDetail({ status: 'idle' }, { sessions: [session({ status: 'idle' }), ...workers] });
    const open = (stored: SessionEventDto[]) => openTask(stored, { 'GET /tasks/t1': detail });
    const rowsOf = (result: ReturnType<typeof within>) => within(result.getByRole('list', { name: 'worker ที่ส่ง report ในรอบนี้' })).getAllByRole('button');
    const progress = (seq: number, key: string, text: string) => event(seq, 'harness.progress', { key, text });

    describe('what a worker says with report_progress', () => {
      it('is one muted line of plain text in its round, which folds with the round and counts as a step', async () => {
        const { transcript, user } = await open([ask(1, 'Fix the login', true), said(2, 'ให้ w1 แก้'), progress(3, 'w1', 'Read **half** of <b>it</b>'), said(4, '# แก้แล้ว'), recorded(5, 4)]);
        expect(await transcript.findByRole('article', { name: 'ผลของงาน' })).toBeInTheDocument();
        expect(transcript.queryByText(/แจ้งความคืบหน้า/u)).not.toBeInTheDocument();
        await user.click(transcript.getByRole('button', { name: 'ระหว่างทาง 2 ขั้นตอน' }));
        const line = transcript.getByText(/^w1 แจ้งความคืบหน้า \d\d:\d\d: Read \*\*half\*\* of <b>it<\/b>$/u);
        expect(line.closest('p')).toHaveClass('text-muted');
        expect(line.querySelector('b, strong')).toBeNull();
      });

      it('after the result takes nothing back: it is no message to main', async () => {
        const { transcript, user } = await open([...work, recorded(7, 6), progress(8, 'w2', 'One more file.')]);
        expect(await transcript.findByRole('article', { name: 'ผลของงาน' })).toBeInTheDocument();
        // What comes after the result goes into the last fold.
        expect(transcript.queryByText(/แจ้งความคืบหน้า/u)).not.toBeInTheDocument();
        await user.click(transcript.getByRole('button', { name: 'ระหว่างทาง w1 coder, w2 reviewer' }));
        expect(transcript.getByText(/^w2 แจ้งความคืบหน้า \d\d:\d\d: One more file\.$/u)).toBeInTheDocument();
      });

      it('comes live, and is there after a reload', async () => {
        const { transcript, unmount } = await open([ask(1, 'Fix the login', true), said(2, 'ให้ w1 แก้')]);
        expect(await transcript.findByText('ให้ w1 แก้')).toBeInTheDocument();
        FakeSocket.last.connect();
        FakeSocket.last.event(progress(3, 'w1', 'Half of it.'));
        expect(await transcript.findByText(/^w1 แจ้งความคืบหน้า \d\d:\d\d: Half of it\.$/u)).toBeInTheDocument();
        unmount();
        const again = await open([ask(1, 'Fix the login', true), said(2, 'ให้ w1 แก้'), progress(3, 'w1', 'Half of it.')]);
        expect(await again.transcript.findByText(/^w1 แจ้งความคืบหน้า \d\d:\d\d: Half of it\.$/u)).toBeInTheDocument();
      });
    });

    it('ends as in the sketch: the work in one row, the headline, a row for each worker with the line of main, and the rest', async () => {
      const { transcript, user } = await open([...work, recorded(7, 6)]);
      const result = within(await transcript.findByRole('article', { name: 'ผลของงาน' }));
      expect(result.getByRole('heading', { level: 2 })).toHaveTextContent('แก้ login แล้ว');
      const rows = rowsOf(result);
      expect(rows.map((row) => row.textContent)).toEqual(['w1 coder แก้ auth.ts แล้ว เสร็จแล้ว', 'w2 reviewer ตรวจแล้ว ไม่มีปัญหา เสร็จบางส่วน']);
      expect(within(rows[0]!).getByText('auth.ts').tagName).toBe('CODE');
      expect(rows.map((row) => row.querySelector('[data-lamp]')?.getAttribute('data-lamp') ?? null)).toEqual([null, 'hold']);
      expect(result.getByText('เหลือ deploy อย่างเดียว')).toBeInTheDocument();
      // Each line once, and nothing of the work but my message.
      expect(transcript.getAllByText(/ไม่มีปัญหา/u)).toHaveLength(1);
      expect(transcript.getByText('Fix the login')).toBeInTheDocument();
      expect(transcript.queryByText('w1 เสร็จแล้ว รอ w2')).not.toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/<\/?worker_|# แก้/u);

      // A row opens the latest report of its worker, as the rows of the work do.
      await user.click(rows[0]!);
      const opened = within(document.getElementById(rows[0]!.getAttribute('aria-controls')!)!);
      expect(opened.getByText('Fixed the login.').tagName).toBe('PRE');
      expect(opened.getByText('src/w1.ts')).toBeInTheDocument();

      const fold = transcript.getByRole('button', { name: 'ระหว่างทาง w1 coder, w2 reviewer' });
      expect(fold).toHaveAttribute('aria-expanded', 'false');
      await user.click(fold);
      expect(transcript.getByText('w1 เสร็จแล้ว รอ w2')).toBeInTheDocument();
      expect(transcript.getByRole('list', { name: 'report จาก w2' })).toBeInTheDocument();

      await user.click(opened.getByRole('button', { name: 'เปิด session ของ w1' }));
      expect(useUi.getState().selectedSession.t1).toBe('s-w1');
    });

    it('loses no text of a final message without the form, and its rows show the status', async () => {
      const plain = 'เสร็จแล้วครับ\n\n- w1 แก้ไฟล์\n- w2: ดู https://example.com/r';
      const { transcript } = await open([...work.slice(0, 5), said(6, plain), recorded(7, 6)]);
      const result = within(await transcript.findByRole('article', { name: 'ผลของงาน' }));
      expect(result.queryByRole('heading')).not.toBeInTheDocument();
      expect(rowsOf(result).map((row) => row.textContent)).toEqual(['w1 coder เสร็จแล้ว', 'w2 reviewer เสร็จบางส่วน']);
      for (const text of ['เสร็จแล้วครับ', 'w1 แก้ไฟล์']) expect(result.getByText(text)).toBeInTheDocument();
      expect(result.getByRole('link', { name: 'https://example.com/r' })).toBeInTheDocument();
    });

    it('of a round without workers has the fold and the headline, but no rows of workers', async () => {
      const { transcript } = await open([ask(1, 'What is in the README?', true), event(2, 'assistant', assistant('m2', toolBlock('a', 'Read', { file_path: '/w/README.md' }))), event(3, 'user', toolResult('a', 'text')), said(4, '## README มี 3 ส่วน\n\nติดตั้ง ใช้งาน และ license'), recorded(5, 4)]);
      const result = within(await transcript.findByRole('article', { name: 'ผลของงาน' }));
      expect(result.getByRole('heading', { level: 2 })).toHaveTextContent('README มี 3 ส่วน');
      expect(result.queryByRole('list')).not.toBeInTheDocument();
      expect(transcript.getByRole('button', { name: 'ระหว่างทาง 1 ขั้นตอน' })).toBeInTheDocument();
    });

    it('keeps a message that I sent during the work in its place, and folds each stretch around it', async () => {
      const { transcript } = await open([ask(1, 'Fix the login', true), said(2, 'ให้ w1 แก้'), report(3, 'w1', 'done', 'Fixed.'), ask(4, 'ทำ README ด้วย', false), report(5, 'w2', 'done', 'Reviewed.'), said(6, final), recorded(7, 6)]);
      const first = await transcript.findByRole('button', { name: 'ระหว่างทาง w1 coder' });
      const second = transcript.getByRole('button', { name: 'ระหว่างทาง w2 reviewer' });
      const mine = transcript.getByText('ทำ README ด้วย');
      expect(first.compareDocumentPosition(mine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(mine.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rowsOf(within(transcript.getByRole('article', { name: 'ผลของงาน' })))).toHaveLength(2);
    });

    it('of an old task is the last text of each round that another follows', async () => {
      const { transcript } = await open([ask(1, 'Fix it'), said(2, 'Asking w1'), report(3, 'w1', 'done', 'Fixed.'), said(4, 'Done: w1 fixed it'), ask(5, 'Thanks'), said(6, 'You are welcome')]);
      const result = within(await transcript.findByRole('article', { name: 'ผลของงาน' }));
      expect(result.getByText('Done: w1 fixed it')).toBeInTheDocument();
      expect(rowsOf(result).map((row) => row.textContent)).toEqual(['w1 coder เสร็จแล้ว']);
      expect(transcript.getByRole('button', { name: 'ระหว่างทาง w1 coder' })).toBeInTheDocument();
      // The last round may still be at work.
      expect(transcript.getAllByRole('article')).toHaveLength(1);
      expect(transcript.getByText('You are welcome')).toBeInTheDocument();
    });

    it('that comes while I have scrolled up folds the work only once I am back at the bottom', async () => {
      const page = document.documentElement;
      let top = 0;
      Object.defineProperty(page, 'scrollHeight', { configurable: true, value: 3000 });
      Object.defineProperty(page, 'clientHeight', { configurable: true, value: 800 });
      Object.defineProperty(page, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      try {
        const { transcript } = await open(work);
        await transcript.findByText('w1 เสร็จแล้ว รอ w2');
        FakeSocket.last.connect();
        top = 0;
        fireEvent.scroll(window);
        FakeSocket.last.event(recorded(7, 6));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(transcript.getByText('w1 เสร็จแล้ว รอ w2')).toBeInTheDocument();
        expect(transcript.queryByRole('article')).not.toBeInTheDocument();
        top = 2200;
        fireEvent.scroll(window);
        expect(await transcript.findByRole('article', { name: 'ผลของงาน' })).toBeInTheDocument();
        expect(transcript.queryByText('w1 เสร็จแล้ว รอ w2')).not.toBeInTheDocument();
        // Back at the bottom, and kept there however tall the result is.
        expect(top).toBe(3000);
      } finally {
        for (const key of ['scrollHeight', 'clientHeight', 'scrollTop']) Reflect.deleteProperty(page, key);
      }
    });

    describe('that comes while I am at the bottom with a row of the round open', () => {
      // jsdom lays nothing out: every element gets this box, which the tests move.
      let box = { top: 100, bottom: 140 };
      beforeEach(() => {
        box = { top: 100, bottom: 140 };
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => DOMRect.fromRect({ x: 0, y: box.top, width: 600, height: box.bottom - box.top }));
      });
      afterEach(() => vi.restoreAllMocks());
      const openRowThenResult = async () => {
        const opened = await open(work);
        const row = await opened.transcript.findByRole('button', { name: /^w1coder/u });
        FakeSocket.last.connect();
        await opened.user.click(row);
        FakeSocket.last.event(recorded(7, 6));
        const result = within(await opened.transcript.findByRole('article', { name: 'ผลของงาน' }));
        return { ...opened, row, result };
      };

      it('shows the headline and the rows of workers at once, keeps the row open, and folds the work once it is closed', async () => {
        const { transcript, user, row, result } = await openRowThenResult();
        expect(result.getByRole('heading', { level: 2 })).toHaveTextContent('แก้ login แล้ว');
        expect(rowsOf(result)).toHaveLength(2);
        expect(row).toBeInTheDocument();
        expect(row).toHaveAttribute('aria-expanded', 'true');
        expect(transcript.getByText('w1 เสร็จแล้ว รอ w2')).toBeInTheDocument();
        expect(transcript.queryByRole('button', { name: /^ระหว่างทาง/u })).not.toBeInTheDocument();
        expect(document.body.textContent).not.toMatch(/# แก้/u);

        // A row of the result that I open neither holds the fold back nor closes with it.
        const mine = rowsOf(result)[1]!;
        await user.click(mine);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(transcript.getByText('w1 เสร็จแล้ว รอ w2')).toBeInTheDocument();
        await user.click(row);
        expect(await transcript.findByRole('button', { name: 'ระหว่างทาง w1 coder, w2 reviewer' })).toBeInTheDocument();
        expect(transcript.queryByText('w1 เสร็จแล้ว รอ w2')).not.toBeInTheDocument();
        expect(mine).toBeInTheDocument();
        expect(mine).toHaveAttribute('aria-expanded', 'true');
      });

      it('folds the work once I have scrolled the open row out of sight', async () => {
        const { transcript, row } = await openRowThenResult();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(transcript.getByText('w1 เสร็จแล้ว รอ w2')).toBeInTheDocument();
        box = { top: -300, bottom: -260 };
        fireEvent.scroll(window);
        expect(await transcript.findByRole('button', { name: 'ระหว่างทาง w1 coder, w2 reviewer' })).toBeInTheDocument();
        expect(row).not.toBeInTheDocument();
      });

      it('folds the work at once when the open row is below the screen too', async () => {
        box = { top: 900, bottom: 940 };
        const { transcript } = await openRowThenResult();
        expect(await transcript.findByRole('button', { name: 'ระหว่างทาง w1 coder, w2 reviewer' })).toBeInTheDocument();
      });
    });

    it('is an ordinary message again after a late report, until main answers it', async () => {
      const { transcript } = await open([...work, recorded(7, 6)]);
      await transcript.findByRole('article', { name: 'ผลของงาน' });
      FakeSocket.last.connect();
      FakeSocket.last.event(report(8, 'w2', 'done', 'Reviewed all of it.'));
      expect(await transcript.findByText('w1 เสร็จแล้ว รอ w2')).toBeInTheDocument();
      expect(transcript.queryByRole('article')).not.toBeInTheDocument();
      FakeSocket.last.event(said(9, '# w2 ตรวจครบแล้ว'));
      FakeSocket.last.event(recorded(10, 9));
      const result = within(await transcript.findByRole('article', { name: 'ผลของงาน' }));
      expect(result.getByRole('heading', { level: 2 })).toHaveTextContent('w2 ตรวจครบแล้ว');
      expect(rowsOf(result).map((r) => r.textContent)).toEqual(['w1 coder เสร็จแล้ว', 'w2 reviewer เสร็จแล้ว']);
    });
  });

  it('shows under a message which restored files the session was told of, and the list on demand', async () => {
    const files = [{ path: 'src/a.ts', change: 'brought_back' }, { path: 'src/b.ts', change: 'changed_back' }, { path: 'src/new.ts', change: 'deleted' }];
    const { transcript, user } = await openTask([
      event(1, 'harness.message', { text: 'and the docs', origin: 'user', restored: { from: ['before turn 4'], files, total: 3 } }),
      event(2, 'harness.message', { text: 'The session was interrupted. Continue where you left off.', origin: 'harness', restored: { from: ['before turn 4'], files: files.slice(2), total: 1200 } }),
    ]);
    const line = await transcript.findByText('แจ้ง coder: ย้อน 3 ไฟล์');
    expect(transcript.getByText('and the docs').nextElementSibling).toBe(line.closest('details'));
    expect(transcript.getByText('src/a.ts')).not.toBeVisible();
    await user.click(line);
    expect(transcript.getByText('src/a.ts')).toBeVisible();
    expect(within(line.closest('details')!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['เอากลับมา src/a.ts', 'เปลี่ยนกลับ src/b.ts', 'ลบ src/new.ts']);
    // Under a message of the harness too, and the files past the limit are a number.
    const second = transcript.getByText('แจ้ง coder: ย้อน 1,200 ไฟล์');
    await user.click(second);
    expect(within(second.closest('details')!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['ลบ src/new.ts', 'และอีก 1,199 ไฟล์']);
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

  it('a Plan delta card holds no call and does not take Resume away: spawn_worker has answered', async () => {
    const card = {
      id: 'a1', taskId: 't1', sessionId: 's1', createdAt: 0, kind: 'plan_delta' as const,
      request: {
        toolUseId: 'c', key: 'w3', agent: 'coder', model: 'claude-sonnet-5-5', modelLabel: 'Sonnet 5.5', effort: 'low' as const, provider: 'anthropic' as const,
        budgetUsd: 0.4, brief: 'Add the tests.', planned: false, autoAccept: false, waitsFor: [], warnings: [],
      },
    };
    const history = [event(1, 'assistant', assistant('m1', toolBlock('c', 'mcp__harness__spawn_worker', { key: 'w3', agent: 'coder', brief: 'Add the tests.' })))];
    const { transcript, user } = await openTask(history, { 'GET /tasks/t1': taskDetail({ status: 'interrupted' }, { pendingApprovals: [card] }) });
    const call = await transcript.findByRole('button', { name: /w3/ });
    expect(call.querySelector('[data-lamp]')).toBeNull();
    expect(call).not.toHaveTextContent('รอคุณ');
    const details = await openDetails(user);
    expect(details.getByRole('button', { name: 'ทำต่อ' })).toBeInTheDocument();
  });
});

const openDetails = async (user: Awaited<ReturnType<typeof openTask>>['user']) => {
  await user.click(screen.getByRole('button', { name: 'รายละเอียดของ main' }));
  return within(await screen.findByRole('dialog', { name: 'รายละเอียดของ main' }));
};

describe('the rail', () => {
  it('follows app live, also when only its line changed, and reads the same after a reload', async () => {
    let task: TaskListItem = {
      id: 't1', title: 'แก้ README', status: 'running', createdAt: 0, workspaceName: 'demo', plannerState: 'approved',
      line: { kind: 'working', count: 1 }, finishedAt: 0, costUsd: 0, budgetCapUsd: 2,
    };
    const { unmount } = await openTask([], { 'GET /tasks': () => ({ tasks: [task] }) });
    const row = () => within(screen.getByRole('navigation', { name: 'งาน' })).findByRole('link', { name: /แก้ README/ });
    const says = async (text: string, lamp: string) => {
      await waitFor(async () => expect(await row()).toHaveTextContent(text));
      expect((await row()).querySelector('[data-lamp]')).toHaveAttribute('data-lamp', lamp);
    };
    await says('ทำงานอยู่ 1 session', 'run');
    task = { ...task, line: { kind: 'held', keys: ['D', 'E'] } };
    FakeSocket.last.connect();
    FakeSocket.last.send({ type: 'task.updated', taskId: 't1' });
    await says('ยังไม่เริ่ม D, E', 'hold');
    unmount();
    renderApp('/tasks/t1');
    await screen.findByRole('navigation', { name: 'งาน' });
    await says('ยังไม่เริ่ม D, E', 'hold');
  });
});

it('a new list of models names the version of a session at once', async () => {
  let name = 'Sonnet 5.5';
  await openTask([], { 'GET /models': () => modelsResponse({ [session().model]: name }) });
  const strip = await screen.findByRole('group', { name: /สถานะของ main/ });
  await waitFor(() => expect(strip).toHaveTextContent('Sonnet 5.5'));
  name = 'Sonnet 9';
  FakeSocket.last.connect();
  await waitFor(() => expect(strip).toHaveTextContent('Sonnet'));
  FakeSocket.last.send({ type: 'models.updated' });
  await waitFor(() => expect(strip).toHaveTextContent('Sonnet 9'));
});

describe('a call that the harness refused', () => {
  it('has no red lamp, says why, and opens to the reason without the words about a hook', async () => {
    const refusal = outsideRefusal('/workspaces/demo');
    const { transcript, user } = await openTask([
      event(1, 'assistant', assistant('m1', toolBlock('a', 'Read', { file_path: '/workspaces/other/a.txt' }))),
      event(2, 'user', toolResult('a', `PreToolUse:Read hook error: ${refusal}`, true)),
      event(3, 'assistant', assistant('m2', toolBlock('b', 'Bash', { command: 'false' }))),
      event(4, 'user', toolResult('b', 'Exit code 1', true)),
    ]);
    const row = await transcript.findByRole('button', { name: /Read/ });
    expect(row).toHaveTextContent('ถูกปฏิเสธ: อยู่นอก workspace');
    expect(row).not.toHaveTextContent(/ผิดพลาด|hook/);
    expect(row.querySelector('.lamp')).toBeNull();
    const failed = transcript.getByRole('button', { name: /Bash/ });
    expect(failed).toHaveTextContent('ผิดพลาด');
    expect(failed.querySelector('.lamp')).not.toBeNull();
    await user.click(row);
    expect(transcript.getByText(refusal)).toBeInTheDocument();
    expect(transcript.queryByText(/hook error/)).not.toBeInTheDocument();
  });
});

describe('what a session is doing', () => {
  const init = event(1, 'system', { type: 'system', subtype: 'init', cwd: '/w', permissionMode: 'default', tools: ['Read', 'Bash'] });
  const tests: [string, object] = ['Bash', { command: 'pnpm test --run', description: 'Run the tests' }];
  const mainNode = () => screen.getByRole('button', { name: /^main coder/ });

  it("puts a call's description first and its command after it; other calls keep their row", async () => {
    const { transcript, user } = await openTask([init, ...answered(2, tests, ['Read', { file_path: '/w/src/a.ts' }])]);
    const row = await transcript.findByRole('button', { name: /Run the tests/ });
    expect(row).toHaveTextContent(/^BashRun the testspnpm test --run$/);
    expect(within(row).getByText('Run the tests').tagName).toBe('SPAN');
    expect(within(row).getByText('pnpm test --run').tagName).toBe('CODE');
    const read = transcript.getByRole('button', { name: /src\/a\.ts/ });
    expect(within(read).getByText('src/a.ts')).toHaveClass('text-ink');
    await user.click(row);
    expect(transcript.getAllByText('pnpm test --run').map((e) => e.tagName)).toEqual(['CODE', 'PRE']);
  });

  it('folds thinking into a muted row among the calls, and opens it', async () => {
    const thought = '**Checking the tests**\n\nThey fail in `auth.ts`, so that comes first.';
    const { transcript, user } = await openTask([init, event(2, 'assistant', assistant('m1', thinkingBlock(thought))), ...answered(3, tests)]);
    const row = await transcript.findByRole('button', { name: /^คิด ?Checking the tests$/ });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(row).toHaveClass('text-muted');
    expect(transcript.queryByText(/so that comes first/)).not.toBeInTheDocument();
    expect(within(transcript.getByRole('list', { name: 'ขั้นตอนที่ทำ' })).getAllByRole('listitem')).toHaveLength(2);
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(transcript.getByText(/so that comes first/)).toBeInTheDocument();
  });

  it('shows thinking while it is written, when it has text', async () => {
    const { transcript } = await openTask([init]);
    const ws = FakeSocket.last;
    ws.connect();
    ws.delta({ type: 'message_start', message: { id: 'm1' } });
    ws.delta({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    expect(await transcript.findByText('กำลังคิด…')).toBeInTheDocument();
    expect(transcript.queryByRole('button', { name: /กำลังคิด/ })).not.toBeInTheDocument();
    ws.delta({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'The tests come first.' } });
    expect(await transcript.findByRole('button', { name: /^กำลังคิด… ?The tests come first\.$/ })).toBeInTheDocument();
    ws.event(event(2, 'assistant', assistant('m1', thinkingBlock('The tests come first.'))));
    expect(await transcript.findByRole('button', { name: /^คิด ?The tests come first\.$/ })).toBeInTheDocument();
    expect(transcript.queryByText('กำลังคิด…')).not.toBeInTheDocument();
  });

  it('shows the todo list as a checklist in the details, not as rows', async () => {
    const list = answered(2, created('1', 'Read the code'), created('2', 'Fix the bug', 'Fixing the bug'), created('3', 'Ship'), updated('1', { status: 'completed' }), updated('2', { status: 'in_progress' }));
    const { transcript, user } = await openTask([init, ...list, ...answered(12, tests)]);
    await transcript.findByRole('button', { name: /Run the tests/ });
    expect(transcript.getAllByRole('listitem')).toHaveLength(1);
    expect(transcript.queryByText(/Task(Create|Update)/)).not.toBeInTheDocument();
    const details = await openDetails(user);
    expect(details.getByText('เสร็จ 1 จาก 3')).toBeInTheDocument();
    const items = within(details.getByRole('list', { name: 'รายการที่ต้องทำ' })).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['เสร็จแล้ว: Read the code', 'กำลังทำ: Fixing the bug', 'ยังไม่เริ่ม: Ship']);
  });

  it('has no checklist for a session without one', async () => {
    const { transcript, user } = await openTask([init, ...answered(2, tests)]);
    await transcript.findByRole('button', { name: /Run the tests/ });
    expect((await openDetails(user)).queryByText('รายการที่ต้องทำ')).not.toBeInTheDocument();
  });

  it('says the latest activity under the transcript and in the session line, as it changes', async () => {
    const { transcript, fetches } = await openTask([init]);
    expect(await transcript.findByRole('status')).toHaveTextContent('main กำลังทำงาน');
    expect(mainNode()).toHaveTextContent('Sonnet 5.5, effort high');
    const ws = FakeSocket.last;
    ws.connect();
    const live = (...events: SessionEventDto[]) => events.forEach((e) => ws.event(e));
    live(...answered(2, tests));
    expect(transcript.getByRole('status')).toHaveTextContent(/^Run the tests$/);
    expect(mainNode()).toHaveTextContent(/^main coderRun the tests$/);
    live(...answered(4, ['Read', { file_path: '/w/src/a.ts' }]));
    expect(transcript.getByRole('status')).toHaveTextContent(/^Read src\/a\.ts$/);
    live(...answered(6, created('1', 'Fix the bug', 'Fixing the bug'), updated('1', { status: 'in_progress' })));
    expect(transcript.getByRole('status')).toHaveTextContent(/^Fixing the bug$/);
    expect(mainNode()).toHaveTextContent('Fixing the bug');
    // One history for both.
    expect(fetches()).toEqual(['0']);
  });

  it('keeps the activity of a running session in the session line while another one is open', async () => {
    const worker = session({ id: 's2', parentId: 's1', role: 'worker', key: 'w1', agent: 'writer' });
    const stored = { s1: [init, ...answered(2, tests)], s2: [init, ...answered(2, ['Write', { file_path: '/w/README.md', content: 'x' }])] };
    const reads: string[] = [];
    const history = (id: 's1' | 's2') => (req: { path: string }) => {
      reads.push(id);
      const after = Number(new URLSearchParams(req.path.split('?')[1]).get('after'));
      return { events: stored[id].filter((e) => e.seq > after), hasMore: false };
    };
    const detail = taskDetail({}, { sessions: [session(), worker] });
    const { user, transcript } = await openTask([], { 'GET /tasks/t1': () => detail, 'GET /sessions/s1/events': history('s1'), 'GET /sessions/s2/events': history('s2') });
    const workerNode = () => screen.getByRole('button', { name: /^w1 writer/ });
    await waitFor(() => expect(workerNode()).toHaveTextContent('Write README.md'));
    expect(mainNode()).toHaveTextContent('Run the tests');
    await user.click(workerNode());
    expect(await transcript.findByRole('button', { name: /README\.md/ })).toBeInTheDocument();
    // Only the open session's line and box are above the composer.
    expect(screen.getAllByRole('group', { name: /^สถานะของ/ }).map((e) => e.getAttribute('aria-label'))).toEqual(['สถานะของ w1']);
    expect(screen.getByRole('textbox')).toHaveAccessibleName(/ส่งถึง w1/);
    FakeSocket.last.connect();
    FakeSocket.last.event(event(4, 'assistant', assistant('m9', toolBlock('z', 'Bash', { command: 'git diff', description: 'Check the change' }))));
    await waitFor(() => expect(mainNode()).toHaveTextContent('Check the change'));
    await user.click(mainNode());
    expect(await transcript.findByRole('button', { name: /Run the tests/ })).toBeInTheDocument();
    // Changing the session on screen reads nothing again.
    expect(reads.sort()).toEqual(['s1', 's2']);
  });

  it('a session that waits or is done says so instead', async () => {
    let status: 'waiting' | 'idle' = 'waiting';
    const { transcript, refresh } = await openTask([init, ...answered(2, tests)], { 'GET /tasks/t1': () => taskDetail({ status }) });
    await transcript.findByRole('button', { name: /Run the tests/ });
    // The card that it waits at, as app says.
    expect(mainNode()).toHaveTextContent(/^main coderรอคุณอนุมัติ$/);
    expect(transcript.queryByRole('status')).not.toBeInTheDocument();
    status = 'idle';
    await refresh();
    await waitFor(() => expect(mainNode()).toHaveTextContent(/^main coderว่าง คุยต่อได้$/));
  });
});

describe('status strip', () => {
  const strip = () => screen.getByRole('group', { name: 'สถานะของ main' });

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

describe('auto-accept', () => {
  afterEach(() => vi.useRealTimers());
  const mainNode = () => screen.getByRole('button', { name: /^main coder/ });
  const init = (seq: number, permissionMode: string) => event(seq, 'system', { type: 'system', subtype: 'init', cwd: '/w', permissionMode, tools: ['Read'] });
  const toggle = () => screen.getByRole('switch', { name: 'อนุมัติอัตโนมัติ' });

  it('is turned on and off in the details; the session line and the details show the mode', async () => {
    const detail = { current: taskDetail() };
    const { user, calls } = await openTask([init(1, 'acceptEdits')], {
      'GET /tasks/t1': () => detail.current,
      'PUT /sessions/s1/auto-accept': ({ body }: { body: unknown }) => {
        const { enabled } = body as { enabled: boolean };
        detail.current = taskDetail({ autoAccept: enabled, permissionMode: enabled ? 'auto' : 'acceptEdits' });
        return { ok: true };
      },
    });
    expect(mainNode()).not.toHaveTextContent('อนุมัติอัตโนมัติ');
    const details = await openDetails(user);
    expect(details.getByText('acceptEdits')).toBeInTheDocument();
    expect(toggle()).not.toBeChecked();
    expect(toggle()).toHaveAccessibleDescription(/คำถามจาก agent และ budget ยังรอคุณ/);

    const clock = stopTheClock();
    await clock.user.click(toggle());
    expect(toggle()).toBeChecked();
    await clock.pass(CLICK_COOLDOWN_MS);
    // What the turn reported when it began is out of date.
    expect(details.getByText('auto')).toBeInTheDocument();
    expect(details.queryByText('acceptEdits')).not.toBeInTheDocument();
    expect(mainNode()).toHaveTextContent('อนุมัติอัตโนมัติ');

    await clock.user.click(toggle());
    await clock.pass(0);
    expect(details.getByText('acceptEdits')).toBeInTheDocument();
    expect(toggle()).not.toBeChecked();
    expect(mainNode()).not.toHaveTextContent('อนุมัติอัตโนมัติ');
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ enabled: true }, { enabled: false }]);
  });

  /** The task with its details open and the clock stopped; `answer` is what a change gets. */
  const openToggle = async (answer: () => unknown = () => ({ ok: true })) => {
    const detail = { current: taskDetail() };
    const { user, calls } = await openTask([], {
      'GET /tasks/t1': () => detail.current,
      'PUT /sessions/s1/auto-accept': async ({ body }: { body: unknown }) => {
        const out = await answer();
        detail.current = taskDetail({ autoAccept: (body as { enabled: boolean }).enabled });
        return out;
      },
    });
    await openDetails(user);
    return { ...stopTheClock(), sent: () => calls.filter((c) => c.method === 'PUT').map((c) => c.body) };
  };

  it('a click that the mouse registers twice changes it once: for 500 ms after a change, clicks and keys do nothing', async () => {
    const { user, pass, sent } = await openToggle();
    await user.dblClick(toggle());
    expect(toggle()).toBeChecked();
    // The answer is in, so only the time holds it now.
    await pass(CLICK_COOLDOWN_MS - 1);
    expect(sent()).toEqual([{ enabled: true }]);
    await user.click(toggle());
    toggle().focus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(toggle()).toBeChecked();
    expect(sent()).toEqual([{ enabled: true }]);

    await pass(1);
    await user.click(toggle());
    // At once, and not after a delay.
    expect(toggle()).not.toBeChecked();
    await pass(0);
    expect(sent()).toEqual([{ enabled: true }, { enabled: false }]);
  });

  it('while its request waits for app, clicks do nothing and the switch looks as it does at rest', async () => {
    let release!: () => void;
    const { user, pass, sent } = await openToggle(() => new Promise((resolve) => (release = () => resolve({ ok: true }))));
    const atRest = toggle().className;
    await user.click(toggle());
    await pass(10 * CLICK_COOLDOWN_MS);
    await user.click(toggle());
    expect(toggle()).toBeChecked();
    expect(toggle()).toBeEnabled();
    expect(toggle().className).toBe(atRest);
    expect(sent()).toEqual([{ enabled: true }]);

    release();
    await pass(0);
    await user.click(toggle());
    await pass(0);
    expect(sent()).toEqual([{ enabled: true }, { enabled: false }]);
  });

  it('a refusal says why, and the switch stays off', async () => {
    const { user } = await openTask([], { 'PUT /sessions/s1/auto-accept': () => errorResponse(409, 'auto_accept_refused', 'auto mode unavailable for this model') });
    const details = await openDetails(user);
    await user.click(toggle());
    expect(await details.findByRole('alert')).toHaveTextContent('เปิดอนุมัติอัตโนมัติให้ model นี้ไม่ได้');
    expect(toggle()).not.toBeChecked();
  });

  it('a session on Ollama has no toggle, and shows its own mode', async () => {
    const { user } = await openTask([], { 'GET /tasks/t1': taskDetail({ provider: 'ollama', model: 'ollama:qwen3:8b', effort: null, permissionMode: 'default' }) });
    const details = await openDetails(user);
    expect(details.getByText('default')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('plan mode shows as plan while the agent is in it', async () => {
    const status = (seq: number, permissionMode: string) => event(seq, 'system', { type: 'system', subtype: 'status', status: null, permissionMode });
    const { user } = await openTask([init(1, 'auto'), status(2, 'plan')], { 'GET /tasks/t1': taskDetail({ autoAccept: true, permissionMode: 'auto' }) });
    const details = await openDetails(user);
    expect(details.getByText('plan')).toBeInTheDocument();
    FakeSocket.last.event(status(3, 'auto'));
    expect(await details.findByText('auto')).toBeInTheDocument();
  });

  it('the transcript says when it changed, and why the harness turned it off', async () => {
    const { transcript } = await openTask([
      event(1, 'harness.auto_accept', { enabled: true, refused: null }),
      event(2, 'harness.auto_accept', { enabled: false, refused: null }),
      event(3, 'harness.auto_accept', { enabled: false, refused: 'auto mode unavailable for this model' }),
    ]);
    expect(await transcript.findByText(/เปิดอนุมัติอัตโนมัติ$/)).toBeInTheDocument();
    expect(transcript.getByText(/ ปิดอนุมัติอัตโนมัติ$/)).toBeInTheDocument();
    expect(transcript.getByText(/ปิดอนุมัติอัตโนมัติแล้ว เพราะ Claude Code ใช้กับ model นี้ไม่ได้/)).toBeInTheDocument();
  });
});

describe('a button that takes the place of the one that was clicked', () => {
  afterEach(() => vi.useRealTimers());

  /** A running session with its details open and the clock stopped. Stop interrupts it; `stopped` holds the answer back. */
  const openRunning = async (status: 'interrupted' | 'idle', stopped: () => unknown = () => ({ ok: true })) => {
    let now: 'running' | 'interrupted' | 'idle' = 'running';
    const stop = () => {
      now = status;
      return stopped();
    };
    const { user, calls } = await openTask([], {
      'GET /tasks/t1': () => taskDetail({ status: now }),
      'POST /tasks/t1/stop': stop,
      'POST /sessions/s1/interrupt': stop,
      'POST /tasks/t1/done': { ok: true },
      'POST /sessions/s1/resume': { ok: true },
    });
    await user.click(screen.getByRole('button', { name: 'รายละเอียดของ main' }));
    const details = within(await screen.findByRole('dialog'));
    return { ...stopTheClock(), details, posts: () => calls.filter((c) => c.method === 'POST').map((c) => c.path) };
  };

  /** Nothing the user does to `button` sends anything until the time is up, and it does not look held. */
  const isHeld = async (button: HTMLElement, { user, pass, posts }: Awaited<ReturnType<typeof openRunning>>) => {
    const before = posts();
    await user.click(button);
    await pass(CLICK_COOLDOWN_MS - 1);
    expect(button).toBeEnabled();
    await user.click(button);
    button.focus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await pass(0);
    expect(posts()).toEqual(before);
    const held = button.className;
    await pass(1);
    expect(button).toBeEnabled();
    expect(button.className).toBe(held);
  };

  it('ปิดงาน ignores clicks and keys for 500 ms after it took the place of หยุดงาน', async () => {
    const view = await openRunning('idle');
    const { user, pass, posts } = view;
    await user.click(screen.getByRole('button', { name: 'หยุดงาน' }));
    await pass(0);
    const close = screen.getByRole('button', { name: 'ปิดงาน' });
    await isHeld(close, view);
    await user.click(close);
    await pass(0);
    expect(posts()).toEqual(['/tasks/t1/stop', '/tasks/t1/done']);
  });

  it.each([
    ['ปิดงาน', 'หยุดงาน', 'idle'],
    ['ทำต่อ', 'หยุด session นี้', 'interrupted'],
  ] as const)('%s does not look disabled when it appears before the stop is answered', async (name, stop, status) => {
    let release!: () => void;
    const view = await openRunning(status, () => new Promise((resolve) => (release = () => resolve({ ok: true }))));
    await view.user.click(screen.getByRole('button', { name: stop }));
    // The connection comes back, so the page reads the task before the answer is in.
    FakeSocket.last.connect();
    FakeSocket.last.drop();
    await view.pass(1000);
    FakeSocket.last.connect();
    await view.pass(0);
    const buttons = name === 'ทำต่อ' ? view.details : screen;
    await isHeld(buttons.getByRole('button', { name }), view);
    expect(view.posts()).toHaveLength(1);
    release();
    await view.pass(0);
    expect(view.posts()).toHaveLength(1);
  });

  it('ทำต่อ in the details ignores them after it took the place of หยุด session นี้', async () => {
    const view = await openRunning('interrupted');
    const { user, pass, posts, details } = view;
    await user.click(details.getByRole('button', { name: 'หยุด session นี้' }));
    await pass(0);
    const resume = details.getByRole('button', { name: 'ทำต่อ' });
    await isHeld(resume, view);
    await user.click(resume);
    await pass(0);
    expect(posts()).toEqual(['/sessions/s1/interrupt', '/sessions/s1/resume']);
  });

  it('so does ทำต่อ on the card of the stopped session, also with Ctrl+Enter', async () => {
    const view = await openRunning('interrupted');
    const { user, pass, posts } = view;
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'หยุดงาน' }));
    await pass(0);
    const card = screen.getByRole('article', { name: /หยุดอยู่/ });
    card.focus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    await isHeld(within(card).getByRole('button', { name: 'ทำต่อ' }), view);
    await user.keyboard('{Control>}{Enter}{/Control}');
    await pass(0);
    expect(posts()).toEqual(['/tasks/t1/stop', '/sessions/s1/resume']);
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
    const close = await screen.findByRole('button', { name: 'ปิดงาน' });
    await untilItTakesClicks();
    await user.click(close);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/sessions/s1/interrupt', '/tasks/t1/stop', '/tasks/t1/done']));
  });
});

describe('the undo screen', () => {
  it('reads the times and the files again when a session begins or ends a turn', async () => {
    let busy: object[] = [{ id: 's1', role: 'main', key: 'main', taskId: 't1', taskTitle: 'แก้ README' }];
    const id = '1766150000001';
    const snapshot = { id, takenAt: Number(id), sessionId: null, session: null, message: null, restore: null, files: 1, skipped: [], skippedCount: 0, next: { first: 'a.ts', deleted: 1, changed: 0, added: 0 }, differs: 1 };
    signedInApi({
      'GET /workspaces/demo/snapshots': () => ({ snapshots: [snapshot], busy }),
      [`GET /workspaces/demo/snapshots/${id}`]: () => ({ changes: [{ path: busy.length > 0 ? 'a.ts' : 'b.ts', change: 'deleted' }], total: { deleted: 1, changed: 0, added: 0 } }),
    });
    renderApp('/workspaces/demo/undo');
    expect(await screen.findByText('a.ts')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ย้อน 1 ไฟล์' })).toBeDisabled();
    busy = [];
    FakeSocket.last.send({ type: 'session.updated', taskId: 't1', sessionId: 's1' });
    expect(await screen.findByText('b.ts')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ย้อน 1 ไฟล์' })).toBeEnabled();
  });
});

describe('a message that the session does not have yet', () => {
  afterEach(() => vi.useRealTimers());
  const ask = (seq: number, text: string, unsent?: true) => event(seq, 'harness.message', { text, origin: 'user', ...(unsent && { unsent }) });
  const mark = (transcript: ReturnType<typeof within>) => transcript.queryByText('รอส่ง');

  it('in the queue it says รอส่ง next to its time once it has waited a second, until the runner takes it', async () => {
    const { transcript } = await openTask([said(1, 'Hi')]);
    expect(await transcript.findByText('Hi')).toBeInTheDocument();
    FakeSocket.last.connect();
    const { pass } = stopTheClock();
    FakeSocket.last.event(ask(2, 'and the docs', true));
    expect(transcript.getByText('and the docs')).toBeInTheDocument();
    await pass(UNSENT_AFTER_MS - 1);
    expect(mark(transcript)).toBeNull();
    await pass(1);
    expect(mark(transcript)!.parentElement).toHaveTextContent(/^คุณ \d\d:\d\dรอส่ง$/u);
    // App tells of the change with the same seq.
    FakeSocket.last.event(ask(2, 'and the docs'));
    expect(mark(transcript)).toBeNull();
    expect(transcript.getAllByText('and the docs')).toHaveLength(1);
  });

  it('one that goes out at once never shows it', async () => {
    const { transcript } = await openTask([said(1, 'Hi')]);
    expect(await transcript.findByText('Hi')).toBeInTheDocument();
    FakeSocket.last.connect();
    const { pass } = stopTheClock();
    FakeSocket.last.event(ask(2, 'and the docs', true));
    expect(mark(transcript)).toBeNull();
    await pass(300);
    expect(mark(transcript)).toBeNull();
    FakeSocket.last.event(ask(2, 'and the docs'));
    await pass(5 * UNSENT_AFTER_MS);
    expect(transcript.getByText('and the docs')).toBeInTheDocument();
    expect(mark(transcript)).toBeNull();
  });

  it('after a reload one that still waits says so at once, and loses it live', async () => {
    const { transcript } = await openTask([said(1, 'Hi'), ask(2, 'and the docs', true)]);
    expect(await transcript.findByText('and the docs')).toBeInTheDocument();
    expect(mark(transcript)).toBeInTheDocument();
    FakeSocket.last.connect();
    FakeSocket.last.event(ask(2, 'and the docs'));
    expect(mark(transcript)).toBeNull();
  });

  it('a second tab that reads the transcript while the message goes out ends without it', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // What app had stored when this tab asked.
    const stored = [said(1, 'Hi'), ask(2, 'and the docs', true)];
    const { transcript } = await openTask([], {
      'GET /sessions/s1/events': async (req: { path: string }) => {
        await gate;
        const after = Number(new URLSearchParams(req.path.split('?')[1]).get('after'));
        return { events: stored.filter((e) => e.seq > after), hasMore: false };
      },
    });
    FakeSocket.last.connect();
    FakeSocket.last.event(ask(2, 'and the docs'));
    release();
    expect(await transcript.findByText('and the docs')).toBeInTheDocument();
    expect(mark(transcript)).toBeNull();
  });

  it("main's says so too; app's own lines and the mail of workers never do", async () => {
    const { transcript } = await openTask([
      event(1, 'harness.message', { text: 'Write the README.', origin: 'plan', planVersion: 1, unsent: true }),
      event(2, 'harness.message', { text: 'Read the code.', origin: 'main', type: 'brief', unsent: true }),
      event(3, 'harness.message', { text: 'Budget raised to $2.00. Continue.', origin: 'harness', unsent: true }),
      event(4, 'harness.message', { text: 'w1 is done.', origin: 'worker', from: [{ type: 'report', key: 'w1', status: 'done' }], unsent: true }),
    ]);
    expect(await transcript.findByText('w1 is done.')).toBeInTheDocument();
    expect(transcript.getAllByText('รอส่ง').map((one) => one.parentElement?.querySelector('strong')?.textContent)).toEqual(['prompt จากแผน v1', 'brief จาก main']);
  });
});
