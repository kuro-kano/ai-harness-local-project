import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { taskLamp } from '@harness/shared';
import type { TaskListItem } from '@harness/shared';
import { claudeHealthText, healthLamp, ollamaHealthText } from '@/components/health-text.ts';
import { LAMP_LABEL, Lamp } from '@/components/lamp.tsx';
import { RailMeters } from '@/components/rail-meters.tsx';
import { taskStatusText } from '@/components/rail.tsx';
import { formatUpdated } from '@/lib/format.ts';
import { errorResponse, healthResponse, mockApi, renderApp, renderWithClient, signedInApi, usageResponse } from './utils.tsx';

const task = (overrides: Partial<TaskListItem>): TaskListItem => ({
  id: 't1',
  title: 'งานทดสอบ',
  status: 'running',
  createdAt: 0,
  workspaceName: 'demo',
  plannerState: 'approved',
  mainStatus: 'running',
  activeSessions: 2,
  costUsd: 0.4,
  budgetCapUsd: 2,
  ...overrides,
});

describe('status lamps', () => {
  it('labels every lamp, so colour never carries meaning alone', () => {
    for (const label of Object.values(LAMP_LABEL)) expect(label.length).toBeGreaterThan(0);
    const { container } = render(<Lamp lamp="need" />);
    const lamp = container.querySelector('[data-lamp]');
    expect(lamp).toHaveAttribute('data-lamp', 'need');
    expect(lamp).toHaveAttribute('aria-hidden', 'true');
  });

  it('maps health states to lamps', () => {
    expect(healthLamp('ok')).toBe('run');
    expect(healthLamp('warn')).toBe('hold');
    expect(healthLamp('error')).toBe('err');
    expect(healthLamp(undefined)).toBe('queue');
  });

  it('writes a status line for each task status', () => {
    expect(taskStatusText(task({ status: 'planning', plannerState: 'waiting' }))).toBe('รอคุณยืนยันแผน');
    expect(taskStatusText(task({ status: 'planning', plannerState: 'drafting' }))).toBe('Planner กำลังร่างแผน');
    expect(taskStatusText(task({ status: 'planning', plannerState: 'stopped' }))).toBe('หยุดร่างแผนแล้ว');
    expect(taskStatusText(task({ status: 'planning', plannerState: 'failed' }))).toBe('ร่างแผนไม่สำเร็จ');
    expect(taskLamp('planning', 'stopped', null)).toBe('hold');
    expect(taskLamp('planning', 'failed', null)).toBe('err');
    expect(taskStatusText(task({ status: 'cancelled', plannerState: 'cancelled' }))).toBe('ยกเลิกแล้ว');
    expect(taskStatusText(task({ status: 'running' }))).toBe('ทำงานอยู่ 2 session');
    expect(taskStatusText(task({ status: 'done' }))).toBe('เสร็จแล้ว');
    expect(taskLamp('planning', 'waiting', null)).toBe('need');
    expect(taskLamp('planning', 'drafting', null)).toBe('run');
  });

  it('says how the main session ended when nothing is at work', () => {
    const idle = (mainStatus: TaskListItem['mainStatus']) => taskStatusText(task({ status: 'idle', activeSessions: 0, mainStatus }));
    expect(idle('error')).toBe('ผิดพลาด');
    expect(idle('interrupted')).toBe('ถูกขัดจังหวะ');
    expect(idle('idle')).toBe('ว่าง คุยต่อได้');
    expect(taskStatusText(task({ status: 'running', activeSessions: 0, mainStatus: 'limited' }))).toBe('ถูกขัดจังหวะ');
    expect(taskStatusText(task({ status: 'done', mainStatus: 'error' }))).toBe('เสร็จแล้ว');
  });

  it('words health in Thai from the code, with the subscription caveat', () => {
    const h = healthResponse();
    expect(claudeHealthText(h.claude).long).toContain('จะรู้ว่าใช้ได้จริงเมื่อเริ่ม session แรก');
    const failed = healthResponse({ state: 'error', code: 'session_auth_failed' });
    expect(claudeHealthText(failed.claude).long).toContain('claude setup-token');
    expect(claudeHealthText({ ...failed.claude, mode: 'api_key' }).long).toContain('ANTHROPIC_API_KEY');
    const extra = healthResponse({ state: 'warn', code: 'unexpected_tools', detail: 'coder: Teleport' });
    expect(claudeHealthText(extra.claude).long).toContain('coder: Teleport');
    const old = healthResponse({}, { state: 'warn', code: 'too_old', version: '0.13.5' });
    expect(ollamaHealthText(old.ollama).long).toContain('0.14.0');
  });
});

describe('rail', () => {
  it('lists tasks with a lamp and a status line, and shows Claude and Ollama status', async () => {
    signedInApi({
      'GET /tasks': { tasks: [task({ id: 't1', title: 'ตั้ง lab' }), task({ id: 't2', title: 'แก้ bug', status: 'waiting' })] },
      'GET /health': healthResponse({}, { state: 'error', code: 'unreachable' }),
    });
    renderApp('/');
    const rail = await screen.findByRole('complementary', { name: 'รายการงาน' });
    expect(await within(rail).findByText('ตั้ง lab')).toBeInTheDocument();
    expect(within(rail).getByText('รอคุณ')).toBeInTheDocument();
    expect(await within(rail).findByText('Claude พบ token ใช้ limit ของ plan')).toBeInTheDocument();
    expect(within(rail).getByText('ต่อ Ollama ไม่ได้')).toBeInTheDocument();
  });

  it('shows a failed task red and an interrupted one amber', async () => {
    signedInApi({
      'GET /tasks': {
        tasks: [
          task({ id: 't1', title: 'งานที่ล้ม', status: 'idle', mainStatus: 'error' }),
          task({ id: 't2', title: 'งานที่หยุด', status: 'idle', mainStatus: 'interrupted' }),
        ],
      },
    });
    renderApp('/');
    const rail = await screen.findByRole('complementary', { name: 'รายการงาน' });
    const failed = await within(rail).findByRole('link', { name: /งานที่ล้ม/ });
    expect(failed).toHaveTextContent('ผิดพลาด');
    expect(failed.querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'err');
    const stopped = within(rail).getByRole('link', { name: /งานที่หยุด/ });
    expect(stopped).toHaveTextContent('ถูกขัดจังหวะ');
    expect(stopped.querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'hold');
  });
});

describe('rail meters by auth mode', () => {
  it('subscription: 5-hour and weekly plan limits', async () => {
    mockApi({
      'GET /usage': usageResponse({
        authMode: 'subscription',
        planLimits: [
          { window: 'five_hour', status: 'allowed', utilization: 0.42, resetsAt: Date.now() + 3_600_000, updatedAt: Date.now() },
          { window: 'seven_day', status: 'allowed', utilization: 61, resetsAt: null, updatedAt: Date.now() },
        ],
      }),
    });
    renderWithClient(<RailMeters />);
    const five = await screen.findByRole('meter', { name: 'Limit 5 ชั่วโมงที่ใช้ไป' });
    expect(five).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByRole('meter', { name: 'Limit รายสัปดาห์ที่ใช้ไป' })).toHaveAttribute('aria-valuenow', '61');
    expect(screen.queryByText('วันนี้')).not.toBeInTheDocument();
  });

  it('subscription before the first session: empty meters with a hint', async () => {
    mockApi({ 'GET /usage': usageResponse() });
    renderWithClient(<RailMeters />);
    expect(await screen.findAllByText('รู้หลัง session แรก')).toHaveLength(2);
  });

  it("API key: today's cost against the daily budget", async () => {
    mockApi({ 'GET /usage': usageResponse({ authMode: 'api_key', today: { date: '2026-12-06', costUsd: 1.25, capUsd: 5 } }) });
    renderWithClient(<RailMeters />);
    const meter = await screen.findByRole('meter', { name: 'ค่าใช้จ่ายวันนี้เทียบ budget ต่อวัน' });
    expect(meter).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByText('วันนี้')).toBeInTheDocument();
    expect(screen.queryByRole('meter', { name: 'Limit 5 ชั่วโมงที่ใช้ไป' })).not.toBeInTheDocument();
  });
});

describe('age of the plan limits', () => {
  const MINUTE = 60_000;
  const limits = (updatedAt: number, utilization = 0.42) =>
    usageResponse({
      planLimits: (['five_hour', 'seven_day'] as const).map((window) => ({ window, status: 'allowed', utilization, resetsAt: null, updatedAt })),
    });
  const button = () => screen.findByRole('button', { name: 'ดึง limit ล่าสุด' });
  const isStale = () => document.querySelector('[data-stale]')!.getAttribute('data-stale') === 'true';
  afterEach(() => vi.useRealTimers());

  it('writes the time, with the date when it was not today', () => {
    const at = new Date(2026, 11, 9, 9, 5).getTime();
    expect(formatUpdated(at, new Date(2026, 11, 9, 23, 59).getTime())).toBe('09:05');
    expect(formatUpdated(at, new Date(2026, 11, 10, 0, 1).getTime())).toBe('9 ธ.ค. 09:05');
  });

  it('dims the meters once the numbers are older than 15 minutes, without asking app again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = new Date(2026, 11, 9, 12).getTime();
    vi.setSystemTime(start);
    mockApi({ 'GET /usage': limits(start - 14 * MINUTE) });
    renderWithClient(<RailMeters />);
    expect(await screen.findByText('อัปเดตล่าสุด 11:46')).toBeInTheDocument();
    expect(isStale()).toBe(false);
    act(() => void vi.advanceTimersByTime(2 * MINUTE));
    expect(isStale()).toBe(true);
    expect(screen.getByText('อัปเดตล่าสุด 11:46')).toBeInTheDocument();
  });

  it('asks only on a click, shows that it runs and then the new numbers', async () => {
    let answer = (_: unknown) => {};
    const calls = mockApi({ 'GET /usage': limits(Date.now() - 60 * MINUTE), 'POST /usage/refresh': () => new Promise((resolve) => (answer = resolve)) });
    const refreshes = () => calls.filter((c) => c.path === '/usage/refresh');
    renderWithClient(<RailMeters />);
    const refresh = await button();
    expect(refresh).toHaveAttribute('title', 'ดึงตัวเลขล่าสุด ใช้ limit ของ plan เล็กน้อย');
    expect(isStale()).toBe(true);
    expect(refreshes()).toEqual([]);

    await userEvent.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute('aria-busy', 'true'));
    expect(refresh.querySelector('svg')).toHaveClass('animate-spin');
    await userEvent.click(refresh);
    expect(refreshes()).toHaveLength(1);

    answer(limits(Date.now(), 0.5));
    await waitFor(() => expect(screen.getByRole('meter', { name: 'Limit 5 ชั่วโมงที่ใช้ไป' })).toHaveAttribute('aria-valuenow', '50'));
    expect(isStale()).toBe(false);
    expect(refresh).toHaveAttribute('aria-busy', 'false');
    expect(refresh).toHaveFocus();
  });

  it('shows an error line and keeps the old numbers when it fails; a second try clears it', async () => {
    let works = false;
    mockApi({
      'GET /usage': limits(Date.now() - MINUTE),
      'POST /usage/refresh': () => (works ? limits(Date.now(), 0.5) : errorResponse(503, 'runner_offline', 'The runner is not connected')),
    });
    renderWithClient(<RailMeters />);
    await userEvent.click(await button());
    expect(await screen.findByRole('alert')).toHaveTextContent('runner ไม่ได้เชื่อมต่อ');
    expect(screen.getByRole('meter', { name: 'Limit 5 ชั่วโมงที่ใช้ไป' })).toHaveAttribute('aria-valuenow', '42');
    works = true;
    await userEvent.click(await button());
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('is there before the first session, and not in API key mode', async () => {
    mockApi({ 'GET /usage': usageResponse() });
    const { unmount } = renderWithClient(<RailMeters />);
    expect(await button()).toBeInTheDocument();
    expect(screen.getByText('ยังไม่มีข้อมูล')).toBeInTheDocument();
    unmount();
    mockApi({ 'GET /usage': usageResponse({ authMode: 'api_key' }) });
    renderWithClient(<RailMeters />);
    expect(await screen.findByText('วันนี้')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
