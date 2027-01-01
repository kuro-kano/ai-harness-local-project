import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ModelDto, Plan, PlanVersionDto, SavePlanEditsRequest, TaskDetail } from '@harness/shared';
import { CLICK_COOLDOWN_MS } from '@/lib/cooldown.ts';
import { formatReset, formatTime } from '@/lib/format.ts';
import { EDIT_SAVE_DELAY_MS } from '@/lib/plan-edits.ts';
import { taskDetail } from './events.ts';
import { composer, openTask, planning, setUpPlanning, version } from './planning.ts';
import { errorResponse, modelDto, modelsResponse, stopTheClock } from './utils.tsx';
import type { FakeRequest } from './utils.tsx';

/** The Plan card (DESIGN.md "Plan card"): its parts, and the edits it stores on app as they are made. */

setUpPlanning();

const PROMPT = 'Rewrite README.md one section at a time and keep every command working.';

/** A plan with two questions (the second one's `assumed` names no option) and two assumptions. */
const asked = (overrides: Partial<Plan> = {}): Plan => ({
  ...version().plan,
  main: { ...version().plan.main, prompt: PROMPT },
  questions: [
    {
      header: 'ขอบเขต',
      question: 'แก้ไฟล์ไหนบ้าง',
      multi_select: false,
      options: [
        { label: 'README อย่างเดียว', description: 'เร็วกว่า' },
        { label: 'README และ docs/', description: '' },
      ],
      assumed: 'README อย่างเดียว',
    },
    {
      header: 'ภาษา',
      question: 'เขียนภาษาอะไร',
      multi_select: false,
      options: [
        { label: 'ไทย', description: '' },
        { label: 'อังกฤษ', description: '' },
      ],
      assumed: 'ญี่ปุ่น',
    },
  ],
  assumptions: ['README อยู่ที่ root', 'ไม่ต้องแก้โค้ด'],
  ...overrides,
});

/** A plan waiting, as app sends it; `version` is p1 v1. */
const waiting = (plan: Plan = asked(), more: Partial<PlanVersionDto> = {}, task: Partial<TaskDetail> = {}): TaskDetail => ({
  ...planning({ state: 'waiting', startedAt: null, lastDraft: { outcome: 'plan', error: null, finishedAt: Date.now() } }, [version({ plan, ...more })]),
  ...task,
});

const card = async () => within(await screen.findByRole('article', { name: 'แผนรอยืนยัน' }));
/** The list of models with more in it than the three families. */
const withModels = (...more: Partial<ModelDto>[]) => ({ 'GET /models': { ...modelsResponse(), models: [...modelsResponse().models, ...more.map(modelDto)] } });
const WITH_OLLAMA = withModels({ id: 'ollama:qwen3:8b', label: 'qwen3:8b', provider: 'ollama', source: 'ollama', efforts: [], price: null });
const saves = (writes: () => { method: string; path: string; body: unknown }[]) =>
  writes()
    .filter((w) => w.method === 'PUT')
    .map((w) => (w.body as SavePlanEditsRequest).edited);

/** An answer that comes when the test says so. */
function held<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}

describe('what the card shows', () => {
  it('a family and the full ID behind it are one line in the list of models, and the one in the plan is chosen', async () => {
    openTask(waiting());
    const select = (await card()).getByRole('combobox', { name: 'Model ของ main' });
    await waitFor(() => expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Opus 5.5 · $4 / $20', 'Sonnet 5.5 · $2 / $10', 'Haiku 5.5 · $0.1 / $0.5']));
    // The plan has the full ID, so that is what is saved, not the family.
    expect(select).toHaveValue('claude-sonnet-5-5');
  });

  it('the sessions table: agent, model, effort, budget and start of each session; Ollama has no effort and no auto-accept; a worker waits for another', async () => {
    const plan: Plan = {
      ...asked(),
      mode: 'orchestrated',
      workers: [
        { key: 'w1', agent: 'researcher', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 0.4, brief: 'Compare two libraries.', depends_on: [], run: 'auto' },
        { key: 'w2', agent: 'local-helper', model: 'ollama:qwen3:8b', effort: 'low', budget_usd: 0.6, brief: 'List the files.', depends_on: ['w1'], run: 'manual' },
      ],
    };
    const models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'ollama:qwen3:8b'];
    const agents = [{ name: 'writer', role: 'both' as const, model: 'sonnet' }, { name: 'researcher', role: 'worker' as const, model: 'sonnet' }, { name: 'local-helper', role: 'worker' as const, model: 'ollama:qwen3:8b' }];
    openTask(waiting(plan, {}, { planValidation: { agents, modelIds: models, modelProblems: [], maxWorkers: 2, taskBudgetCapUsd: 5 } }), WITH_OLLAMA);
    const c = await card();
    expect(c.getByText(/v1 · budget รวม/)).toHaveTextContent('v1 · budget รวม $2.50');
    const table = within(c.getByRole('table', { name: 'Session ตามแผนนี้' }));
    expect(table.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Session', 'Agent', 'Model', 'Effort', 'Budget', 'อนุมัติอัตโนมัติ', 'เริ่ม']);

    const [, main, w1, w2] = table.getAllByRole('row').map((r) => within(r));
    expect(main!.getByRole('rowheader')).toHaveTextContent('main');
    expect(main!.getByRole('cell', { name: 'writer' })).toBeInTheDocument();
    await waitFor(() => expect(main!.getByRole('combobox', { name: 'Model ของ main' })).toHaveDisplayValue('Sonnet 5.5 · $2 / $10'));
    expect(main!.getByRole('combobox', { name: 'Effort ของ main' })).toHaveValue('medium');
    expect(main!.getByRole('textbox', { name: 'Budget ของ main' })).toHaveValue('1.50');
    expect(main!.getByText('ทันที')).toBeInTheDocument();

    expect(w1!.getByRole('rowheader')).toHaveTextContent('w1');
    expect(w1!.getByRole('combobox', { name: 'การเริ่มของ w1' })).toHaveDisplayValue('เริ่มเอง');
    expect(w2!.getByRole('combobox', { name: 'Model ของ w2' })).toHaveDisplayValue('qwen3:8b · ฟรี');
    expect(w2!.queryByRole('combobox', { name: 'Effort ของ w2' })).not.toBeInTheDocument();
    expect(main!.getByRole('switch', { name: 'อนุมัติอัตโนมัติของ main' })).not.toBeChecked();
    expect(w1!.getByRole('switch', { name: 'อนุมัติอัตโนมัติของ w1' })).not.toBeChecked();
    // Neither an effort nor auto-accept.
    expect(w2!.queryByRole('switch')).not.toBeInTheDocument();
    expect(w2!.getByText('model นี้ไม่มีระดับ effort')).toBeInTheDocument();
    expect(w2!.getByText('ไม่ใช้กับ Ollama')).toBeInTheDocument();
    // Such a text is placed from the nearest `relative` box. Any further out and it widens the page on a phone.
    expect(c.getByRole('table', { name: 'Session ตามแผนนี้' }).parentElement).toHaveClass('relative', 'overflow-x-auto');
    expect(w2!.getByRole('combobox', { name: 'การเริ่มของ w2' })).toHaveDisplayValue('รอฉันกด');
    expect(w2!.getByText('หลัง w1 ส่ง report')).toBeInTheDocument();
    expect(c.queryByRole('region', { name: 'คำเตือนจากการตรวจ' })).not.toBeInTheDocument();
  });

  it('more workers than Settings allows: the checks say so', async () => {
    const one = { agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium' as const, budget_usd: 0.1, brief: 'Write.', depends_on: [], run: 'auto' as const };
    const plan: Plan = { ...asked(), mode: 'orchestrated', workers: [{ key: 'w1', ...one }, { key: 'w2', ...one }] };
    openTask(waiting(plan, {}, { planValidation: { ...taskDetail().planValidation, maxWorkers: 1 } }));
    expect((await card()).getByRole('region', { name: 'คำเตือนจากการตรวจ' })).toHaveTextContent('2 workers exceed the maximum of 1');
  });

  it('main prompt: folded, with its size, editable; a worker brief too', async () => {
    const plan: Plan = {
      ...asked(),
      mode: 'orchestrated',
      workers: [{ key: 'w1', agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 0.2, brief: 'Check the links.', depends_on: [], run: 'auto' }],
    };
    const { user, writes } = openTask(waiting(plan));
    const c = await card();
    const toggle = c.getByRole('button', { name: /^ดู prompt ของ main/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent(`ภาษาอังกฤษ ประมาณ ${Math.ceil(PROMPT.length / 4)} tokens`);
    expect(c.queryByRole('textbox', { name: 'prompt ของ main' })).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveTextContent(/^ซ่อน prompt ของ main/);
    const prompt = c.getByRole('textbox', { name: 'prompt ของ main' });
    expect(prompt).toHaveValue(PROMPT);
    await user.clear(prompt);
    await user.type(prompt, 'Keep it short.');
    expect(toggle).toHaveTextContent('ประมาณ 4 tokens');

    await user.click(c.getByRole('button', { name: /^ดู brief ของ w1/ }));
    await user.type(c.getByRole('textbox', { name: 'brief ของ w1' }), ' Then fix them.');
    await waitFor(() => expect(saves(writes).at(-1)?.workers[0]?.brief).toBe('Check the links. Then fix them.'));
    expect(saves(writes).at(-1)?.main.prompt).toBe('Keep it short.');
  });

  it('questions: option chips and free text, the assumed line only when it names an option, then "ส่งคำตอบให้ Planner"', async () => {
    const { user, writes } = openTask(waiting());
    const c = await card();
    const scope = within(c.getByRole('group', { name: 'Planner ถาม: แก้ไฟล์ไหนบ้าง' }));
    const language = within(c.getByRole('group', { name: 'Planner ถาม: เขียนภาษาอะไร' }));
    expect(scope.getByText('ถ้าไม่ตอบ แผนนี้ใช้ README อย่างเดียว')).toBeInTheDocument();
    expect(language.queryByText(/ถ้าไม่ตอบ/)).not.toBeInTheDocument();
    expect(c.queryByRole('button', { name: 'ส่งคำตอบให้ Planner' })).not.toBeInTheDocument();

    await user.click(scope.getByRole('button', { name: /README และ docs\// }));
    expect(scope.queryByText(/ถ้าไม่ตอบ/)).not.toBeInTheDocument();
    expect(c.getByText(/Planner จะร่าง v2 จากคำตอบนี้/)).toBeInTheDocument();
    await user.type(language.getByRole('textbox', { name: 'ตอบเอง: เขียนภาษาอะไร' }), 'ไทย ศัพท์เทคนิคเป็นอังกฤษ');
    await user.click(c.getByRole('button', { name: 'ส่งคำตอบให้ Planner' }));
    await waitFor(() =>
      expect(writes()).toEqual([
        {
          method: 'POST',
          path: '/plans/p1/revise',
          body: { answers: { 'แก้ไฟล์ไหนบ้าง': ['README และ docs/'], 'เขียนภาษาอะไร': ['ไทย ศัพท์เทคนิคเป็นอังกฤษ'] } },
        },
      ]),
    );
  });

  it('the assumptions in one line; the checks follow each edit', async () => {
    const { user } = openTask(waiting());
    const c = await card();
    expect(c.getByText('Planner สมมติว่า README อยู่ที่ root · ไม่ต้องแก้โค้ด')).toBeInTheDocument();
    expect(c.queryByRole('region', { name: 'คำเตือนจากการตรวจ' })).not.toBeInTheDocument();

    const budget = c.getByRole('textbox', { name: 'Budget ของ main' });
    await user.clear(budget);
    await user.type(budget, '3');
    expect(c.getByRole('region', { name: 'คำเตือนจากการตรวจ' })).toHaveTextContent('total budget $3.00 exceeds the task cap $2.00');
    expect(c.getByText(/v1 · budget รวม/)).toHaveTextContent('$3.00');
    await user.clear(budget);
    await user.type(budget, '1');
    expect(c.queryByRole('region', { name: 'คำเตือนจากการตรวจ' })).not.toBeInTheDocument();
  });

  it('the title is edited in place, at most 60 characters; an empty one goes back to the Planner’s', async () => {
    const { user } = openTask(waiting());
    const c = await card();
    const title = c.getByRole('textbox', { name: 'ชื่องาน' });
    expect(title).toHaveValue('ปรับ README ให้อ่านง่าย');
    expect(title).toHaveAccessibleDescription('23/60');
    await user.clear(title);
    await user.type(title, 'ก'.repeat(70));
    expect(title).toHaveValue('ก'.repeat(60));
    expect(title).toHaveAccessibleDescription('60/60');
    await user.clear(title);
    await user.tab();
    expect(title).toHaveValue('ปรับ README ให้อ่านง่าย');
  });

  it('a budget that does not parse is marked and goes back when the field is left', async () => {
    const { user } = openTask(waiting());
    const budget = (await card()).getByRole('textbox', { name: 'Budget ของ main' });
    await user.clear(budget);
    await user.type(budget, 'abc');
    expect(budget).toHaveAttribute('aria-invalid', 'true');
    await user.tab();
    expect(budget).toHaveValue('1.50');
    expect(budget).toHaveAttribute('aria-invalid', 'false');
  });

  it('while a new version is drafted nothing in the card can be changed', async () => {
    openTask(planning({ state: 'drafting' }, [version({ plan: asked() })]));
    const c = await card();
    expect(c.getByRole('textbox', { name: 'ชื่องาน' })).toBeDisabled();
    expect(c.getByRole('combobox', { name: 'Model ของ main' })).toBeDisabled();
    expect(c.getByRole('combobox', { name: 'Effort ของ main' })).toBeDisabled();
    expect(c.getByRole('textbox', { name: 'Budget ของ main' })).toBeDisabled();
    expect(c.getByRole('button', { name: /README และ docs\// })).toBeDisabled();
  });
});

describe('the edits, stored on app', () => {
  it('wait until the changes stop, then one save with the whole plan', async () => {
    const { user, writes } = openTask(waiting());
    const title = (await card()).getByRole('textbox', { name: 'ชื่องาน' });
    await user.type(title, ' ฉบับใหม่');
    expect(saves(writes)).toEqual([]);
    await waitFor(() => expect(saves(writes)).toHaveLength(1));
    expect(saves(writes)[0]).toEqual({ ...asked(), title: 'ปรับ README ให้อ่านง่าย ฉบับใหม่' });
    expect((await card()).getByText('แก้ในการ์ด 1 จุด · บันทึกแล้ว')).toBeInTheDocument();
  });

  it('the answer never overwrites the field being typed in, nor does a new read of the task', async () => {
    const first = held<Response>();
    let n = 0;
    const { user, writes, detail, refresh } = openTask(waiting(), {
      'PUT /plans/p1/edits': ({ body }: FakeRequest) => {
        n += 1;
        const { edited } = body as SavePlanEditsRequest;
        return n === 1 ? first.promise : { edited, autoAccept: [], warnings: [] };
      },
    });
    const title = (await card()).getByRole('textbox', { name: 'ชื่องาน' });
    await user.type(title, ' ab');
    await waitFor(() => expect(saves(writes)).toHaveLength(1));
    // More typing while the first save is on its way: it waits for that one, however long it takes.
    await user.type(title, 'cd');
    await act(() => new Promise((resolve) => setTimeout(resolve, EDIT_SAVE_DELAY_MS + 150)));
    expect(saves(writes)).toHaveLength(1);
    const other = { ...asked(), title: 'ชื่อจาก app' };
    detail.current = waiting(asked(), { edited: other });
    await act(async () => first.release(Response.json({ edited: other, autoAccept: [], warnings: [] })));
    await refresh();
    expect(title).toHaveValue('ปรับ README ให้อ่านง่าย abcd');
    await waitFor(() => expect(saves(writes)).toHaveLength(2));
    expect(saves(writes)[1]?.title).toBe('ปรับ README ให้อ่านง่าย abcd');
    expect(title).toHaveValue('ปรับ README ให้อ่านง่าย abcd');
  });

  it('leaving the task sends the changes that wait at once', async () => {
    const { user, writes, router } = openTask(waiting());
    await user.type((await card()).getByRole('textbox', { name: 'ชื่องาน' }), '!');
    await act(() => router.navigate('/'));
    // Well before the delay is over.
    await waitFor(() => expect(saves(writes)).toEqual([{ ...asked(), title: 'ปรับ README ให้อ่านง่าย!' }]), { timeout: 200 });
  });

  it('a reload shows the stored edits; "ใช้แผนของ Planner" stores none', async () => {
    const edited = { ...asked(), title: 'ชื่อที่แก้แล้ว', main: { ...asked().main, budget_usd: 1.2 } };
    const { user, writes } = openTask(waiting(asked(), { edited }));
    const c = await card();
    expect(c.getByRole('textbox', { name: 'ชื่องาน' })).toHaveValue('ชื่อที่แก้แล้ว');
    expect(c.getByRole('textbox', { name: 'Budget ของ main' })).toHaveValue('1.20');
    expect(c.getByText(/v1 · budget รวม/)).toHaveTextContent('$1.20');
    expect(c.getByText('แก้ในการ์ด 2 จุด · บันทึกแล้ว')).toBeInTheDocument();
    expect(writes()).toEqual([]);

    await user.click(c.getByRole('button', { name: 'ใช้แผนของ Planner' }));
    expect(c.getByRole('textbox', { name: 'ชื่องาน' })).toHaveValue('ปรับ README ให้อ่านง่าย');
    expect(c.getByRole('textbox', { name: 'Budget ของ main' })).toHaveValue('1.50');
    await waitFor(() => expect(saves(writes)).toEqual([asked()]));
  });

  it('auto-accept: saved like an edit but counted as none, kept over "ใช้แผนของ Planner", dropped when the session moves to Ollama', async () => {
    const models = { planValidation: { ...taskDetail().planValidation, modelIds: ['claude-sonnet-5-5', 'ollama:qwen3:8b'] } };
    const { user, writes } = openTask(waiting(asked(), {}, models), WITH_OLLAMA);
    const bodies = () => writes().map((w) => w.body as SavePlanEditsRequest);
    const c = await card();
    const toggle = () => c.queryByRole('switch', { name: 'อนุมัติอัตโนมัติของ main' });
    await user.click(toggle()!);
    expect(toggle()).toBeChecked();
    expect(c.getByText('กำลังบันทึก…')).toBeInTheDocument();
    await waitFor(() => expect(bodies()).toEqual([{ edited: asked(), autoAccept: ['main'] }]));
    expect(c.queryByText(/แก้ในการ์ด/)).not.toBeInTheDocument();

    await user.selectOptions(c.getByRole('combobox', { name: 'Effort ของ main' }), 'high');
    expect(c.getByText(/แก้ในการ์ด 1 จุด/)).toBeInTheDocument();
    await user.click(c.getByRole('button', { name: 'ใช้แผนของ Planner' }));
    expect(toggle()).toBeChecked();

    const model = c.getByRole('combobox', { name: 'Model ของ main' });
    await user.selectOptions(model, 'ollama:qwen3:8b');
    expect(toggle()).not.toBeInTheDocument();
    await waitFor(() => expect(bodies().at(-1)).toMatchObject({ edited: { main: { model: 'ollama:qwen3:8b' } }, autoAccept: [] }));
    // Back on Claude it has to be turned on again.
    await user.selectOptions(model, 'claude-sonnet-5-5');
    expect(toggle()).not.toBeChecked();
  });

  it('another model keeps the stored effort, also when it has a lower one, and going back is no edit', async () => {
    const plan = asked({ main: { ...asked().main, model: 'sonnet', effort: 'max' } });
    const { user, writes } = openTask(waiting(plan), withModels({ id: 'saga', model: 'claude-saga-1', label: 'Saga 1', efforts: ['low', 'high'] }));
    const c = await card();
    const model = c.getByRole('combobox', { name: 'Model ของ main' });
    const effort = () => c.getByRole('combobox', { name: 'Effort ของ main' });
    await waitFor(() => expect(model).toHaveDisplayValue('Sonnet 5.5 · $2 / $10'));
    await user.selectOptions(model, 'claude-saga-1');
    expect(effort()).toHaveValue('high');
    expect(c.getByText(/แก้ในการ์ด 1 จุด/)).toBeInTheDocument();
    await waitFor(() => expect(saves(writes)).toEqual([{ ...plan, main: { ...plan.main, model: 'claude-saga-1' } }]));
    // Picked by hand it is an edit like any other.
    await user.selectOptions(effort(), 'low');
    await waitFor(() => expect(saves(writes).at(-1)).toMatchObject({ main: { model: 'claude-saga-1', effort: 'low' } }));
    await user.click(c.getByRole('button', { name: 'ใช้แผนของ Planner' }));
    expect(effort()).toHaveValue('max');
    await user.selectOptions(model, 'claude-saga-1');
    await user.selectOptions(model, 'sonnet');
    expect(c.queryByText(/แก้ในการ์ด/)).not.toBeInTheDocument();
  });

  it('showing the plan is no edit: a family shown as its version, a lower effort than the stored one, a model that is off and one that is gone', async () => {
    const worker = { agent: 'writer', effort: 'max' as const, budget_usd: 0.1, brief: 'Write.', depends_on: [], run: 'auto' as const };
    const plan: Plan = {
      ...asked({ questions: [] }),
      mode: 'orchestrated',
      main: { ...asked().main, model: 'saga', effort: 'xhigh' },
      workers: [{ ...worker, key: 'w1', model: 'fable' }, { ...worker, key: 'w2', model: 'claude-opus-4-9' }],
    };
    const { user, writes } = openTask(waiting(plan), {
      ...withModels({ id: 'saga', model: 'claude-saga-1', label: 'Saga 1', efforts: ['low', 'high'] }, { id: 'fable', model: 'claude-fable-9', label: 'Fable 9', unavailable: 'fable_off' }),
      'POST /plans/p1/approve': { sessionId: 's1' },
    });
    const c = await card();
    const model = (name: string) => c.getByRole('combobox', { name: `Model ของ ${name}` });
    await waitFor(() => expect(model('main')).toHaveDisplayValue('Saga 1 · $2 / $10'));
    expect(['main', 'w1', 'w2'].map((name) => (model(name) as HTMLSelectElement).value)).toEqual(['saga', 'fable', 'claude-opus-4-9']);
    expect(c.getByRole('combobox', { name: 'Effort ของ main' })).toHaveValue('high');
    expect(model('w1')).toHaveAccessibleDescription('ใช้ไม่ได้: ปิดอยู่ เพราะอาจใช้ paid credit');
    // Decision 26: the row says that its model was removed, and another one can be picked there.
    expect(model('w2')).toHaveAccessibleDescription('ใช้ไม่ได้: ไม่มีในรายการ model');
    await new Promise((resolve) => setTimeout(resolve, EDIT_SAVE_DELAY_MS * 2));
    expect(writes()).toEqual([]);
    expect(c.queryByText(/แก้ในการ์ด/)).not.toBeInTheDocument();

    await user.selectOptions(model('w2'), 'claude-opus-5-5');
    expect(model('w2')).not.toHaveAccessibleDescription();
    expect(c.getByText(/แก้ในการ์ด 1 จุด/)).toBeInTheDocument();
    await waitFor(() => expect(saves(writes)).toEqual([{ ...plan, workers: [plan.workers[0], { ...plan.workers[1], model: 'claude-opus-5-5' }] }]));
  });

  it('auto-accept: a reload shows what is stored, and Confirm waits for the save of a toggle', async () => {
    const { user, writes } = openTask(waiting(asked(), { autoAccept: ['main'] }), { 'POST /plans/p1/approve': { sessionId: 's1' } });
    const c = await card();
    const toggle = c.getByRole('switch', { name: 'อนุมัติอัตโนมัติของ main' });
    expect(toggle).toBeChecked();
    expect(writes()).toEqual([]);
    await user.click(toggle);
    await user.click(c.getByRole('button', { name: /ยืนยันแผน/ }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()).toEqual([
      { method: 'PUT', path: '/plans/p1/edits', body: { edited: asked(), autoAccept: [] } },
      { method: 'POST', path: '/plans/p1/approve', body: {} },
    ]);
  });

  describe('auto-accept: a click that the mouse registers twice', () => {
    const plan = (): Plan => ({
      ...asked(),
      mode: 'orchestrated',
      workers: [{ key: 'w1', agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium', budget_usd: 0.2, brief: 'Check the links.', depends_on: [], run: 'auto' }],
    });
    const open = async (extra: Record<string, unknown> = {}) => {
      const { writes } = openTask(waiting(plan()), extra);
      const c = await card();
      const toggle = (key: string) => c.getByRole('switch', { name: `อนุมัติอัตโนมัติของ ${key}` });
      return { ...stopTheClock(), c, toggle, saved: () => writes().map((w) => (w.body as SavePlanEditsRequest).autoAccept) };
    };

    it('changes it once: for 500 ms after a change, clicks and keys on that switch do nothing', async () => {
      const { user, pass, toggle, saved } = await open();
      await user.dblClick(toggle('main'));
      expect(toggle('main')).toBeChecked();
      await pass(CLICK_COOLDOWN_MS - 1);
      await user.click(toggle('main'));
      toggle('main').focus();
      await user.keyboard('{Enter}');
      expect(toggle('main')).toBeChecked();
      expect(toggle('main')).toBeEnabled();
      // Each switch has its own.
      await user.click(toggle('w1'));
      expect(toggle('w1')).toBeChecked();
      await pass(EDIT_SAVE_DELAY_MS);
      expect(saved()).toEqual([['main', 'w1']]);

      await user.click(toggle('main'));
      expect(toggle('main')).not.toBeChecked();
      await pass(EDIT_SAVE_DELAY_MS);
      expect(saved()).toEqual([['main', 'w1'], ['w1']]);
    });

    it('nor while the save with its change waits for app; the save of anything else does not hold it', async () => {
      const answers: (() => void)[] = [];
      const { user, pass, c, toggle, saved } = await open({
        'PUT /plans/p1/edits': ({ body }: FakeRequest) => new Promise((resolve) => answers.push(() => resolve({ ...(body as SavePlanEditsRequest), warnings: [] }))),
      });
      await user.selectOptions(c.getByRole('combobox', { name: 'Effort ของ main' }), 'high');
      await pass(EDIT_SAVE_DELAY_MS);
      expect(saved()).toEqual([[]]);
      await user.click(toggle('main'));
      expect(toggle('main')).toBeChecked();
      answers[0]!();
      await pass(EDIT_SAVE_DELAY_MS);
      expect(saved()).toEqual([[], ['main']]);

      const atRest = toggle('w1').className;
      await pass(10 * CLICK_COOLDOWN_MS);
      await user.click(toggle('main'));
      expect(toggle('main')).toBeChecked();
      expect(toggle('main')).toBeEnabled();
      expect(toggle('main').className).toBe(atRest);
      await user.click(toggle('w1'));
      expect(toggle('w1')).toBeChecked();

      answers[1]!();
      await pass(0);
      await user.click(toggle('main'));
      expect(toggle('main')).not.toBeChecked();
      await pass(EDIT_SAVE_DELAY_MS);
      expect(saved()).toEqual([[], ['main'], ['w1']]);
    });

    it('a save that fails lets it go again', async () => {
      const { user, pass, toggle, saved } = await open({ 'PUT /plans/p1/edits': () => errorResponse(500, 'internal', 'disk full') });
      await user.click(toggle('main'));
      await pass(EDIT_SAVE_DELAY_MS);
      await user.click(toggle('main'));
      expect(toggle('main')).not.toBeChecked();
      await pass(EDIT_SAVE_DELAY_MS);
      expect(saved()).toEqual([['main'], []]);
    });
  });

  it("auto-accept of one worker: only its own row changes, and Confirm sends it first", async () => {
    const worker = (key: string) => ({ key, agent: 'writer', model: 'claude-sonnet-5-5', effort: 'medium' as const, budget_usd: 0.1, brief: 'Write.', depends_on: [], run: 'auto' as const });
    const plan: Plan = { ...asked(), mode: 'orchestrated', workers: [worker('w1'), worker('w2')] };
    const { user, writes } = openTask(waiting(plan), { 'POST /plans/p1/approve': { sessionId: 's1' } });
    const c = await card();
    const on = () => ['main', 'w1', 'w2'].filter((key) => c.getByRole('switch', { name: `อนุมัติอัตโนมัติของ ${key}` }).getAttribute('aria-checked') === 'true');
    expect(on()).toEqual([]);
    await user.click(c.getByRole('switch', { name: 'อนุมัติอัตโนมัติของ w1' }));
    expect(on()).toEqual(['w1']);
    await user.click(c.getByRole('button', { name: /ยืนยันแผน/ }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()).toEqual([
      { method: 'PUT', path: '/plans/p1/edits', body: { edited: plan, autoAccept: ['w1'] } },
      { method: 'POST', path: '/plans/p1/approve', body: {} },
    ]);
  });

  it('Confirm sends the save that waits first, then approves', async () => {
    const { user, writes, detail } = openTask(waiting(), {
      'POST /plans/p1/approve': () => {
        detail.current = taskDetail({}, { planner: { ...planning().planner, state: 'approved' }, plans: [version({ status: 'approved' })] });
        return { sessionId: 's1' };
      },
    });
    const c = await card();
    await user.selectOptions(c.getByRole('combobox', { name: 'Effort ของ main' }), 'high');
    await user.click(c.getByRole('button', { name: /ยืนยันแผน/ }));
    expect(await screen.findByRole('region', { name: 'Transcript' })).toBeInTheDocument();
    expect(writes()).toEqual([
      { method: 'PUT', path: '/plans/p1/edits', body: { edited: { ...asked(), main: { ...asked().main, effort: 'high' } }, autoAccept: [] } },
      { method: 'POST', path: '/plans/p1/approve', body: {} },
    ]);
  });

  it('a save refused with 409 reads the task again: here a newer version, which gets a card of its own', async () => {
    const v2 = version({ id: 'p2', version: 2, plan: { ...asked(), title: 'แผนรุ่นสอง' } });
    const { user, writes, detail } = openTask(waiting(), {
      'PUT /plans/p1/edits': () => {
        detail.current = { ...waiting(), plans: [v2, version({ plan: asked(), status: 'superseded' })] };
        return errorResponse(409, 'plan_superseded', 'A newer plan exists.');
      },
    });
    await user.type((await card()).getByRole('textbox', { name: 'ชื่องาน' }), '!');
    await waitFor(async () => expect((await card()).getByText(/budget รวม/)).toHaveTextContent('v2'));
    expect((await card()).getByRole('textbox', { name: 'ชื่องาน' })).toHaveValue('แผนรุ่นสอง');
    expect(writes().map((w) => `${w.method} ${w.path}`)).toEqual(['PUT /plans/p1/edits']);
  });

  it('a save that fails stops Confirm, and is said once, under the edits', async () => {
    const { user, writes } = openTask(waiting(), { 'PUT /plans/p1/edits': () => errorResponse(409, 'planner_busy', 'The Planner is drafting.') });
    const c = await card();
    await user.type(c.getByRole('textbox', { name: 'ชื่องาน' }), '!');
    await user.click(c.getByRole('button', { name: /ยืนยันแผน/ }));
    const alert = await c.findByRole('alert');
    expect(alert).toHaveTextContent('บันทึกการแก้ไม่ได้: Planner กำลังร่างอยู่');
    expect(c.getAllByRole('alert')).toHaveLength(1);
    expect(c.getByText('แก้ในการ์ด 1 จุด · ยังไม่ได้บันทึก')).toBeInTheDocument();
    expect(writes().some((w) => w.path === '/plans/p1/approve')).toBe(false);
  });

  it('a revise from the composer sends the save first, and the picked answers go with it', async () => {
    const { user, writes } = openTask(waiting());
    const c = await card();
    await user.click(c.getByRole('button', { name: /README และ docs\// }));
    const budget = c.getByRole('textbox', { name: 'Budget ของ main' });
    await user.clear(budget);
    await user.type(budget, '1.75');
    const box = await composer('แก้แผน');
    expect(box).toHaveAccessibleDescription('คำตอบที่เลือกในการ์ดจะส่งไปกับข้อความนี้');
    await user.type(box, 'เพิ่มตัวอย่างการติดตั้ง{Enter}');
    await waitFor(() => expect(box).toHaveValue(''));
    expect(writes()).toEqual([
      { method: 'PUT', path: '/plans/p1/edits', body: { edited: { ...asked(), main: { ...asked().main, budget_usd: 1.75 } }, autoAccept: [] } },
      { method: 'POST', path: '/plans/p1/revise', body: { feedback: 'เพิ่มตัวอย่างการติดตั้ง', answers: { 'แก้ไฟล์ไหนบ้าง': ['README และ docs/'] } } },
    ]);
    // App has them: picked no more.
    expect(box).not.toHaveAccessibleDescription();
    expect(c.getByRole('button', { name: /README และ docs\// })).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('what a row says about the model that the Planner gave it', () => {
  const OFF = 'สวิตช์ "Planner เลือกเองได้" ของ Opus 5.5 ปิดอยู่';
  const LOST = 'คุณเลือก Opus 5.5 ไว้ในแผนก่อนหน้า แผนนี้ใช้ model อื่น';
  const worker = { key: 'w1', agent: 'researcher', model: 'claude-opus-5-5', effort: 'medium' as const, budget_usd: 0.1, brief: 'Read.', depends_on: [], run: 'auto' as const };
  const team = (main: string, w1: string): Plan => ({ ...asked({ questions: [] }), mode: 'orchestrated', main: { ...asked().main, model: main }, workers: [{ ...worker, model: w1 }] });
  const check = (own: string, modelIds = ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) => ({
    ...taskDetail().planValidation,
    agents: [{ name: 'writer', role: 'both' as const, model: 'sonnet' }, { name: 'researcher', role: 'worker' as const, model: own }],
    modelIds,
  });
  /** The list with the switch of Opus off. */
  const OPUS_OFF = { 'GET /models': { ...modelsResponse(), models: modelsResponse().models.map((m) => (m.id === 'opus' ? { ...m, plannerPicks: false } : m)) } };
  const open = async (plan: Plan, picks: PlanVersionDto['picks'] = [], { own = 'sonnet', models = OPUS_OFF as Record<string, unknown>, modelIds = undefined as string[] | undefined } = {}) => {
    const opened = openTask(waiting(plan, { picks }, { planValidation: check(own, modelIds) }), { ...models, 'POST /plans/p1/approve': { sessionId: 's1' } });
    const c = await card();
    const model = (name: string) => c.getByRole('combobox', { name: `Model ของ ${name}` });
    await waitFor(() => expect(within(model('main')).getAllByRole('option').length).toBeGreaterThan(1));
    return { ...opened, c, model };
  };

  it('that its switch is off, for main and for a worker, by family or full ID; it is no check and Confirm works', async () => {
    const { user, writes, c, model } = await open(team('opus', 'claude-opus-5-5'));
    expect(model('main')).toHaveAccessibleDescription(OFF);
    expect(model('w1')).toHaveAccessibleDescription(OFF);
    expect(c.queryByRole('region', { name: 'คำเตือนจากการตรวจ' })).not.toBeInTheDocument();
    await user.click(c.getByRole('button', { name: /ยืนยันแผน/ }));
    await waitFor(() => expect(writes().map((w) => w.path)).toEqual(['/plans/p1/approve']));
  });

  it('nothing for a model whose switch is on, and nothing for the own model of the agent', async () => {
    const { model } = await open(team('claude-sonnet-5-5', 'claude-opus-5-5'), [], { own: 'opus' });
    expect(model('main')).not.toHaveAccessibleDescription();
    expect(model('w1')).not.toHaveAccessibleDescription();
  });

  it('nothing for a model that the user picks here, or picked before and that this version kept', async () => {
    const { user, model } = await open(team('claude-sonnet-5-5', 'opus'), [{ key: 'w1', model: 'claude-opus-5-5', kept: true }]);
    expect(model('w1')).not.toHaveAccessibleDescription();
    await user.selectOptions(model('main'), 'claude-opus-5-5');
    expect(model('main')).toHaveValue('claude-opus-5-5');
    expect(model('main')).not.toHaveAccessibleDescription();
  });

  it('which model the user had picked, until the user picks at that row again', async () => {
    const { user, model } = await open(team('claude-sonnet-5-5', 'claude-haiku-5-5'), [{ key: 'w1', model: 'opus', kept: false }]);
    expect(model('main')).not.toHaveAccessibleDescription();
    expect(model('w1')).toHaveAccessibleDescription(LOST);
    await user.selectOptions(model('w1'), 'claude-sonnet-5-5');
    expect(model('w1')).not.toHaveAccessibleDescription();
    // Back to the Planner's own: no edit, so the pick is still missing.
    await user.selectOptions(model('w1'), 'claude-haiku-5-5');
    expect(model('w1')).toHaveAccessibleDescription(LOST);
  });

  it('nothing of the switch where the check says that the model cannot run', async () => {
    const { c, model } = await open(team('claude-sonnet-5-5', 'claude-opus-5-5'), [], { modelIds: ['claude-sonnet-5-5'] });
    expect(c.getByRole('region', { name: 'คำเตือนจากการตรวจ' })).toHaveTextContent('w1: model "claude-opus-5-5" is not in the list of models');
    expect(model('w1')).not.toHaveAccessibleDescription();
  });

  it('follows the switch without a reload', async () => {
    let on = false;
    const { refresh, model } = await open(team('opus', 'claude-sonnet-5-5'), [], {
      models: { 'GET /models': () => Response.json({ ...modelsResponse(), models: modelsResponse().models.map((m) => (m.id === 'opus' ? { ...m, plannerPicks: on } : m)) }) },
    });
    expect(model('main')).toHaveAccessibleDescription(OFF);
    on = true;
    await refresh();
    await waitFor(() => expect(model('main')).not.toHaveAccessibleDescription());
  });
});

describe('Confirm refused, and a revision that did not finish', () => {
  it('plan_invalid shows its list', async () => {
    const details = ['main: agent "ghost" does not exist', 'total budget $3.00 exceeds the task cap $2.00'];
    const { user } = openTask(waiting(), { 'POST /plans/p1/approve': () => errorResponse(400, 'plan_invalid', 'The plan does not pass its checks.', details) });
    const c = await card();
    await user.click(c.getByRole('button', { name: /ยืนยันแผน/ }));
    const alert = within(await c.findByRole('alert'));
    expect(alert.getByText('แผนนี้ยังไม่ผ่านการตรวจ แก้ตามรายการนี้แล้วยืนยันอีกครั้ง')).toBeInTheDocument();
    expect(alert.getAllByRole('listitem').map((li) => li.textContent)).toEqual(details);
  });

  it('a revision that failed is a note with its time and Retry; the plan can still be confirmed and revised', async () => {
    const finishedAt = new Date(2026, 11, 11, 14, 40).getTime();
    const resetsAt = new Date(2026, 11, 11, 18, 30).getTime();
    const { user, posts } = openTask(
      waiting(asked(), {}, {
        planner: {
          ...planning().planner,
          state: 'waiting',
          lastDraft: { outcome: 'failed', error: { code: 'limited', message: 'The plan usage limit was reached.', resetsAt, reason: null }, finishedAt },
        },
      }),
    );
    const c = await card();
    const note = within(c.getByRole('region', { name: 'ร่างล่าสุด' }));
    expect(note.getByText('ร่าง v2 ไม่สำเร็จ: ชน limit ของ plan')).toBeInTheDocument();
    expect(note.getByText(`เมื่อ ${formatTime(finishedAt)} · รีเซ็ต ${formatReset(resetsAt)}`)).toBeInTheDocument();
    expect(note.getByText('The plan usage limit was reached.')).toBeInTheDocument();
    expect(note.getByText('แผน v1 นี้ยังยืนยันหรือแก้ต่อได้')).toBeInTheDocument();
    expect(c.getByRole('button', { name: /ยืนยันแผน/ })).toBeEnabled();
    expect(c.getByRole('button', { name: 'แก้แผน' })).toBeEnabled();

    await user.click(note.getByRole('button', { name: 'ลองใหม่' }));
    await user.type(await composer('แก้แผน'), 'ลองอีกที{Enter}');
    await waitFor(() => expect(posts()).toEqual(['/tasks/t1/planner/retry', { path: '/plans/p1/revise', body: { feedback: 'ลองอีกที' } }]));
  });

  it('a revision that stopped; one over the daily budget links to Settings; a plan that came has no note', async () => {
    const lastDraft = (d: NonNullable<TaskDetail['planner']['lastDraft']>) => waiting(asked(), {}, { planner: { ...planning().planner, state: 'waiting', lastDraft: d } });
    const stopped = openTask(lastDraft({ outcome: 'stopped', error: null, finishedAt: null }));
    const note = (await card()).getByRole('region', { name: 'ร่างล่าสุด' });
    expect(note).toHaveTextContent('หยุดร่าง v2 แล้ว');
    expect(note.querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'hold');
    expect(note).not.toHaveTextContent('เมื่อ');
    stopped.unmount();

    const budget = openTask(lastDraft({ outcome: 'failed', error: { code: 'budget', message: 'day budget reached', resetsAt: null, reason: 'daily_cap' }, finishedAt: Date.now() }));
    const daily = within((await card()).getByRole('region', { name: 'ร่างล่าสุด' }));
    expect(daily.getByText('ร่าง v2 ไม่สำเร็จ: ถึง budget ต่อวัน')).toBeInTheDocument();
    expect(daily.getByRole('link', { name: 'เปิด Settings' })).toHaveAttribute('href', '/settings');
    budget.unmount();

    openTask(waiting());
    expect((await card()).queryByRole('region', { name: 'ร่างล่าสุด' })).not.toBeInTheDocument();
  });
});
