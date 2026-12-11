import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanVersionDto, PlannerDto, PlannerError, TaskDetail } from '@harness/shared';
import { plannerErrorText } from '@/lib/error-text.ts';
import { formatClock, formatDuration, formatReset, formatTime } from '@/lib/format.ts';
import { useUi } from '@/stores/ui.ts';
import { taskDetail } from './events.ts';
import { errorResponse, renderApp, signedInApi } from './utils.tsx';
import type { FakeRequest } from './utils.tsx';

/** The Planner in the task view (DESIGN.md "Plan card", "Planner"). */

class SilentSocket {
  onopen = null;
  onmessage = null;
  onclose = null;
  close(): void {}
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', SilentSocket);
  useUi.setState({ selectedSession: {} });
});
afterEach(() => vi.useRealTimers());

const version = (overrides: Partial<PlanVersionDto> = {}): PlanVersionDto => {
  const base = taskDetail().plans[0]!;
  return {
    ...base,
    status: 'proposed',
    createdAt: new Date(2026, 11, 11, 14, 35).getTime(),
    plan: { ...base.plan, title: 'ปรับ README ให้อ่านง่าย', summary_th: 'writer แก้ README ทีละหัวข้อแล้วสรุปให้คุณ', main: { ...base.plan.main, budget_usd: 1.5 } },
    message: 'แก้ README ให้ชัดขึ้น',
    costUsd: 0.2,
    durationMs: 52_000,
    cacheHitRate: 0.1,
    ...overrides,
  };
};

/** A task in planning, with no session yet. */
const planning = (planner: Partial<PlannerDto> = {}, plans: PlanVersionDto[] = []): TaskDetail => {
  const base = taskDetail();
  return {
    ...base,
    task: { ...base.task, status: 'planning' },
    sessions: [],
    planner: { state: 'drafting', model: 'claude-opus-5-5', effort: 'xhigh', startedAt: Date.now(), lastDraft: null, costUsd: 0.24, ...planner },
    plans,
  };
};

const failed = (code: PlannerError['code'], message: string, { resetsAt = null, reason = null }: Partial<Pick<PlannerError, 'resetsAt' | 'reason'>> = {}) =>
  planning({ state: 'failed', lastDraft: { outcome: 'failed', error: { code, message, resetsAt, reason }, finishedAt: Date.now() } });

const OUT_OF_TURNS = 'After the harness sent its answer back, the Planner again ran out of turns without a plan.';

/** `detail.current` is what app answers; a route can change it. */
function openTask(first: TaskDetail, extra: Record<string, (req: FakeRequest) => unknown> = {}) {
  const detail = { current: first };
  const ok = () => Response.json({ ok: true }, { status: 202 });
  const calls = signedInApi({
    'GET /tasks/t1': () => detail.current,
    'GET /sessions/s1/events': { events: [], hasMore: false },
    'POST /tasks/t1/stop': ok,
    'POST /tasks/t1/cancel': ok,
    'POST /tasks/t1/planner/retry': ok,
    'POST /tasks/t1/planner/revise': ok,
    'POST /plans/p1/revise': ok,
    ...extra,
  });
  const view = renderApp('/tasks/t1');
  const posts = () => calls.filter((c) => c.method === 'POST').map(({ path, body }) => (body === undefined ? path : { path, body }));
  return { ...view, detail, posts };
}

const plannerNode = () => screen.getByRole('button', { name: /^Planner/ });
const composer = (purpose: 'ขอแผน' | 'แก้แผน') => screen.findByRole('textbox', { name: new RegExp(`ส่งถึง Planner เพื่อ${purpose}`) });

describe('a draft at work', () => {
  it('counts the time since the message was sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = new Date(2026, 11, 11, 12).getTime();
    vi.setSystemTime(now);
    openTask(planning({ startedAt: now - 42_000 }));
    expect(await screen.findByRole('status')).toHaveTextContent('กำลังร่างแผน…');
    expect(screen.getByText('00:42')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(1_000));
    expect(screen.getByText('00:43')).toBeInTheDocument();
  });

  it('Stop stops the task, there is no "close", and nothing is sent while it drafts', async () => {
    const { user, posts } = openTask(planning());
    await user.click(await screen.findByRole('button', { name: 'หยุดร่าง' }));
    await waitFor(() => expect(posts()).toEqual(['/tasks/t1/stop']));
    expect(screen.getByRole('button', { name: 'หยุดงาน' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'ปิดงาน' })).not.toBeInTheDocument();
    expect(plannerNode()).toHaveTextContent('กำลังร่างแผน');
    expect(plannerNode().querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'run');

    const box = await composer('ขอแผน');
    expect(box).toHaveAttribute('placeholder', 'รอ Planner ร่างเสร็จ หรือกด Stop ก่อนแล้วจึงส่ง');
    await user.type(box, 'ใช้ coder{Enter}');
    expect(screen.getByRole('button', { name: 'ส่งถึง Planner' })).toBeDisabled();
    expect(box).toHaveValue('ใช้ coder');
    expect(posts()).toEqual(['/tasks/t1/stop']);
  });
});

describe('a first draft without a plan', () => {
  it('out of turns: the card says so, and Retry, แก้แผน and Cancel work', async () => {
    const { user, posts } = openTask(failed('no_plan', OUT_OF_TURNS, { reason: 'max_turns' }));
    const card = within(await screen.findByRole('article', { name: 'Planner ใช้ turn หมดโดยไม่ได้แผน' }));
    expect(card.getByText(OUT_OF_TURNS)).toBeInTheDocument();
    expect(plannerNode()).toHaveTextContent('ไม่ได้แผน');
    expect(plannerNode().querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'err');
    expect(screen.queryByRole('button', { name: 'หยุดงาน' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'ปิดงาน' })).not.toBeInTheDocument();

    await user.click(card.getByRole('button', { name: 'ลองใหม่' }));
    await user.click(card.getByRole('button', { name: 'แก้แผน' }));
    const box = await composer('ขอแผน');
    expect(box).toHaveFocus();
    await user.keyboard('ใช้ coder ตัวเดียว{Enter}');
    await waitFor(() => expect(box).toHaveValue(''));
    await user.click(card.getByRole('button', { name: 'ยกเลิก' }));
    await waitFor(() =>
      expect(posts()).toEqual(['/tasks/t1/planner/retry', { path: '/tasks/t1/planner/revise', body: { feedback: 'ใช้ coder ตัวเดียว' } }, '/tasks/t1/cancel']),
    );
  });

  it('stopped: amber, and Ctrl+Enter on the card retries', async () => {
    const { user, posts } = openTask(planning({ state: 'stopped' }));
    const card = await screen.findByRole('article', { name: 'หยุดร่างแล้ว' });
    expect(card.querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'hold');
    expect(card).toHaveFocus();
    expect(plannerNode()).toHaveTextContent('หยุดร่างแล้ว');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts()).toEqual(['/tasks/t1/planner/retry']));
  });

  it('the plan limit: the reset time; the daily budget: a way to Settings', async () => {
    const resetsAt = new Date(2026, 11, 11, 18, 30).getTime();
    const { unmount } = openTask(failed('limited', 'The plan usage limit was reached.', { resetsAt }));
    const limited = await screen.findByRole('article', { name: 'ชน limit ของ plan' });
    expect(limited).toHaveTextContent(`รีเซ็ต ${formatReset(resetsAt)}`);
    unmount();

    openTask(failed('budget', 'day budget $5.00 reached ($5.02 used)', { reason: 'daily_cap' }));
    const budget = within(await screen.findByRole('article', { name: 'ถึง budget ต่อวัน' }));
    expect(budget.getByRole('link', { name: 'เปิด Settings' })).toHaveAttribute('href', '/settings');
  });

  it('keeps the typed text and shows the plan that has just arrived (409 plan_proposed), then revises it', async () => {
    const plan = version();
    const { user, detail, posts } = openTask(planning({ state: 'stopped' }), {
      'POST /tasks/t1/planner/revise': () => {
        detail.current = planning({ state: 'waiting' }, [plan]);
        return errorResponse(409, 'plan_proposed', 'A plan is waiting; revise that plan instead.');
      },
    });
    const box = await composer('ขอแผน');
    await user.type(box, 'เพิ่ม test ด้วย{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('แผนเพิ่งมาถึง ข้อความยังอยู่ในช่องพิมพ์');
    expect(await screen.findByRole('article', { name: 'แผนรอยืนยัน' })).toHaveTextContent('ปรับ README ให้อ่านง่าย');
    expect(box).toHaveValue('เพิ่ม test ด้วย');
    expect(await composer('แก้แผน')).toBe(box);

    await user.type(box, '{Enter}');
    await waitFor(() => expect(box).toHaveValue(''));
    expect(posts()).toEqual([
      { path: '/tasks/t1/planner/revise', body: { feedback: 'เพิ่ม test ด้วย' } },
      { path: '/plans/p1/revise', body: { feedback: 'เพิ่ม test ด้วย' } },
    ]);
  });
});

describe('a plan that waits', () => {
  it('shows the version, its budget, title and summary; Confirm starts main and shows it', async () => {
    const { user, detail, posts } = openTask(planning({ state: 'waiting' }, [version()]), {
      'POST /plans/p1/approve': () => {
        detail.current = taskDetail({}, { planner: { ...planning().planner, state: 'approved' }, plans: [version({ status: 'approved' })] });
        return { sessionId: 's1' };
      },
    });
    const card = within(await screen.findByRole('article', { name: 'แผนรอยืนยัน' }));
    expect(card.getByText(/v1 · budget รวม/)).toHaveTextContent('v1 · budget รวม $1.50');
    expect(card.getByText('writer แก้ README ทีละหัวข้อแล้วสรุปให้คุณ')).toBeInTheDocument();
    expect(plannerNode()).toHaveTextContent('รอคุณยืนยัน');
    expect(plannerNode().querySelector('[data-lamp]')).toHaveAttribute('data-lamp', 'need');

    await user.click(card.getByRole('button', { name: /ยืนยันแผน/ }));
    expect(await screen.findByRole('region', { name: 'Transcript' })).toBeInTheDocument();
    expect(posts()).toEqual([{ path: '/plans/p1/approve', body: {} }]);
    expect(screen.getByRole('button', { name: /^main/ })).toHaveAttribute('aria-pressed', 'true');
    expect(plannerNode()).toHaveTextContent('ยืนยัน v1 แล้ว');
  });

  it('while a new version is drafted, only Cancel works on the earlier plan', async () => {
    const { user, posts } = openTask(planning({ state: 'drafting' }, [version()]));
    const card = within(await screen.findByRole('article', { name: 'แผนรอยืนยัน' }));
    expect(card.getByText(/หยุดร่างก่อนจึงยืนยันหรือแก้แผนนี้ได้/)).toBeInTheDocument();
    expect(card.getByRole('button', { name: /ยืนยันแผน/ })).toBeDisabled();
    expect(card.getByRole('button', { name: 'แก้แผน' })).toBeDisabled();
    // Ctrl+Enter confirms neither, nor presses the focused button.
    act(() => card.getByRole('button', { name: 'ยกเลิก' }).focus());
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(posts()).toEqual([]);
    await user.click(card.getByRole('button', { name: 'ยกเลิก' }));
    await waitFor(() => expect(posts()).toEqual(['/tasks/t1/cancel']));
  });

  it('the strip and ⋯ show the model, effort, the last draft and the cost', async () => {
    const plan = version();
    const { user } = openTask(planning({ state: 'waiting' }, [plan]));
    const strip = await screen.findByRole('group', { name: 'สถานะของ Planner' });
    expect(strip).toHaveTextContent('Planner · Opus 5.5 · xhigh');
    await user.click(within(strip).getByRole('button', { name: 'รายละเอียดของ Planner' }));
    const details = within(await screen.findByRole('dialog', { name: 'รายละเอียดของ Planner' }));
    expect(details.getByText('Opus 5.5 · effort xhigh')).toBeInTheDocument();
    expect(details.getByText(new RegExp(`v1 เมื่อ .*${formatTime(plan.createdAt)} ใช้เวลา 52 วินาที`))).toBeInTheDocument();
    expect(details.getByText('$0.24')).toBeInTheDocument();
    expect(details.queryByRole('button', { name: 'หยุดร่าง' })).not.toBeInTheDocument();
  });
});

describe('after planning', () => {
  it('a cancelled task says so, has no composer and cannot be closed', async () => {
    const detail = planning({ state: 'cancelled' });
    openTask({ ...detail, task: { ...detail.task, status: 'cancelled' } });
    expect(await screen.findByText('ยกเลิกงานแล้ว')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'ปิดงาน' })).not.toBeInTheDocument();
  });

  it('the Planner of an approved task names the version, and the task can be closed', async () => {
    const { user } = openTask(taskDetail({ status: 'idle' }, { task: { ...taskDetail().task, status: 'idle' }, planner: { ...planning().planner, state: 'approved' }, plans: [version({ status: 'approved' })] }));
    await user.click(await screen.findByRole('button', { name: /^Planner/ }));
    expect(await screen.findByText('ยืนยันแผน v1 แล้ว')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ปิดงาน' })).toBeInTheDocument();
  });
});

describe('words', () => {
  it('the timer and how long a draft took', () => {
    expect(formatClock(42_400)).toBe('00:42');
    expect(formatClock(12 * 60_000 + 5_000)).toBe('12:05');
    expect(formatClock(3_723_000)).toBe('1:02:03');
    expect(formatClock(-5)).toBe('00:00');
    expect(formatDuration(52_000)).toBe('52 วินาที');
    expect(formatDuration(185_000)).toBe('3 นาที 05 วินาที');
    expect(formatDuration(120_000)).toBe('2 นาที');
  });

  it('each failed draft in Thai, per DESIGN.md "Plan card"', () => {
    const text = (code: PlannerError['code'], message = '', reason: PlannerError['reason'] = null) => plannerErrorText({ code, message, resetsAt: null, reason });
    // From the reason code, never from app's English message.
    expect(text('no_plan', 'does not parse', 'max_turns').title).toBe('Planner ใช้ turn หมดโดยไม่ได้แผน');
    expect(text('no_plan', 'ran out of turns', 'invalid_twice').title).toBe('Planner ตอบแผนที่อ่านไม่ได้ 2 ครั้ง');
    expect(text('no_plan', OUT_OF_TURNS).title).toBe('Planner ร่างไม่ได้แผน');
    const task = text('budget', 'day budget $5.00 reached', 'task_cap');
    expect(task).toMatchObject({ title: 'ถึง budget ของงาน', short: 'ถึง budget', settings: false });
    expect(task.help).toContain('สร้างงานใหม่ที่ budget สูงขึ้น');
    const day = text('budget', 'task budget $2.00 reached', 'daily_cap');
    expect(day).toMatchObject({ title: 'ถึง budget ต่อวัน', settings: true });
    expect(day.help).toContain('Settings');
    expect(text('budget', 'task budget $2.00 reached ($2.01 used)')).toEqual({ title: 'ถึง budget', short: 'ถึง budget', help: null, settings: false });
    expect(text('auth_mode_changed').help).toContain('ร่างต่อด้วย plan');
    expect(text('session_crashed')).toEqual({ title: 'ร่างแผนไม่สำเร็จ', short: 'ร่างไม่สำเร็จ', help: null });
  });
});
