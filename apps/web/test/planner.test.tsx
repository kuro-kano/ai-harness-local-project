import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PlannerError } from '@harness/shared';
import { ApiRequestError, api } from '@/lib/api.ts';
import { errorText, plannerErrorText } from '@/lib/error-text.ts';
import { formatClock, formatDuration, formatReset, formatTime } from '@/lib/format.ts';
import { taskDetail } from './events.ts';
import { OUT_OF_TURNS, composer, failed, openTask, planning, plannerNode, setUpPlanning, version } from './planning.ts';
import { errorResponse, mockApi, untilItTakesClicks } from './utils.tsx';

/** The Planner in the task view (DESIGN.md "Plan card", "Planner"). The card's own parts are in plan-card.test.tsx. */

setUpPlanning();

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
    const card = within(await screen.findByRole('article', { name: 'แผนรอยืนยัน' }));
    expect(card.getByRole('textbox', { name: 'ชื่องาน' })).toHaveValue('ปรับ README ให้อ่านง่าย');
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
    await waitFor(() => expect(strip).toHaveTextContent('Planner · Opus 5.5 · xhigh'));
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

  it('closing a task that another tab cancelled says so in Thai', async () => {
    const { user } = openTask(taskDetail({ status: 'idle' }, { task: { ...taskDetail().task, status: 'idle' } }), {
      'POST /tasks/t1/done': () => errorResponse(409, 'task_cancelled', 'The task was cancelled.'),
    });
    const close = await screen.findByRole('button', { name: 'ปิดงาน' });
    await untilItTakesClicks();
    await user.click(close);
    expect(await screen.findByRole('alert')).toHaveTextContent('งานนี้ยกเลิกแล้ว ปิดงานไม่ได้');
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

  it('closing a task while it is planned or after it was cancelled, in Thai (DESIGN.md "ปิดงานระหว่างวางแผน")', () => {
    expect(errorText(new ApiRequestError(409, 'task_planning', 'The task is being planned. Cancel it or confirm a plan.'))).toBe(
      'งานยังอยู่ระหว่างวางแผน ยกเลิกหรือยืนยันแผนก่อน',
    );
    expect(errorText(new ApiRequestError(409, 'task_cancelled', 'The task was cancelled.'))).toBe('งานนี้ยกเลิกแล้ว ปิดงานไม่ได้');
  });

  it('an error answer keeps its list of details, and only a list of strings', async () => {
    mockApi({
      'POST /plans/p1/approve': errorResponse(400, 'plan_invalid', 'The plan does not pass its checks.', ['main: model "x" is not in the list of models']),
      'POST /plans/p2/approve': errorResponse(400, 'plan_invalid', 'The plan does not pass its checks.', [{ path: 'main' }]),
      'POST /tasks/t1/done': errorResponse(409, 'task_active', 'Stop the task first.'),
    });
    const refused = async (path: string): Promise<ApiRequestError> => {
      try {
        await api(path, { method: 'POST', body: {} });
      } catch (error) {
        if (error instanceof ApiRequestError) return error;
      }
      throw new Error(`${path} was not refused`);
    };
    expect(await refused('/plans/p1/approve')).toMatchObject({ status: 400, code: 'plan_invalid', details: ['main: model "x" is not in the list of models'] });
    expect((await refused('/plans/p2/approve')).details).toEqual([]);
    expect((await refused('/tasks/t1/done')).details).toEqual([]);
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
