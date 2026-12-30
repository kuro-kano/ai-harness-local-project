import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDetail, AgentDto, AgentIssue } from '@harness/shared';
import type { AgentEditorProps } from '@/components/agent-editor.tsx';
import { fileTree } from '@/lib/file-tree.ts';
import { useUi } from '@/stores/ui.ts';
import { taskDetail } from './events.ts';
import { errorResponse, renderApp, settingsResponse, signedInApi } from './utils.tsx';

// Monaco needs a real browser. The page's own logic is what is tested here.
vi.mock('@/components/agent-editor.tsx', () => ({
  default: ({ value, label, issues, onChange }: AgentEditorProps) => (
    <textarea aria-label={label} data-markers={issues.map((i) => i.line).join()} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

beforeEach(() => useUi.setState({ agentDrafts: {} }));

const agent = (name: string, overrides: Partial<AgentDto> = {}, role: 'main' | 'worker' | 'both' = 'both'): AgentDto => ({
  name,
  state: 'valid',
  issues: [],
  frontmatter: {
    name, description: `About ${name}.`, role, model: 'claude-sonnet-5-5', effort: 'high', system_prompt: 'custom',
    tools: ['Read'], allow: [], deny: [], permission_mode: 'default', mcp: [], budget_usd: 1,
  },
  ...overrides,
});
const workspaces = { workspaces: ['demo', 'site'].map((name, i) => ({ id: `w${i + 1}`, name, summary: null, updatedAt: 0 })) };

describe('New task', () => {
  const agents = { agents: [agent('coder'), agent('assistant'), agent('reviewer', {}, 'worker'), agent('broken', { state: 'error', frontmatter: null }), agent('warned', { state: 'warning' })] };
  const start = (extra: Parameters<typeof signedInApi>[0] = {}, path = '/new') => {
    const calls = signedInApi({
      'GET /agents': agents,
      'GET /workspaces': workspaces,
      'GET /settings': settingsResponse({ 'budget.task_usd': 3 }),
      'POST /tasks': () => Response.json({ taskId: 't1', sessionId: 's1' }, { status: 201 }),
      'GET /tasks/t1': taskDetail(),
      'GET /sessions/s1/events': { events: [], hasMore: false },
      ...extra,
    });
    return { ...renderApp(path), posts: () => calls.filter((c) => c.method === 'POST') };
  };

  it('drafts a plan by default: the effort from Settings, no agent, and opens the task', async () => {
    const { user, router, posts } = start({ 'GET /settings': settingsResponse({ 'budget.task_usd': 3, 'planner.effort': 'high' }) });
    const request = await screen.findByRole('textbox', { name: 'อยากให้ทำอะไร' });
    expect(request).toHaveFocus();
    expect(screen.getByRole('switch', { name: 'ข้าม Planner' })).not.toBeChecked();
    expect(screen.queryByRole('combobox', { name: 'Agent' })).not.toBeInTheDocument();
    const effort = screen.getByRole('group', { name: 'Planner effort' });
    expect(within(effort).getByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
    expect(effort).toHaveAccessibleDescription('เร็วและถูกกว่า เหมาะกับงานตรงไปตรงมา');
    expect(screen.getByRole('textbox', { name: /Budget/ })).toHaveValue('3.00');
    expect(await screen.findByText(/Planner ใช้ Opus 5.5/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /ร่างแผน/ })).toBeDisabled();

    await user.click(within(effort).getByRole('button', { name: 'xhigh' }));
    expect(effort).toHaveAccessibleDescription('ร่างละเอียดที่สุด เหมาะกับงานหลายขั้น');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), 'site');
    await user.type(request, 'create hello.txt');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/tasks/t1'));
    expect(posts()).toEqual([{ method: 'POST', path: '/tasks', body: { request: 'create hello.txt', workspaceId: 'w2', budgetUsd: 3, plannerEffort: 'xhigh' } }]);
  });

  it('lists the agents the Planner can choose from: every one that is ready, workers too', async () => {
    start();
    const list = within(await screen.findByRole('region', { name: 'Agents ที่ Planner เลือกได้' }));
    expect(list.getAllByRole('listitem').map((li) => li.firstChild?.textContent)).toEqual(['coder', 'assistant', 'reviewer']);
    expect(list.getAllByRole('listitem')[0]).toHaveTextContent('About coder.');
    await waitFor(() => expect(list.getAllByRole('listitem')[0]).toHaveTextContent('Sonnet 5.5'));
    expect(list.getByText(/อีก 1 agent มีคำเตือน/)).toBeInTheDocument();
    expect(list.getByRole('link', { name: 'จัดการ agents' })).toHaveAttribute('href', '/agents');
  });

  it('counts a worker with a warning, and lists none when no agent that is ready can be main', async () => {
    start({ 'GET /agents': { agents: [agent('coder', { state: 'warning' }), agent('local-helper', { state: 'warning' }, 'worker'), agent('reviewer', {}, 'worker')] } });
    const list = within(await screen.findByRole('region', { name: 'Agents ที่ Planner เลือกได้' }));
    expect(list.queryAllByRole('listitem')).toEqual([]);
    expect(list.getByText(/ยังไม่มี agent ที่ Planner ให้เป็น main ได้/)).toBeInTheDocument();
    expect(list.getByText(/อีก 2 agent มีคำเตือน/)).toBeInTheDocument();
  });

  it('skip Planner: the agent instead of the effort, and the task starts at once', async () => {
    const { user, router, posts } = start();
    const request = await screen.findByRole('textbox', { name: 'อยากให้ทำอะไร' });
    await user.click(screen.getByText('ข้าม Planner'));
    expect(screen.getByRole('switch', { name: 'ข้าม Planner' })).toBeChecked();
    expect(screen.queryByRole('group', { name: 'Planner effort' })).not.toBeInTheDocument();
    const agentSelect = screen.getByRole('combobox', { name: 'Agent' });
    expect(within(agentSelect).getAllByRole('option').map((o) => o.textContent)).toEqual(['coder', 'assistant', 'warned']);
    expect(agentSelect).toHaveValue('assistant');
    expect(screen.getByText('เริ่มทันทีด้วย agent ที่เลือก ไม่มีค่าร่างแผน')).toBeInTheDocument();

    await user.selectOptions(agentSelect, 'coder');
    await user.type(request, 'create hello.txt');
    await user.click(screen.getByRole('button', { name: /เริ่มงาน/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/tasks/t1'));
    expect(posts()).toEqual([{ method: 'POST', path: '/tasks', body: { request: 'create hello.txt', workspaceId: 'w1', skipPlanner: true, agent: 'coder', budgetUsd: 3 } }]);
  });

  it('takes the switch from Settings, and Ctrl+Enter works from it', async () => {
    const { user, posts } = start({ 'GET /settings': settingsResponse({ 'planner.skip_by_default': true }) });
    await user.type(await screen.findByRole('textbox', { name: 'อยากให้ทำอะไร' }), 'x');
    const skip = screen.getByRole('switch', { name: 'ข้าม Planner' });
    expect(skip).toBeChecked();
    expect(screen.getByRole('button', { name: /เริ่มงาน/ })).toBeEnabled();
    await user.click(skip);
    expect(screen.getByRole('button', { name: /ร่างแผน/ })).toBeEnabled();
    expect(skip).toHaveFocus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ request: 'x', workspaceId: 'w1', budgetUsd: 5, plannerEffort: 'xhigh' });
  });

  it('refuses a budget that is not an amount, and takes the workspace from the link', async () => {
    const { user, posts } = start({}, '/new?workspace=site');
    await user.type(await screen.findByRole('textbox', { name: 'อยากให้ทำอะไร' }), 'x');
    expect(screen.getByRole('combobox', { name: 'Workspace' })).toHaveValue('w2');
    const budget = screen.getByRole('textbox', { name: /Budget/ });
    for (const bad of ['0', '-1', '1001', '1e2', 'abc']) {
      await user.clear(budget);
      await user.type(budget, bad);
      expect(screen.getByRole('button', { name: /ร่างแผน/ })).toBeDisabled();
    }
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(posts()).toEqual([]);
  });

  it('keeps the request when the task cannot start', async () => {
    const { user } = start({ 'POST /tasks': () => errorResponse(503, 'runner_offline') });
    const request = await screen.findByRole('textbox', { name: 'อยากให้ทำอะไร' });
    await user.type(request, 'x');
    await user.click(screen.getByRole('button', { name: /ร่างแผน/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ส่งให้ Planner ไม่ได้: runner ไม่ได้เชื่อมต่อ');
    expect(request).toHaveValue('x');
    await user.click(screen.getByText('ข้าม Planner'));
    await user.click(screen.getByRole('button', { name: /เริ่มงาน/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('เริ่มงานไม่ได้: runner ไม่ได้เชื่อมต่อ'));
  });

  it('sends the user to Workspaces when there is none', async () => {
    start({ 'GET /workspaces': { workspaces: [] } });
    expect(await screen.findByText('ยังไม่มี workspace')).toBeInTheDocument();
  });
});

describe('Agents', () => {
  const files: Record<string, string> = {};
  /** Like app: "bad" is an error on line 3, "hm" a warning. */
  const check = (content: string): { state: AgentDto['state']; issues: AgentIssue[] } => {
    if (content.includes('bad')) return { state: 'error', issues: [{ severity: 'error', message: 'role is wrong', line: 3 }] };
    if (content.includes('hm')) return { state: 'warning', issues: [{ severity: 'warning', message: 'no such model', line: null }] };
    return { state: 'valid', issues: [] };
  };
  const detail = (name: string): AgentDetail | Response => {
    const content = files[name];
    return content === undefined ? errorResponse(404, 'agent_not_found') : { ...agent(name, check(content)), content };
  };
  const start = (path: string) => {
    for (const name of Object.keys(files)) delete files[name];
    Object.assign(files, { coder: 'coder text', reviewer: 'reviewer text bad' });
    const names = ['coder', 'reviewer', 'fresh'];
    const calls = signedInApi({
      'GET /agents': () => ({ agents: Object.keys(files).map((n) => agent(n, check(files[n]!))) }),
      'POST /agents/validate': ({ body }: { body: unknown }) => check((body as { content: string }).content),
      ...Object.fromEntries(names.map((n) => [`GET /agents/${n}`, () => detail(n)])),
      ...Object.fromEntries(
        names.map((n) => [
          `PUT /agents/${n}`,
          ({ body }: { body: unknown }) => {
            files[n] = (body as { content: string }).content;
            return detail(n);
          },
        ]),
      ),
    });
    return { ...renderApp(path), saves: () => calls.filter((c) => c.method === 'PUT') };
  };
  const editor = (name: string) => screen.findByRole('textbox', { name: `AGENT.md ของ ${name}` });
  const saveButton = () => screen.getByRole('button', { name: 'บันทึก' });

  it('lists every agent with its state', async () => {
    start('/agents');
    const list = within(await screen.findByRole('navigation', { name: 'รายการ agent' }));
    const coder = await list.findByRole('link', { name: /coder/ });
    await waitFor(() => expect(coder).toHaveTextContent('ใช้ได้, both, Sonnet 5.5'));
    expect(list.getByRole('link', { name: /reviewer/ })).toHaveTextContent('มีข้อผิดพลาด');
    expect(screen.getByText(/มีผลกับ session ใหม่เท่านั้น/)).toBeInTheDocument();
  });

  it('marks the line of an error and cannot be saved until it is gone', async () => {
    const { user, saves } = start('/agents/coder');
    const text = await editor('coder');
    expect(await screen.findByText('ไม่พบปัญหา')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    await user.type(text, ' bad');
    expect(await screen.findByText(/บรรทัด 3: role is wrong/)).toBeInTheDocument();
    expect(text).toHaveAttribute('data-markers', '3');
    expect(saveButton()).toBeDisabled();

    await user.clear(text);
    await user.type(text, 'hm');
    // Not before this exact text was checked.
    expect(saveButton()).toBeDisabled();
    expect(await screen.findByText(/no such model/)).toBeInTheDocument();
    await user.click(saveButton());
    expect(await screen.findByText(/บันทึกแล้ว/)).toBeInTheDocument();
    expect(saves()).toMatchObject([{ path: '/agents/coder', body: { content: 'hm' } }]);
    expect(useUi.getState().agentDrafts).toEqual({});
  });

  it('keeps a draft while another agent is open, and can throw it away', async () => {
    const { user } = start('/agents/coder');
    await user.type(await editor('coder'), '!');
    await user.click(screen.getByRole('link', { name: /reviewer/ }));
    expect(await editor('reviewer')).toHaveValue('reviewer text bad');
    const link = screen.getByRole('link', { name: /coder/ });
    expect(link).toHaveTextContent('ยังไม่บันทึก');
    await user.click(link);
    expect(await editor('coder')).toHaveValue('coder text!');
    await user.click(screen.getByRole('button', { name: 'ทิ้งที่แก้' }));
    expect(await editor('coder')).toHaveValue('coder text');
  });

  it('warns before a save that would overwrite a newer file', async () => {
    const { user, refresh } = start('/agents/coder');
    await user.type(await editor('coder'), '!');
    files.coder = 'changed on disk';
    await refresh();
    expect(await screen.findByText(/ไฟล์นี้เปลี่ยนไปหลังจากคุณเริ่มแก้/)).toBeInTheDocument();
    expect(await editor('coder')).toHaveValue('coder text!');
  });

  it('creates an agent from the template', async () => {
    const { user, router, saves } = start('/agents');
    const name = await screen.findByRole('textbox', { name: 'agent ใหม่' });
    const create = screen.getByRole('button', { name: 'เริ่มจากแม่แบบ' });
    for (const bad of ['coder', 'My Agent']) {
      await user.clear(name);
      await user.type(name, bad);
      expect(create).toBeDisabled();
    }
    await user.clear(name);
    await user.type(name, 'fresh');
    await user.click(create);
    expect(router.state.location.pathname).toBe('/agents/fresh');
    expect((await editor('fresh')).textContent).toContain('name: fresh');
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(await screen.findByRole('link', { name: /fresh/ })).toHaveTextContent('ใช้ได้');
  });

  it('says so when there is no such agent', async () => {
    start('/agents/fresh');
    expect(await screen.findByText('ไม่มี agent ชื่อ fresh')).toBeInTheDocument();
  });
});

describe('Workspaces', () => {
  const scan = { name: 'demo', files: ['README.md', 'src/a.ts', 'src/lib/b.ts'], truncated: false, treeHash: 'h', claudeMd: '# Rules', claudeMdTruncated: false };
  const start = (path: string, extra: Parameters<typeof signedInApi>[0] = {}) => signedInApi({ 'GET /workspaces': workspaces, 'GET /workspaces/demo/scan': scan, ...extra }) && renderApp(path);

  it('builds a tree with folders first', () => {
    expect(fileTree(scan.files)).toMatchObject([
      { name: 'src', files: 2, children: [{ name: 'lib', path: 'src/lib', children: [{ name: 'b.ts' }] }, { name: 'a.ts', children: null }] },
      { name: 'README.md', children: null },
    ]);
  });

  it('opens a workspace from the rail: files, folders and CLAUDE.md', async () => {
    const { user } = start('/');
    await user.click(await screen.findByRole('link', { name: 'Workspaces' }));
    await user.click(await screen.findByRole('link', { name: 'demo' }));
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(screen.queryByText('a.ts')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^src/ }));
    expect(screen.getByText('a.ts')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'CLAUDE.md' })).getByText(/# Rules/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'เริ่มงานที่นี่' })).toHaveAttribute('href', '/new?workspace=demo');
  });

  it('says when the list or CLAUDE.md is cut', async () => {
    start('/workspaces/demo', { 'GET /workspaces/demo/scan': { ...scan, truncated: true, claudeMdTruncated: true } });
    expect(await screen.findByText(/แสดงแค่ 3 ไฟล์แรก/)).toBeInTheDocument();
    expect(screen.getByText(/ยาวเกิน 64 KB/)).toBeInTheDocument();
  });

  it.each([
    [404, 'workspace_not_found', 'ไม่พบ workspace นี้'],
    [404, 'workspace_folder_missing', 'หายไปจาก ~/harness/workspaces/'],
    [503, 'runner_offline', 'runner ไม่ได้เชื่อมต่อ'],
  ])('explains %i %s', async (status, code, text) => {
    start('/workspaces/demo', { 'GET /workspaces/demo/scan': () => errorResponse(status, code) });
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });

  it('creates one and opens it', async () => {
    const created = { workspace: { id: 'w3', name: 'fresh', summary: null, updatedAt: 0 }, created: true, gitInitialized: true };
    const { user, router } = start('/workspaces', { 'POST /workspaces': () => Response.json(created, { status: 201 }), 'GET /workspaces/fresh/scan': { ...scan, files: [], claudeMd: null } });
    await user.type(await screen.findByRole('textbox', { name: 'ชื่อ workspace' }), 'fresh');
    await user.click(screen.getByRole('button', { name: 'สร้าง' }));
    expect(await screen.findByText('ยังไม่มีไฟล์')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/workspaces/fresh');
  });
});
