import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  line: { kind: 'working', count: 2 },
  finishedAt: 0,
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

  const line = (value: TaskListItem['line']) => taskStatusText(task({ line: value }), NOW);
  const NOW = new Date(2026, 11, 30, 15, 0).getTime();

  it('writes a status line for a planning task by its Planner', () => {
    const planning = (plannerState: TaskListItem['plannerState']) => taskStatusText(task({ status: 'planning', plannerState, line: { kind: 'status' } }));
    expect(planning('waiting')).toBe('รอคุณยืนยันแผน');
    expect(planning('drafting')).toBe('Planner กำลังร่างแผน');
    expect(planning('stopped')).toBe('หยุดร่างแผนแล้ว');
    expect(planning('failed')).toBe('ร่างแผนไม่สำเร็จ');
  });

  it('names what waits for the user and in which session', () => {
    expect(line({ kind: 'needs', key: 'w2', card: 'tool', more: 0 })).toBe('w2 รอคุณอนุมัติ');
    expect(line({ kind: 'needs', key: 'main', card: 'question', more: 0 })).toBe('main รอคุณตอบ');
    expect(line({ kind: 'needs', key: 'w1', card: 'budget', more: 0 })).toBe('w1 หยุดที่ budget รอคุณ');
    expect(line({ kind: 'needs', key: 'x1', card: 'approve', more: 0 })).toBe('x1 รอคุณอนุมัติ');
    expect(line({ kind: 'needs', key: 'w3', card: 'start', more: 2 })).toBe('w3 รอคุณกดเริ่ม และอีก 2 ใบ');
  });

  it('names an error, a limit, who works, who was stopped and who has not started', () => {
    expect(line({ kind: 'error', goesOn: false })).toBe('ผิดพลาด');
    expect(line({ kind: 'error', goesOn: true })).toBe('main ผิดพลาด');
    expect(line({ kind: 'limit', key: 'main', resetsAt: new Date(2026, 11, 30, 18, 30).getTime(), goesOn: false })).toBe('main รอ limit รีเซ็ต 18:30');
    expect(line({ kind: 'limit', key: 'w1', resetsAt: null, goesOn: true })).toBe('w1 รอ limit รีเซ็ต');
    expect(line({ kind: 'working', count: 2 })).toBe('ทำงานอยู่ 2 session');
    expect(line({ kind: 'working', count: 0 })).toBe('ทำงานอยู่');
    expect(line({ kind: 'queued' })).toBe('รอคิว');
    expect(line({ kind: 'interrupted', keys: ['main'] })).toBe('ถูกขัดจังหวะ');
    expect(line({ kind: 'interrupted', keys: ['w1', 'w2'] })).toBe('w1, w2 ถูกขัดจังหวะ');
    expect(line({ kind: 'held', keys: ['D', 'E'] })).toBe('ยังไม่เริ่ม D, E');
  });

  it('says when a task finished: the time today, yesterday, else the date', () => {
    const over = (status: TaskListItem['status'], finishedAt: Date) =>
      taskStatusText(task({ status, line: { kind: status === 'idle' ? 'idle' : 'status' }, finishedAt: finishedAt.getTime() }), NOW);
    expect(over('done', new Date(2026, 11, 30, 14, 5))).toBe('เสร็จ 14:05');
    expect(over('done', new Date(2026, 11, 29, 23, 59))).toBe('เสร็จเมื่อวาน');
    expect(over('done', new Date(2026, 11, 3, 9, 0))).toBe('เสร็จ 3 ธ.ค.');
    expect(over('cancelled', new Date(2026, 11, 30, 14, 5))).toBe('ยกเลิก 14:05');
    expect(over('cancelled', new Date(2026, 11, 29, 14, 5))).toBe('ยกเลิกเมื่อวาน');
    expect(over('idle', new Date(2026, 11, 30, 14, 5))).toBe('ว่าง คุยต่อได้ เสร็จ 14:05');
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
      'GET /tasks': { tasks: [task({ id: 't1', title: 'ตั้ง lab' }), task({ id: 't2', title: 'แก้ bug', status: 'waiting', line: { kind: 'needs', key: 'w2', card: 'tool', more: 0 } })] },
      'GET /health': healthResponse({}, { state: 'error', code: 'unreachable' }),
    });
    renderApp('/');
    const rail = await screen.findByRole('complementary', { name: 'รายการงาน' });
    expect(await within(rail).findByText('ตั้ง lab')).toBeInTheDocument();
    expect(within(rail).getByText('w2 รอคุณอนุมัติ')).toBeInTheDocument();
    expect(await within(rail).findByText('Claude พบ token ใช้ limit ของ plan')).toBeInTheDocument();
    expect(within(rail).getByText('ต่อ Ollama ไม่ได้')).toBeInTheDocument();
  });

  it('shows a failed task red and an interrupted one amber', async () => {
    signedInApi({
      'GET /tasks': {
        tasks: [
          task({ id: 't1', title: 'งานที่ล้ม', status: 'idle', line: { kind: 'error', goesOn: false } }),
          task({ id: 't2', title: 'งานที่หยุด', status: 'idle', line: { kind: 'interrupted', keys: ['main'] } }),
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
