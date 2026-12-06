import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { errorResponse, healthResponse, renderApp, settingsResponse, signedInApi } from './utils.tsx';
import type { FakeRequest } from './utils.tsx';

const notSetUp = settingsResponse({ 'setup.completed': false });

describe('first-run wizard', () => {
  it('walks through Claude, Ollama, the first workspace and finishes', async () => {
    let workspaces: { id: string; name: string; summary: null; updatedAt: number }[] = [];
    let settings = notSetUp;
    const calls = signedInApi({
      'GET /settings': () => settings,
      'PUT /settings': (req: FakeRequest) => {
        settings = settingsResponse({ ...settings.values, ...(req.body as object) });
        return settings;
      },
      'GET /health?refresh=1': healthResponse(),
      'GET /ollama/models': {
        models: [{ name: 'qwen3-coder:30b', sizeBytes: 18_000_000_000, parameterSize: '30.5B', family: 'qwen3moe', modifiedAt: null }],
      },
      'GET /workspaces': () => ({ workspaces }),
      'POST /workspaces': (req: FakeRequest) => {
        const { name } = req.body as { name: string };
        workspaces = [{ id: 'w1', name, summary: null, updatedAt: 0 }];
        return Response.json({ workspace: workspaces[0], created: true, gitInitialized: true }, { status: 201 });
      },
    });
    const { router, user } = renderApp('/setup');

    // 1. Claude: health in plain words, and a re-check.
    expect(await screen.findByText('พบ token จะรู้ว่าใช้ได้จริงเมื่อเริ่ม session แรก')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'เช็คอีกครั้ง' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/health?refresh=1')).toBe(true));
    await user.click(screen.getByRole('button', { name: 'ถัดไป' }));

    // 2. Ollama: models from /api/tags.
    const job = await screen.findByLabelText('Model สำหรับ local job');
    await waitFor(() => expect(job.querySelectorAll('option')).toHaveLength(2));
    await user.selectOptions(job, 'ollama:qwen3-coder:30b');
    await user.click(screen.getByRole('button', { name: 'บันทึกแล้วไปต่อ' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        'ollama.job_model': 'ollama:qwen3-coder:30b',
        'ollama.worker_model': null,
      }),
    );

    // 3. Workspace: created by the runner through the API.
    const name = await screen.findByLabelText('ชื่อ workspace');
    expect(screen.getByRole('button', { name: 'ถัดไป' })).toBeDisabled();
    await user.type(name, 'Bad Name');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    await user.clear(name);
    await user.type(name, 'my-project');
    await user.click(screen.getByRole('button', { name: 'สร้าง' }));
    expect(await screen.findByText('สร้าง my-project แล้ว พร้อม git init')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST' && c.path === '/workspaces')?.body).toEqual({ name: 'my-project' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'ถัดไป' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'ถัดไป' }));

    // 4. Finish.
    await user.click(await screen.findByRole('button', { name: 'เริ่มใช้ Harness' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(settings.values['setup.completed']).toBe(true);
  });

  it('lets Ollama be skipped when it is unreachable', async () => {
    signedInApi({
      'GET /settings': notSetUp,
      'GET /health': healthResponse({}, { state: 'error', code: 'unreachable' }),
      'PUT /settings': notSetUp,
    });
    const { user } = renderApp('/setup');
    await user.click(await screen.findByRole('button', { name: 'ถัดไป' }));
    expect(await screen.findByText(/เปิด Ollama บน Windows/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Model สำหรับ local job')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'ข้ามไปก่อน' }));
    expect(await screen.findByLabelText('ชื่อ workspace')).toBeInTheDocument();
  });

  it('says so when the runner is offline while creating a workspace', async () => {
    signedInApi({
      'GET /settings': notSetUp,
      'PUT /settings': notSetUp,
      'POST /workspaces': errorResponse(503, 'runner_offline', 'Runner is not connected.'),
    });
    const { user } = renderApp('/setup');
    await user.click(await screen.findByRole('button', { name: 'ถัดไป' }));
    await user.click(await screen.findByRole('button', { name: 'ข้ามไปก่อน' }));
    await user.type(await screen.findByLabelText('ชื่อ workspace'), 'demo');
    await user.click(screen.getByRole('button', { name: 'สร้าง' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('runner ไม่ได้เชื่อมต่อ');
  });
});
