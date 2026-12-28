import { screen } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import type { PlanVersionDto, PlannerDto, PlannerError, SavePlanEditsRequest, TaskDetail } from '@harness/shared';
import { useUi } from '@/stores/ui.ts';
import { taskDetail } from './events.ts';
import { renderApp, signedInApi } from './utils.tsx';
import type { FakeRequest } from './utils.tsx';

/** A task being planned, for the Planner and Plan card tests (DESIGN.md "Plan card", "Planner"). */

class SilentSocket {
  onopen = null;
  onmessage = null;
  onclose = null;
  close(): void {}
}

/** No live socket, nothing selected before; real timers after each test. */
export function setUpPlanning(): void {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', SilentSocket);
    useUi.setState({ selectedSession: {} });
  });
  afterEach(() => vi.useRealTimers());
}

export const version = (overrides: Partial<PlanVersionDto> = {}): PlanVersionDto => {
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
export const planning = (planner: Partial<PlannerDto> = {}, plans: PlanVersionDto[] = []): TaskDetail => {
  const base = taskDetail();
  return {
    ...base,
    task: { ...base.task, status: 'planning' },
    sessions: [],
    nodes: [],
    planner: { state: 'drafting', model: 'claude-opus-5-5', effort: 'xhigh', startedAt: Date.now(), lastDraft: null, costUsd: 0.24, ...planner },
    plans,
  };
};

export const failed = (code: PlannerError['code'], message: string, { resetsAt = null, reason = null }: Partial<Pick<PlannerError, 'resetsAt' | 'reason'>> = {}) =>
  planning({ state: 'failed', lastDraft: { outcome: 'failed', error: { code, message, resetsAt, reason }, finishedAt: Date.now() } });

export const OUT_OF_TURNS = 'After the harness sent its answer back, the Planner again ran out of turns without a plan.';

/**
 * The task view of t1. `detail.current` is what app answers; a route can change it. The card's
 * saves are stored like app does: the edits, or null when they equal the plan.
 */
export function openTask(first: TaskDetail, extra: Record<string, unknown> = {}) {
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
    'PUT /plans/p1/edits': ({ body }: FakeRequest) => ({ ...(body as SavePlanEditsRequest), warnings: [] }),
    ...extra,
  });
  const view = renderApp('/tasks/t1');
  const posts = () => calls.filter((c) => c.method === 'POST').map(({ path, body }) => (body === undefined ? path : { path, body }));
  /** Every request that changes something, in order: saves and posts. */
  const writes = () => calls.filter((c) => c.method !== 'GET').map(({ method, path, body }) => ({ method, path, body }));
  return { ...view, detail, posts, writes };
}

export const plannerNode = () => screen.getByRole('button', { name: /^Planner/ });
export const composer = (purpose: 'ขอแผน' | 'แก้แผน') => screen.findByRole('textbox', { name: new RegExp(`ส่งถึง Planner เพื่อ${purpose}`) });
