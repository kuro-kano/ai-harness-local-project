import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Plan, PlanQuestion, PlanVersionDto, PlanWorker, SavePlanEditsRequest } from '@harness/shared';
import { CLICK_COOLDOWN_MS } from '@/lib/cooldown.ts';
import { formatTime, modelLabelFrom } from '@/lib/format.ts';
import { mostlyCached, planChanges as changesWith, questionText, textDiff, versionText } from '@/lib/plan-history.ts';
import { taskDetail } from './events.ts';
import { composer, openTask, plannerNode, planning, setUpPlanning, version } from './planning.ts';
import { modelsResponse, stopTheClock, untilItTakesClicks } from './utils.tsx';

/** The list of versions in the Planner's ⋯, and an older version next to the current one (DESIGN.md "ประวัติแผน"). */

setUpPlanning();

const base = version().plan;
const plan = (overrides: Partial<Plan> = {}, main: Partial<Plan['main']> = {}): Plan => ({ ...base, ...overrides, main: { ...base.main, ...main } });
const worker = (key: string, overrides: Partial<PlanWorker> = {}): PlanWorker => ({
  key,
  agent: 'researcher',
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  budget_usd: 0.4,
  brief: `Brief of ${key}.`,
  depends_on: [],
  run: 'auto',
  ...overrides,
});
const question = (overrides: Partial<PlanQuestion> = {}): PlanQuestion => ({
  header: 'ขอบเขต',
  question: 'แก้ไฟล์ไหนบ้าง',
  multi_select: false,
  options: [
    { label: 'README', description: 'เร็วกว่า' },
    { label: 'ทั้งหมด', description: '' },
  ],
  assumed: 'README',
  ...overrides,
});
const numbered = (count: number, changed: Record<number, string> = {}) => Array.from({ length: count }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join('\n');

const planChanges = (before: Plan, after: Plan) => changesWith(before, after, modelLabelFrom(modelsResponse().labels));

describe('what a version says', () => {
  it('is about the first sentence of its summary, or its title without one', () => {
    const said = (summary_th: string, edited: Plan | null = null) => versionText({ plan: plan({ summary_th }), edited });
    expect(said('แก้ README. จากนั้นสรุปให้คุณ')).toBe('แก้ README.');
    expect(said('แก้ README ตาม v1.5\nจากนั้นสรุป')).toBe('แก้ README ตาม v1.5');
    expect(said('1. แก้ README\n2. สรุป')).toBe('แก้ README');
    expect(said(' ')).toBe('ปรับ README ให้อ่านง่าย');
    expect(said('', plan({ summary_th: '', title: 'ชื่อที่แก้แล้ว' }))).toBe('ชื่อที่แก้แล้ว');
  });

  it('came mostly from the cache above half, not at half', () => {
    expect([null, 0, 0.5, 0.51, 1].map(mostlyCached)).toEqual([false, false, false, true, true]);
  });

  it('a question in one line has its options and what the plan assumes', () => {
    expect(questionText(question())).toBe('แก้ไฟล์ไหนบ้าง (README: เร็วกว่า / ทั้งหมด · ถ้าไม่ตอบใช้ README)');
    expect(questionText(question({ multi_select: true, assumed: 'อื่นๆ' }))).toBe('แก้ไฟล์ไหนบ้าง (README: เร็วกว่า / ทั้งหมด · เลือกได้หลายข้อ)');
    expect(questionText(question({ options: [], assumed: '' }))).toBe('แก้ไฟล์ไหนบ้าง');
  });
});

describe('the line diff of a prompt', () => {
  const shown = (before: string, after: string) => textDiff(before, after).lines.map(({ type, text }) => `${{ add: '+', del: '-', context: ' ', hunk: '' }[type]}${text}`);

  it('keeps three unchanged lines around a change, and needs no header for one hunk', () => {
    expect(shown(numbered(20), numbered(20, { 10: 'ten' }))).toEqual([' line 7', ' line 8', ' line 9', '-line 10', '+ten', ' line 11', ' line 12', ' line 13']);
    expect(textDiff('a', 'b').isNew).toBe(false);
  });

  it('several hunks have headers with the lines they start at', () => {
    const lines = shown(numbered(30), numbered(30, { 5: 'five\nand a half', 20: 'twenty' }));
    expect(lines.filter((l) => l.startsWith('@@'))).toEqual(['@@ -2,7 +2,8 @@', '@@ -17,7 +18,7 @@']);
    expect(lines).toContain('+and a half');
    expect(lines).not.toContain(' line 12');
    // Changes that share their unchanged lines are one hunk.
    expect(shown(numbered(30), numbered(30, { 5: 'five', 11: 'eleven' })).filter((l) => l.startsWith('@@'))).toEqual([]);
  });

  it('a text that was not there is a new one', () => {
    expect(textDiff('', 'one\ntwo')).toEqual({ isNew: true, lines: [{ type: 'add', text: 'one' }, { type: 'add', text: 'two' }] });
  });
});

describe('the changes between two plans', () => {
  const words = (before: Plan, after: Plan) => planChanges(before, after).map(({ label, values }) => [label, values?.before, values?.after]);

  it('names every field in Thai, with its value as the card shows it', () => {
    const before = plan({ mode: 'orchestrated', workers: [worker('w.1')], assumptions: ['README อยู่ที่ root'] });
    const after = plan(
      { title: 'ปรับ docs', summary_th: 'สั้นลง', mode: 'single', workers: [worker('w.1', { run: 'manual', depends_on: ['w2'], budget_usd: 0.255 })], questions: [question()], assumptions: [] },
      { agent: 'coder', model: 'claude-opus-5-5', effort: 'high', budget_usd: 2 },
    );
    expect(words(before, after)).toEqual([
      ['ชื่องาน', 'ปรับ README ให้อ่านง่าย', 'ปรับ docs'],
      ['สรุป', 'writer แก้ README ทีละหัวข้อแล้วสรุปให้คุณ', 'สั้นลง'],
      ['รูปแบบ', 'main กับ workers', 'main ตัวเดียว'],
      ['Agent ของ main', 'writer', 'coder'],
      ['Model ของ main', 'Sonnet 5.5', 'Opus 5.5'],
      ['Effort ของ main', 'medium', 'high'],
      ['Budget ของ main', '$1.50', '$2.00'],
      ['Budget ของ w.1', '$0.40', '$0.255'],
      ['ลำดับของ w.1', 'ไม่รอใคร', 'หลัง w2 ส่ง report'],
      ['การเริ่มของ w.1', 'เริ่มเอง', 'รอฉันกด'],
      ['คำถามของ Planner', '', 'แก้ไฟล์ไหนบ้าง (README: เร็วกว่า / ทั้งหมด · ถ้าไม่ตอบใช้ README)'],
      ['สมมติฐาน', 'README อยู่ที่ root', ''],
    ]);
  });

  it('a prompt and a brief come as lines; a session that only one plan has, as its values and its whole brief', () => {
    const before = plan({ workers: [worker('w1'), worker('w2', { model: 'ollama:qwen3:8b' })] }, { prompt: 'Read it.\nFix it.' });
    const after = plan({ workers: [worker('w1', { brief: 'Shorter.' }), worker('w3', { depends_on: ['w1'] })] }, { prompt: 'Read it.\nRewrite it.' });
    expect(planChanges(before, after)).toEqual([
      { path: 'main.prompt', label: 'prompt ของ main', values: null, diff: textDiff('Read it.\nFix it.', 'Read it.\nRewrite it.') },
      { path: 'workers.w1.brief', label: 'brief ของ w1', values: null, diff: textDiff('Brief of w1.', 'Shorter.') },
      {
        path: 'workers.w3',
        label: 'เพิ่ม w3',
        values: { before: '', after: 'researcher · Sonnet 5.5 · medium · $0.40 · เริ่มเอง · หลัง w1 ส่ง report' },
        diff: { isNew: true, lines: [{ type: 'add', text: 'Brief of w3.' }] },
      },
      {
        path: 'workers.w2',
        label: 'ตัด w2 ออก',
        // No effort on Ollama.
        values: { before: 'researcher · qwen3:8b · $0.40 · เริ่มเอง', after: '' },
        diff: { isNew: false, lines: [{ type: 'del', text: 'Brief of w2.' }] },
      },
    ]);
  });

  it('leaves out what the page cannot show: the header of a question, the line end after a prompt', () => {
    expect(planChanges(plan({ questions: [question()] }), plan({ questions: [question({ header: 'ไฟล์' })] }))).toEqual([]);
    expect(planChanges(plan({}, { prompt: 'Fix it.' }), plan({}, { prompt: 'Fix it.\n' }))).toEqual([]);
  });
});

// --- the page -------------------------------------------------------------------

const at = (minute: number) => new Date(2026, 11, 11, 14, minute).getTime();
const OLD_PROMPT = 'Read README.md.\nRewrite it.\nKeep every command working.';
const v1 = (more: Partial<PlanVersionDto> = {}) =>
  version({
    id: 'p1',
    version: 1,
    status: 'superseded',
    createdAt: at(33),
    plan: plan({ title: 'ปรับ README', summary_th: 'ร่างแรก ใช้ writer ตัวเดียว. จบใน 1 ครั้ง', questions: [question()], assumptions: ['README อยู่ที่ root'] }, { prompt: OLD_PROMPT }),
    costUsd: 0.17,
    cacheHitRate: 0.5,
    ...more,
  });
const v2 = (more: Partial<PlanVersionDto> = {}) =>
  version({
    id: 'p2',
    version: 2,
    createdAt: at(35),
    plan: plan({ title: 'ปรับ README', summary_th: 'เพิ่มการตรวจลิงก์ตามที่คุณขอ' }, { prompt: OLD_PROMPT.replace('Rewrite it.', 'Rewrite it and check the links.'), budget_usd: 2 }),
    costUsd: 0.07,
    cacheHitRate: 0.83,
    ...more,
  });
const twoVersions = (planner: Parameters<typeof planning>[0] = {}, plans = [v2(), v1()]) => planning({ state: 'waiting', startedAt: null, ...planner }, plans);
const P2_ROUTES = {
  'POST /plans/p2/approve': { sessionId: 's1' },
  'PUT /plans/p2/edits': ({ body }: { body: unknown }) => ({ ...(body as SavePlanEditsRequest), warnings: [] }),
};

const more = () => screen.findByRole('button', { name: 'รายละเอียดของ Planner' });
const list = () => within(screen.getByRole('list', { name: 'ประวัติแผน' }));
const oldPlan = () => screen.findByRole('article', { name: 'แผน v1 อ่านอย่างเดียว' });
const planCard = () => screen.findByRole('article', { name: 'แผนรอยืนยัน' });
const back = () => screen.getByRole('button', { name: 'กลับไปที่ v2' });

/** Opens ⋯ and picks a version there. */
async function pick(user: { click: (element: Element) => Promise<void> }, name: RegExp) {
  await user.click(screen.getByRole('button', { name: 'รายละเอียดของ Planner' }));
  await user.click(list().getByRole('button', { name }));
}

describe('the versions in ⋯', () => {
  it('newest first: time, cost, the cache mark above half and what each is about; only the older one is a button', async () => {
    const { user } = openTask(twoVersions());
    await user.click(await more());
    const [second, first] = list().getAllByRole('listitem');
    expect(second).toHaveTextContent(/^v2เพิ่มการตรวจลิงก์ตามที่คุณขอ.*\$0\.07 · ส่วนใหญ่อ่านจาก cache$/);
    expect(second).toHaveTextContent(formatTime(at(35)));
    expect(within(second!).getByText('ส่วนใหญ่อ่านจาก cache')).toHaveAttribute('title', 'อ่านจาก cache 83%');
    expect(second).toHaveAttribute('aria-current', 'true');
    expect(within(second!).queryByRole('button')).not.toBeInTheDocument();

    // Exactly half from the cache is not most of it.
    expect(first).toHaveTextContent(/^v1ร่างแรก ใช้ writer ตัวเดียว\..*\$0\.17 · กดเพื่อเทียบ diff กับ v2$/);
    expect(first).toHaveTextContent(formatTime(at(33)));
    expect(first).not.toHaveAttribute('aria-current');
    expect(list().getAllByRole('button')).toHaveLength(1);
  });

  it('no list without a plan; no cost for a version without a draft', async () => {
    const { user, detail, refresh } = openTask(planning());
    await user.click(await more());
    expect(screen.getByRole('dialog', { name: 'รายละเอียดของ Planner' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'ประวัติแผน' })).not.toBeInTheDocument();
    detail.current = twoVersions({}, [v1({ status: 'proposed', costUsd: null, cacheHitRate: null })]);
    await refresh();
    expect((await screen.findByRole('list', { name: 'ประวัติแผน' })).textContent).not.toMatch(/\$|cache/);
  });

  it('Esc gives the focus back to ⋯', async () => {
    const { user } = openTask(twoVersions());
    await user.click(await more());
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(async () => expect(await more()).toHaveFocus());
  });
});

describe('an older version', () => {
  it('takes the place of the card and the focus: what v2 changed, then the whole old plan, read-only', async () => {
    const { user, writes } = openTask(twoVersions());
    await planCard();
    await pick(user, /^v1/);
    const card = await oldPlan();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('article', { name: 'แผนรอยืนยัน' })).not.toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(card).toHaveFocus();

    const changes = within(within(card).getByRole('region', { name: 'เปลี่ยนจาก v1 เป็น v2' }));
    expect(changes.getByText('5 จุด')).toBeInTheDocument();
    const [summary, budget, prompt, questions, assumptions] = changes.getAllByRole('listitem');
    expect(summary).toHaveTextContent('สรุปร่างแรก ใช้ writer ตัวเดียว. จบใน 1 ครั้ง →เปลี่ยนเป็น เพิ่มการตรวจลิงก์ตามที่คุณขอ');
    expect(budget).toHaveTextContent('Budget ของ main$1.50 →เปลี่ยนเป็น $2.00');
    expect(questions).toHaveTextContent(/^คำถามของ Plannerv1แก้ไฟล์ไหนบ้าง .*v2ไม่มี$/);
    expect(assumptions).toHaveTextContent('→เปลี่ยนเป็น ไม่มี');

    // Drawn like the diff of a file, with lines that wrap.
    expect(prompt).toHaveTextContent('prompt ของ main+1 −1');
    const line = (type: string) => [...prompt!.querySelectorAll(`[data-line="${type}"]`)];
    expect(line('del').map((l) => l.textContent)).toEqual(['-Rewrite it.\n']);
    expect(line('add').map((l) => l.textContent)).toEqual(['+Rewrite it and check the links.\n']);
    expect(line('add')[0]).toHaveClass('bg-diff-add-bg');
    expect(line('context')).toHaveLength(2);
    expect(prompt!.querySelector('pre')).toHaveClass('whitespace-pre-wrap');

    const whole = within(within(card).getByRole('region', { name: 'แผน v1 ทั้งหมด' }));
    expect(whole.getByText('ร่างแรก ใช้ writer ตัวเดียว. จบใน 1 ครั้ง')).toBeInTheDocument();
    const table = whole.getByRole('table', { name: 'Session ตามแผน v1' });
    const [, main] = within(table).getAllByRole('row');
    expect(main).toHaveTextContent('mainwriterSonnet 5.5medium$1.50ทันที');
    // For the hidden text of an Ollama row, as on the Plan card.
    expect(table.parentElement).toHaveClass('relative', 'overflow-x-auto');
    expect(whole.getByText('Planner ถาม: แก้ไฟล์ไหนบ้าง (README: เร็วกว่า / ทั้งหมด · ถ้าไม่ตอบใช้ README)')).toBeInTheDocument();
    expect(whole.getByText('Planner สมมติว่า README อยู่ที่ root')).toBeInTheDocument();
    expect(within(card).getByText(/^ร่างเมื่อ .*budget รวม \$1\.50$/)).toHaveTextContent(formatTime(at(33)));

    // Nothing to edit or confirm: the prompt opens to be read, and the only other button goes back.
    await untilItTakesClicks();
    await user.click(whole.getByRole('button', { name: /^ดู prompt ของ main/ }));
    const text = whole.getByRole('textbox', { name: 'prompt ของ main' });
    expect(text).toHaveValue(OLD_PROMPT);
    expect(text).toHaveAttribute('readonly');
    await user.type(text, 'more');
    expect(text).toHaveValue(OLD_PROMPT);
    expect(whole.queryByText(/แก้ได้ในที่/)).not.toBeInTheDocument();
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['กลับไปที่ v2', expect.stringMatching(/^ซ่อน prompt ของ main/)]);
    for (const role of ['combobox', 'switch']) expect(within(card).queryByRole(role)).not.toBeInTheDocument();
    act(() => card.focus());
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(writes()).toEqual([]);
  });

  it('compares what the cards showed: both with their edits; says so', async () => {
    const { user } = openTask(
      twoVersions({}, [v2({ edited: plan({ title: 'ปรับ README', summary_th: 'เพิ่มการตรวจลิงก์ตามที่คุณขอ' }, { budget_usd: 1.8 }) }), v1({ edited: { ...v2().plan, main: { ...v2().plan.main, prompt: base.main.prompt, budget_usd: 1.2 } } })]),
    );
    await planCard();
    await pick(user, /^v1/);
    const card = within(await oldPlan());
    const changes = within(card.getByRole('region', { name: 'เปลี่ยนจาก v1 เป็น v2' })).getAllByRole('listitem');
    expect(changes.map((c) => c.textContent)).toEqual(['Budget ของ main$1.20 →เปลี่ยนเป็น $1.80']);
    expect(card.getByText(/v1 และ v2 รวมที่แก้ในการ์ดแล้ว/)).toHaveTextContent('budget รวม $1.20');
  });

  it('two versions that say the same are called the same', async () => {
    const { user } = openTask(twoVersions({}, [v2(), v1({ plan: v2().plan })]));
    await planCard();
    await pick(user, /^v1/);
    expect(within(await oldPlan()).getByText('v1 กับ v2 เหมือนกัน')).toBeInTheDocument();
  });

  it('the way back, by its button or the list, shows the card with the edits made before', async () => {
    const { user, writes } = openTask(twoVersions(), P2_ROUTES);
    const title = within(await planCard()).getByRole('textbox', { name: 'ชื่องาน' });
    await user.type(title, ' ใหม่');
    await pick(user, /^v1/);
    await oldPlan();
    // The current plan has the edit too, once it is saved.
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(await screen.findByText('ปรับ README ใหม่')).toBeInTheDocument();
    await untilItTakesClicks();
    await user.click(back());
    expect(within(await planCard()).getByRole('textbox', { name: 'ชื่องาน' })).toHaveValue('ปรับ README ใหม่');

    await untilItTakesClicks();
    await pick(user, /^v1/);
    await oldPlan();
    await user.click(await more());
    // Now v1 is the one shown, and v2 the way back.
    expect(list().getAllByRole('listitem').map((li) => li.getAttribute('aria-current'))).toEqual([null, 'true']);
    expect(list().getByRole('button')).toHaveTextContent(/^v2.*กดเพื่อกลับไปแผนนี้$/);
    await user.click(list().getByRole('button', { name: /^v2/ }));
    expect(await planCard()).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a page scrolled past its top goes there; one that shows it stays', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    try {
      const { user } = openTask(twoVersions({}, [v2({ id: 'p3', version: 3 }), v2({ status: 'superseded' }), v1()]));
      await planCard();
      await pick(user, /^v1/);
      await oldPlan();
      expect(scrolled).not.toHaveBeenCalled();
      rect.mockReturnValue({ top: -400, bottom: 800, left: 0, right: 0, width: 0, height: 1200, x: 0, y: -400, toJSON: () => ({}) });
      await pick(user, /^v2/);
      await screen.findByRole('article', { name: 'แผน v2 อ่านอย่างเดียว' });
      expect(scrolled.mock.calls).toEqual([[{ block: 'start' }]]);
    } finally {
      rect.mockRestore();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });
});

describe('a click that the mouse registers twice', () => {
  it('the second half presses nothing in the panel: not the way back, and never ยืนยันแผน or ยกเลิก', async () => {
    const { writes } = openTask(twoVersions(), P2_ROUTES);
    await planCard();
    const { user, pass } = stopTheClock();
    await pick(user, /^v1/);
    await user.click(back());
    expect(back()).toBeInTheDocument();
    await pass(CLICK_COOLDOWN_MS - 1);
    await user.click(back());
    expect(back()).toBeInTheDocument();
    await pass(1);

    await user.click(back());
    const card = within(screen.getByRole('article', { name: 'แผนรอยืนยัน' }));
    const confirm = card.getByRole('button', { name: /ยืนยันแผน/ });
    // It does not look disabled.
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await user.click(card.getByRole('button', { name: 'ยกเลิก' }));
    act(() => confirm.focus());
    await user.keyboard('{Control>}{Enter}{/Control}');
    await pass(CLICK_COOLDOWN_MS);
    expect(writes()).toEqual([]);
    await user.click(confirm);
    await pass(0);
    expect(writes().map((w) => w.path)).toEqual(['/plans/p2/approve']);
  });
});

describe('news from the Planner brings the current plan back', () => {
  const v3 = () => v2({ id: 'p3', version: 3 });

  it('a message that starts a draft, and the version it ends with', async () => {
    const { user, detail, refresh, posts } = openTask(twoVersions(), {
      'POST /plans/p2/revise': () => {
        detail.current = twoVersions({ state: 'drafting', startedAt: Date.now() });
        return Response.json({ ok: true }, { status: 202 });
      },
    });
    await planCard();
    await pick(user, /^v1/);
    await oldPlan();
    // The composer still writes about the current plan.
    await user.type(await composer('แก้แผน'), 'สั้นกว่านี้{Enter}');
    expect(within(await planCard()).getByText(/หยุดร่างก่อนจึงยืนยันหรือแก้แผนนี้ได้/)).toBeInTheDocument();
    expect(posts()).toEqual([{ path: '/plans/p2/revise', body: { feedback: 'สั้นกว่านี้' } }]);

    // Read again while it drafts: the draft stays in sight, with Stop.
    await pick(user, /^v1/);
    await oldPlan();
    expect(screen.getByText('กำลังร่างแผน…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'หยุดร่าง' })).toBeInTheDocument();
    await refresh();
    expect(await oldPlan()).toBeInTheDocument();

    detail.current = twoVersions({}, [v3(), v2({ status: 'superseded' }), v1()]);
    await refresh();
    expect(await screen.findByText(/^v3 · budget รวม/)).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /อ่านอย่างเดียว/ })).not.toBeInTheDocument();
  });

  it('a new version with no draft seen, and it does not come back later by itself', async () => {
    const { user, detail, refresh } = openTask(twoVersions());
    await planCard();
    await pick(user, /^v1/);
    await oldPlan();
    detail.current = twoVersions({}, [v3(), v2({ status: 'superseded' }), v1()]);
    await refresh();
    expect(await screen.findByText(/^v3 · budget รวม/)).toBeInTheDocument();
    detail.current = twoVersions();
    await refresh();
    expect(await screen.findByText(/^v2 · budget รวม/)).toBeInTheDocument();
  });

  it('another session and back keeps it', async () => {
    const started = taskDetail({}, { planner: { ...planning().planner, state: 'approved' }, plans: [v2({ status: 'approved' }), v1()] });
    const { user } = openTask(started);
    await user.click(await screen.findByRole('button', { name: /^Planner/ }));
    expect(await screen.findByText('ยืนยันแผน v2 แล้ว')).toBeInTheDocument();
    // After planning the versions are still there.
    await pick(user, /^v1/);
    await oldPlan();
    await user.click(screen.getByRole('button', { name: /^main/ }));
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    await user.click(plannerNode());
    expect(await oldPlan()).toBeInTheDocument();
    await untilItTakesClicks();
    await user.click(back());
    expect(await screen.findByText('ยืนยันแผน v2 แล้ว')).toBeInTheDocument();
  });
});
