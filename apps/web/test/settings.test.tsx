import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SETTINGS_DEFAULTS } from '@harness/shared';
import { diffSettings, mergeOllamaOptions } from '@/pages/settings.tsx';
import { renderApp, settingsResponse, signedInApi } from './utils.tsx';
import type { FakeRequest } from './utils.tsx';

const putSettings = (req: FakeRequest) => settingsResponse(req.body as object);

describe('Settings page', () => {
  it('shows the values from the settings table and the read-only rows', async () => {
    signedInApi({ 'GET /settings': settingsResponse({ 'budget.task_usd': 3.5, 'planner.effort': 'high' }) });
    renderApp('/settings');
    expect(await screen.findByLabelText('Budget ต่อ task (USD)')).toHaveValue(3.5);
    expect(screen.getByLabelText('Effort')).toHaveValue('high');
    expect(screen.getByLabelText('Model')).toHaveValue('claude-opus-5-5');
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
