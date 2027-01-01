import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SETTINGS_DEFAULTS } from '@harness/shared';
import type { ModelDto } from '@harness/shared';
import { diffSettings, mergeOllamaOptions } from '@/pages/settings.tsx';
import { errorResponse, modelDto, modelsResponse, renderApp, settingsResponse, signedInApi } from './utils.tsx';
import type { FakeRequest } from './utils.tsx';

const putSettings = (req: FakeRequest) => settingsResponse(req.body as object);

describe('Settings page', () => {
  it('shows the values from the settings table and the read-only rows', async () => {
    signedInApi({ 'GET /settings': settingsResponse({ 'budget.task_usd': 3.5, 'planner.effort': 'high' }) });
    renderApp('/settings');
    expect(await screen.findByLabelText('Budget ต่อ task (USD)')).toHaveValue(3.5);
    expect(screen.getByLabelText('Effort')).toHaveValue('high');
    // The setting names the family, and the picker says so, with the version that it means today.
    expect(screen.getByLabelText('Model')).toHaveValue('opus');
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveDisplayValue('Opus 5.5 · ตามรุ่นใหม่สุด · $4 / $20'));
    expect(screen.getByText('ตั้งใน .env (HARNESS_PASSWORD)')).toBeInTheDocument();
    expect(screen.getByText('Writer ต่อ workspace')).toBeInTheDocument();
    expect(screen.getByText('config/mcp.json')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'บันทึก' })).toBeDisabled();
  });

  it('saves only the changed keys', async () => {
    const calls = signedInApi({ 'PUT /settings': putSettings });
    const { user } = renderApp('/settings');
    const budget = await screen.findByLabelText('Budget ต่อ task (USD)');
    await user.clear(budget);
    await user.type(budget, '4');
    await user.click(screen.getByRole('switch', { name: 'ข้าม Planner เป็นค่าเริ่มต้น' }));
    await user.click(screen.getByRole('button', { name: 'บันทึก' }));

    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.body).toEqual({ 'budget.task_usd': 4, 'planner.skip_by_default': true });
    expect(await screen.findByText('บันทึกแล้ว')).toBeInTheDocument();
  });

  it("the Planner's default: a family or an exact version, Claude only, and only what I touched is saved", async () => {
    const more = [
      modelDto({ id: 'saga', model: 'claude-saga-1', label: 'Saga 1', efforts: ['medium', 'high', 'max'] }),
      modelDto({ id: 'ollama:qwen3:8b', label: 'qwen3:8b', provider: 'ollama', source: 'ollama', efforts: [], price: null }),
    ];
    const calls = signedInApi({ 'PUT /settings': putSettings, 'GET /models': { ...modelsResponse(), models: [...modelsResponse().models, ...more] } });
    const { user } = renderApp('/settings');
    const model = await screen.findByLabelText('Model');
    await waitFor(() => expect(within(model).getByRole('option', { name: 'Saga 1 · ตรึงรุ่นนี้ · $2 / $10' })).toHaveValue('claude-saga-1'));
    expect(within(model).getByRole('option', { name: 'Saga 1 · ตามรุ่นใหม่สุด · $2 / $10' })).toHaveValue('saga');
    expect(within(model).queryByRole('option', { name: /qwen3/ })).toBeNull();
    const effort = () => screen.getByLabelText('Effort');
    const efforts = () => within(effort()).getAllByRole('option').map((o) => o.textContent);
    expect([efforts(), (effort() as HTMLSelectElement).value]).toEqual([['xhigh', 'high'], 'xhigh']);
    expect(screen.getByRole('button', { name: 'บันทึก' })).toBeDisabled();

    // Saga has no xhigh, and its max is not for the Planner. The stored effort stays.
    await user.selectOptions(model, 'claude-saga-1');
    expect([efforts(), (effort() as HTMLSelectElement).value]).toEqual([['high'], 'high']);
    await user.click(screen.getByRole('button', { name: 'บันทึก' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ 'planner.model': 'claude-saga-1' }));
  });

  it('blocks saving a value out of range', async () => {
    signedInApi();
    const { user } = renderApp('/settings');
    const window = await screen.findByLabelText('Auto-compact window (tokens)');
    await user.clear(window);
    await user.type(window, '5000');
    expect(window).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'บันทึก' })).toBeDisabled();
    expect(screen.getByText('มีค่าที่อยู่นอกช่วงที่รับได้')).toBeInTheDocument();
  });

  it('applies the theme as soon as it is picked', async () => {
    signedInApi({ 'GET /settings': settingsResponse({ 'ui.theme': 'dark' }) });
    const { user } = renderApp('/settings');
    const theme = await screen.findByRole('radiogroup', { name: 'Theme' });
    await user.click(within(theme).getByRole('radio', { name: 'Daylight (สว่าง)' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('harness.theme')).toBe('light');
  });

  it('tells whether ANTHROPIC_API_KEY is set when API key mode is picked', async () => {
    signedInApi({ 'GET /settings': settingsResponse({}, { anthropicApiKeySet: false }) });
    const { user } = renderApp('/settings');
    const auth = await screen.findByRole('radiogroup', { name: 'วิธี auth' });
    await user.click(within(auth).getByRole('radio', { name: 'API key' }));
    expect(screen.getByText(/ยังไม่มี ANTHROPIC_API_KEY/)).toBeInTheDocument();
  });

  it('offers pulled Ollama models next to the ones in models.yaml', async () => {
    signedInApi({
      'GET /settings': settingsResponse({}, { ollamaModels: [{ id: 'ollama:llama3:8b', label: 'ollama:llama3:8b' }] }),
      'GET /ollama/models': {
        models: [{ name: 'qwen3-coder:30b', sizeBytes: null, parameterSize: '30B', family: 'qwen3', modifiedAt: null }],
      },
    });
    renderApp('/settings');
    const job = await screen.findByLabelText('Model สำหรับ local job');
    await waitFor(() => expect(within(job).getByRole('option', { name: 'qwen3-coder:30b' })).toBeInTheDocument());
    expect(within(job).getByRole('option', { name: 'ollama:llama3:8b' })).toBeInTheDocument();
    expect(within(job).getByRole('option', { name: 'ไม่ใช้ (ปิด)' })).toBeInTheDocument();
  });
});

describe('the models in Settings', () => {
  const list = (...models: Partial<ModelDto>[]) => ({ ...modelsResponse(), models: models.map((m) => modelDto(m)) });
  const OPUS = { id: 'opus', model: 'claude-opus-9', label: 'Opus 9', price: { input: 4, output: 20 } };
  const ADDED = { id: 'claude-opus-8', label: 'Opus 8', source: 'user' } as const;
  const rowOf = async (name: string) => (await screen.findByText(name)).closest('li')!;

  it('lists each with version, price, where it comes from, and why it cannot be used', async () => {
    signedInApi({
      'GET /models': list(OPUS, { id: 'fable', model: 'claude-fable-9', label: 'Fable 9', price: null, unavailable: 'fable_off' }, { id: 'ollama:x', label: 'x', provider: 'ollama', source: 'ollama', unavailable: 'ollama_unreachable' }),
    });
    renderApp('/settings');
    expect(await rowOf('Opus 9')).toHaveTextContent(/claude-opus-9.*\$4 \/ \$20.*Claude Code มีให้/);
    expect(await rowOf('Fable 9')).toHaveTextContent(/ไม่รู้ราคา.*ใช้ไม่ได้: ปิดอยู่ เพราะอาจใช้ paid credit/);
    expect(await rowOf('x')).toHaveTextContent(/ฟรี.*ใช้ไม่ได้: ต่อ Ollama ไม่ได้/);
    expect(screen.queryByRole('button', { name: /^ลบ/ })).toBeNull();
  });

  it('adds an ID with Enter without saving the settings, and says why a wrong one is refused', async () => {
    const calls = signedInApi({
      'GET /models': list(OPUS),
      'POST /models': ({ body }: FakeRequest) => ((body as { id: string }).id === ADDED.id ? list(OPUS, ADDED) : errorResponse(400, 'model_not_found')),
    });
    const { user } = renderApp('/settings');
    const input = await screen.findByLabelText('เพิ่ม model ด้วย ID');
    // Something to save, so that the page's own button would take the Enter.
    await user.click(screen.getByRole('switch', { name: 'plan ของฉันรวม Fable' }));
    await user.type(input, 'claude-opus-99{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('login ของคุณไม่มี model นี้');
    expect(input).toHaveValue('claude-opus-99');
    await user.clear(input);
    expect(screen.queryByRole('alert')).toBeNull();
    await user.type(input, ' claude-opus-8 {Enter}');
    expect(await rowOf('Opus 8')).toHaveTextContent('คุณเพิ่มเอง');
    expect(input).toHaveValue('');
    expect(calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.path, c.body])).toEqual([['POST', '/models', { id: 'claude-opus-99' }], ['POST', '/models', { id: 'claude-opus-8' }]]);
  });

  it('removes an added ID, but not one in use, and says what uses it', async () => {
    const calls = signedInApi({
      'GET /models': list(OPUS, ADDED, { id: 'claude-opus-7', label: 'Opus 7', source: 'user', usedBy: { agents: ['coder', 'writer'], settings: ['planner.model'] } }),
      'DELETE /models/claude-opus-8': list(OPUS),
    });
    const { user } = renderApp('/settings');
    expect(await rowOf('Opus 7')).toHaveTextContent('ใช้โดย agent coder, writer และ Planner ใน Settings จึงลบไม่ได้');
    expect(screen.getByRole('button', { name: 'ลบ claude-opus-7' })).toBeDisabled();
    const bin = screen.getByRole('button', { name: 'ลบ claude-opus-8' });
    // 44 px beside a switch of 24 px, both from the top of the row: without these margins the bin stands 10 px lower.
    expect(bin).toHaveClass('size-11', '-my-2.5');
    expect(screen.getByRole('switch', { name: 'Planner เลือก Opus 8 เองได้' })).toHaveClass('h-6');
    await user.click(bin);
    await waitFor(() => expect(screen.queryByText('Opus 8')).toBeNull());
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('refreshes, and keeps the list when that fails', async () => {
    signedInApi({ 'GET /models': list(OPUS), 'POST /models/refresh': errorResponse(502, 'models_unavailable') });
    const { user } = renderApp('/settings');
    await rowOf('Opus 9');
    await user.click(screen.getByRole('button', { name: 'รีเฟรชรายการ' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('รายการเดิมยังใช้ได้');
    expect(screen.getByText('Opus 9')).toBeInTheDocument();
  });

  const picksOf = (label: string) => screen.findByRole('switch', { name: `Planner เลือก ${label} เองได้` });

  it('has a switch per model for what the Planner may pick, which works at once and leaves the settings alone', async () => {
    let answer!: (response: object) => void;
    const calls = signedInApi({
      'GET /models': list(OPUS, { ...ADDED, plannerPicks: false }),
      'PUT /models/planner': () => new Promise<object>((resolve) => (answer = resolve)),
    });
    const { user } = renderApp('/settings');
    const [opus, added] = [await picksOf('Opus 9'), await picksOf('Opus 8')];
    expect([opus, added].map((s) => s.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    // Something to save, which has to be there still afterwards.
    await user.click(screen.getByRole('switch', { name: 'ข้าม Planner เป็นค่าเริ่มต้น' }));

    await user.click(added);
    // It shows what was asked for before app has answered.
    expect(added).toBeChecked();
    answer(list({ ...OPUS, plannerPicks: false }, ADDED));
    await waitFor(() => expect(opus).not.toBeChecked());
    expect(added).toBeChecked();
    expect(calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.path, c.body])).toEqual([['PUT', '/models/planner', { id: 'claude-opus-8', on: true }]]);
    expect(screen.getByRole('switch', { name: 'ข้าม Planner เป็นค่าเริ่มต้น' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'บันทึก' })).toBeEnabled();
  });

  it("goes back when that fails, and says why at the model's row", async () => {
    signedInApi({ 'GET /models': list(OPUS), 'PUT /models/planner': errorResponse(404, 'model_not_listed') });
    const { user } = renderApp('/settings');
    await user.click(await picksOf('Opus 9'));
    expect(within(await rowOf('Opus 9')).getByRole('alert')).toHaveTextContent('model นี้ไม่อยู่ในรายการแล้ว');
    expect(await picksOf('Opus 9')).toBeChecked();
  });

  it("Fable's cannot be turned while Fable is off: it shows what is stored, and the reason. Any other model's can", async () => {
    const fable = { id: 'fable', model: 'claude-fable-9', label: 'Fable 9', unavailable: 'fable_off' } as const;
    const local = { id: 'ollama:x', label: 'x', provider: 'ollama', source: 'ollama', unavailable: 'ollama_unreachable', plannerPicks: false } as const;
    const calls = signedInApi({ 'GET /models': list(fable, local), 'PUT /models/planner': list(fable, { ...local, plannerPicks: true }) });
    const { user } = renderApp('/settings');
    const off = await picksOf('Fable 9');
    expect(off).toBeDisabled();
    expect(off).toBeChecked();
    expect(off).toHaveAccessibleDescription('ใช้ไม่ได้: ปิดอยู่ เพราะอาจใช้ paid credit');
    await user.click(off);
    await user.click(await picksOf('x'));
    await waitFor(async () => expect(await picksOf('x')).toBeChecked());
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ id: 'ollama:x', on: true }]);
  });

  it('has the Fable switch, off, with the note about the one message that can cost money', async () => {
    const calls = signedInApi({ 'PUT /settings': putSettings });
    const { user } = renderApp('/settings');
    const fable = await screen.findByRole('switch', { name: 'plan ของฉันรวม Fable' });
    expect(fable).not.toBeChecked();
    expect(screen.getByText(/อาจเสียเงินได้ 1 message.*ปิด usage credits ใน claude\.ai/)).toBeInTheDocument();
    await user.click(fable);
    await user.click(screen.getByRole('button', { name: 'บันทึก' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ 'models.fable_included': true }));
  });
});

describe('settings helpers', () => {
  it('diffs a draft against the saved values', () => {
    expect(diffSettings(SETTINGS_DEFAULTS, { ...SETTINGS_DEFAULTS, 'ui.theme': 'light' })).toEqual({ 'ui.theme': 'light' });
    expect(diffSettings(SETTINGS_DEFAULTS, SETTINGS_DEFAULTS)).toEqual({});
  });

  it('merges Ollama options without duplicates', () => {
    expect(mergeOllamaOptions([{ id: 'ollama:a', label: 'A' }], ['a', 'b'])).toEqual([
      { id: 'ollama:a', label: 'A' },
      { id: 'ollama:b', label: 'b' },
    ]);
  });
});
