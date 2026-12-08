import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PendingApproval, SessionDto, ToolApprovalRequest } from '@harness/shared';
import { taskDetail } from './events.ts';
import { errorResponse, renderApp, settingsResponse, signedInApi } from './utils.tsx';

const base = { id: 'a1', taskId: 't1', sessionId: 's1', createdAt: 0 };
const toolCard = (request: Partial<ToolApprovalRequest> = {}, id = 'a1'): PendingApproval => ({
  ...base,
  id,
  kind: 'tool',
  request: {
    toolUseId: `call-${id}`,
    toolName: 'Bash',
    input: { command: 'npm install jose', description: 'Install jose' },
    title: null,
    description: null,
    decisionReason: null,
    blockedPath: null,
    alwaysRules: ['Bash(npm install jose)'],
    defaultToNo: false,
    ...request,
  },
});

/** The Task view with these cards. An answered card disappears, like in app. */
async function show(cards: PendingApproval[], sessionOverrides: Partial<SessionDto> = { status: 'waiting' }, extra: Parameters<typeof signedInApi>[0] = {}) {
  let pending = cards;
  const calls = signedInApi({
    'GET /tasks/t1': () => taskDetail(sessionOverrides, { pendingApprovals: pending }),
    'GET /sessions/s1/events': { events: [], hasMore: false },
    ...Object.fromEntries(
      cards.map((c) => [
        `POST /approvals/${c.id}`,
        () => {
          pending = pending.filter((p) => p.id !== c.id);
          return { ok: true };
        },
      ]),
    ),
    ...Object.fromEntries(['interrupt', 'resume'].map((action) => [`POST /sessions/s1/${action}`, { ok: true }])),
    ...extra,
  });
  const view = renderApp('/tasks/t1');
  const tray = within(await screen.findByRole('region', { name: 'การ์ด' }));
  const posts = () => calls.filter((c) => c.method === 'POST').map(({ path, body }) => ({ path, body }));
  return { ...view, tray, posts };
}

const answered = (body: object, id = 'a1') => ({ path: `/approvals/${id}`, body });
const ALLOW = { name: 'อนุญาตครั้งนี้' };
const ALWAYS = { name: 'อนุญาตเสมอสำหรับ coder' };
const DENY = { name: 'ไม่อนุญาต' };

describe('approval card', () => {
  it.each([
    [ALLOW, 'allow_once'],
    [ALWAYS, 'allow_always'],
    [DENY, 'deny'],
  ])('%o sends %s once and the card goes', async (button, decision) => {
    const { tray, posts, user } = await show([toolCard()]);
    expect(tray.getByRole('article', { name: 'main coder ขอรันคำสั่ง' })).toHaveTextContent('npm install jose');
    expect(tray.getByText('Bash(npm install jose)')).toBeInTheDocument();
    await user.dblClick(tray.getByRole('button', button));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'การ์ด' })).not.toBeInTheDocument());
    expect(posts()).toEqual([answered({ kind: 'tool', decision })]);
  });

  it('has no "always" when app offers no rule', async () => {
    const { tray } = await show([toolCard({ alwaysRules: null })]);
    expect(tray.getByRole('button', ALLOW)).toBeInTheDocument();
    expect(tray.getByRole('button', DENY)).toBeInTheDocument();
    expect(tray.queryByRole('button', { name: /เสมอ/ })).not.toBeInTheDocument();
    expect(tray.queryByText(/กฎที่จะเก็บ/)).not.toBeInTheDocument();
  });

  it('takes the focus itself, so Enter and Space do nothing and Ctrl+Enter allows', async () => {
    const { tray, posts, user } = await show([toolCard()]);
    expect(tray.getByRole('article')).toHaveFocus();
    await user.keyboard('{Enter} ');
    expect(posts()).toEqual([]);
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts()).toEqual([answered({ kind: 'tool', decision: 'allow_once' })]));
  });

  it('defaultToNo: Deny has the focus and Ctrl+Enter does not allow, wherever the focus is', async () => {
    const { tray, posts, user } = await show([toolCard({ defaultToNo: true })]);
    expect(tray.getByRole('button', DENY)).toHaveFocus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    tray.getByRole('button', ALLOW).focus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    tray.getByRole('button', ALWAYS).focus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(posts()).toEqual([]);
    tray.getByRole('button', DENY).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(posts()).toEqual([answered({ kind: 'tool', decision: 'deny' })]));
  });

  it('Ctrl+Enter answers one card, and the next one gets the focus', async () => {
    const { tray, posts, user } = await show([toolCard(), toolCard({ defaultToNo: true, input: { command: 'rm -rf dist' } }, 'a2')]);
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(tray.getAllByRole('article')).toHaveLength(1));
    expect(tray.getByRole('button', DENY)).toHaveFocus();
    expect(posts()).toEqual([answered({ kind: 'tool', decision: 'allow_once' })]);
  });

  it('shows where a call leaves the workspace and what a file card changes', async () => {
    const input = { file_path: '/workspaces/other/a.txt', old_string: 'old line', new_string: 'new line' };
    const { tray } = await show([toolCard({ toolName: 'Edit', input, blockedPath: '/workspaces/other/a.txt', alwaysRules: null })]);
    expect(tray.getByRole('article', { name: 'main coder ขอแก้ไฟล์' })).toHaveTextContent(/− old line\+ new line.*นอก workspace: \/workspaces\/other\/a.txt/);
  });

  it('says why an answer was refused and lets the user try again', async () => {
    const { tray, user } = await show([toolCard()], { status: 'waiting' }, { 'POST /approvals/a1': () => errorResponse(409, 'runner_offline') });
    await user.click(tray.getByRole('button', ALLOW));
    expect(await tray.findByRole('alert')).toHaveTextContent('runner ไม่ได้เชื่อมต่อ');
    expect(tray.getByRole('button', ALLOW)).toBeEnabled();
  });

  it('does not take the focus from a message that is being typed', async () => {
    let cards: PendingApproval[] = [];
    signedInApi({ 'GET /tasks/t1': () => taskDetail({}, { pendingApprovals: cards }), 'GET /sessions/s1/events': { events: [], hasMore: false }, 'POST /tasks/t1/stop': { ok: true } });
    const { user, refresh } = renderApp('/tasks/t1');
    const composer = await screen.findByRole('textbox', { name: /ส่งถึง main/ });
    await user.type(composer, 'one more thing');
    cards = [toolCard({ defaultToNo: true })];
    await refresh();
    expect(await screen.findByRole('article')).toBeInTheDocument();
    expect(composer).toHaveFocus();
  });
});

describe('question card', () => {
  const questions = [
    { question: 'Which library?', header: 'Library', multiSelect: false, options: [{ label: 'jose', description: 'Small' }, { label: 'jsonwebtoken', description: '' }] },
    { question: 'Which tests?', header: 'Tests', multiSelect: true, options: [{ label: 'unit', description: '' }, { label: 'e2e', description: '' }] },
  ];
  const card: PendingApproval = { ...base, kind: 'question', request: { toolUseId: 'q', questions } };

  it('sends one label, several for multi-select, and typed text', async () => {
    const { tray, posts, user } = await show([card]);
    const send = tray.getByRole('button', { name: 'ส่งคำตอบ' });
    expect(send).toBeDisabled();
    await user.click(tray.getByRole('button', { name: /^jose/ }));
    await user.click(tray.getByRole('button', { name: 'jsonwebtoken' }));
    expect(tray.getByRole('button', { name: /^jose/ })).toHaveAttribute('aria-pressed', 'false');
    expect(send).toBeDisabled();
    await user.click(tray.getByRole('button', { name: 'unit' }));
    await user.type(tray.getByRole('textbox', { name: 'ตอบเอง: Which tests?' }), ' smoke ');
    await user.click(send);
    await waitFor(() => expect(posts()).toEqual([answered({ kind: 'question', answers: { 'Which library?': ['jsonwebtoken'], 'Which tests?': ['unit', 'smoke'] } })]));
  });

  it('typed text replaces the option when only one answer is allowed', async () => {
    const { tray, posts, user } = await show([{ ...card, request: { toolUseId: 'q', questions: [questions[0]!] } }]);
    await user.click(tray.getByRole('button', { name: /^jose/ }));
    await user.type(tray.getByRole('textbox'), 'paseto');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts()).toEqual([answered({ kind: 'question', answers: { 'Which library?': ['paseto'] } })]));
  });
});

describe('budget card', () => {
  const budget = (...scopes: ('session' | 'task' | 'day')[]): PendingApproval => ({
    ...base,
    kind: 'budget',
    request: { exceeded: scopes.map((scope) => ({ scope, capUsd: 2, usedUsd: 2.03 })) },
  });

  it('adds the typed amount and continues', async () => {
    const { tray, posts, user } = await show([budget('session', 'task')]);
    expect(tray.getByRole('article', { name: 'main coder หยุดที่ budget: ของ session, ของงาน' })).toHaveTextContent('$2.03 จาก $2.00');
    const amount = tray.getByRole('textbox', { name: 'เพิ่ม (USD)' });
    expect(tray.getByRole('button', { name: 'เพิ่ม $1.00 แล้วทำต่อ' })).toBeEnabled();
    await user.clear(amount);
    await user.type(amount, '0');
    expect(tray.getByRole('button', { name: /แล้วทำต่อ/ })).toBeDisabled();
    await user.type(amount, '.5');
    await user.click(tray.getByRole('button', { name: 'เพิ่ม $0.50 แล้วทำต่อ' }));
    await waitFor(() => expect(posts()).toEqual([answered({ kind: 'budget', decision: 'add', amountUsd: 0.5 })]));
  });

  it('daily cap: no "add", also not together with another cap; Settings and stop instead', async () => {
    const { tray, posts, user } = await show([budget('task', 'day')]);
    expect(tray.queryByRole('button', { name: /แล้วทำต่อ/ })).not.toBeInTheDocument();
    expect(tray.queryByRole('textbox')).not.toBeInTheDocument();
    expect(tray.getByRole('link', { name: 'ไปที่ Settings' })).toHaveAttribute('href', '/settings');
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(posts()).toEqual([]);
    // Resume is how it goes on after the cap was raised.
    await user.click(screen.getByRole('button', { name: 'รายละเอียดของ main' }));
    expect(within(await screen.findByRole('dialog')).getByRole('button', { name: 'ทำต่อ' })).toBeEnabled();
    await user.keyboard('{Escape}');
    await user.click(tray.getByRole('button', { name: 'หยุด' }));
    await waitFor(() => expect(posts()).toEqual([answered({ kind: 'budget', decision: 'stop' })]));
  });
});

describe('cards of a session that stopped', () => {
  const resetsAt = Date.now() + 3_600_000;

  it('plan limit: the window and the reset time, and it continues by itself', async () => {
    const { tray, posts, user } = await show([], { status: 'limited', limit: { window: 'five_hour', resetsAt, extraUsage: false } });
    expect(tray.getByRole('article', { name: 'main coder ชน limit 5 ชั่วโมงของ plan' })).toHaveTextContent(/รีเซ็ต/);
    expect(await tray.findByText(/ระบบจะทำต่อเองเมื่อ limit reset/)).toBeInTheDocument();
    expect(tray.queryByText(/extra usage/)).not.toBeInTheDocument();
    await user.click(tray.getByRole('button', { name: 'ไม่ต้องทำต่อเอง' }));
    await waitFor(() => expect(posts().map((p) => p.path)).toEqual(['/sessions/s1/interrupt']));
  });

  it.each([
    ['auto-resume is off', { 'limits.auto_resume': false }, resetsAt],
    ['Claude uses an API key now', { 'claude.auth_mode': 'api_key' }, resetsAt],
    ['the reset time is unknown', {}, null],
  ] as const)('plan limit: waits for the user when %s', async (_why, values, at) => {
    const limited = { status: 'limited', limit: { window: null, resetsAt: at, extraUsage: true } } as const;
    const { tray, posts, user } = await show([], limited, { 'GET /settings': settingsResponse(values) });
    expect(tray.getByText(/กดทำต่อเองหลัง limit reset/)).toBeInTheDocument();
    expect(tray.getByText(/extra usage/)).toBeInTheDocument();
    await user.click(tray.getByRole('button', { name: 'ทำต่อ' }));
    await waitFor(() => expect(posts().map((p) => p.path)).toEqual(['/sessions/s1/resume']));
  });

  it('error: what happened, the detail, and "try again"', async () => {
    const { tray, posts, user } = await show([], { status: 'error', lastError: { code: 'api_error', message: '529 overloaded' } });
    expect(tray.getByRole('article', { name: 'main coder หยุดเพราะ API ตอบ error' })).toHaveTextContent('529 overloaded');
    await user.click(tray.getByRole('button', { name: 'ลองต่อ' }));
    await waitFor(() => expect(posts().map((p) => p.path)).toEqual(['/sessions/s1/resume']));
  });

  it('interrupted: resume', async () => {
    const { tray, posts, user } = await show([], { status: 'interrupted' });
    await user.click(tray.getByRole('button', { name: 'ทำต่อ' }));
    await waitFor(() => expect(posts().map((p) => p.path)).toEqual(['/sessions/s1/resume']));
  });
});
