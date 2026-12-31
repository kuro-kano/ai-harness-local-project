import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDetail, AgentDto, ModelDto, ValidateAgentResponse } from '@harness/shared';
import type { AgentEditorProps } from '@/components/agent-editor.tsx';
import { fileTree } from '@/lib/file-tree.ts';
import { useUi } from '@/stores/ui.ts';
import { taskDetail } from './events.ts';
import { errorResponse, modelDto, modelsResponse, renderApp, settingsResponse, signedInApi } from './utils.tsx';

// Monaco has agent-editor.test.tsx. The page's own logic is what is tested here.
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
/** The list of models with more in it than the three families. */
const withModels = (...more: Partial<ModelDto>[]) => ({ 'GET /models': { ...modelsResponse(), models: [...modelsResponse().models, ...more.map(modelDto)] } });
const SAGA = { id: 'saga', model: 'claude-saga-1', label: 'Saga 1', efforts: ['low', 'high'] } satisfies Partial<ModelDto>;
const FABLE = { id: 'fable', model: 'claude-fable-9', label: 'Fable 9', unavailable: 'fable_off' } satisfies Partial<ModelDto>;
const QWEN = { id: 'ollama:qwen3:8b', label: 'qwen3:8b', provider: 'ollama', source: 'ollama', efforts: [], price: null } satisfies Partial<ModelDto>;
const texts = (select: HTMLElement) => within(select).getAllByRole('option').map((o) => o.textContent);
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
    const model = screen.getByRole('combobox', { name: 'Planner model' });
    // The family of Settings, as the version that it means today.
    await waitFor(() => expect(texts(model)).toEqual(['Opus 5.5 · $4 / $20', 'Sonnet 5.5 · $2 / $10', 'Haiku 5.5 · $0.1 / $0.5']));
    expect(model).toHaveValue('opus');
    expect(screen.getByRole('button', { name: /ร่างแผน/ })).toBeDisabled();

    await user.click(within(effort).getByRole('button', { name: 'xhigh' }));
    expect(effort).toHaveAccessibleDescription('ร่างละเอียดที่สุด เหมาะกับงานหลายขั้น');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), 'site');
    await user.type(request, 'create hello.txt');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/tasks/t1'));
    expect(posts()).toEqual([{ method: 'POST', path: '/tasks', body: { request: 'create hello.txt', workspaceId: 'w2', budgetUsd: 3, plannerModel: 'claude-opus-5-5', plannerEffort: 'xhigh' } }]);
  });

  it("the Planner's model: Claude alone, and of xhigh and high only what it has; the stored effort stays", async () => {
    const { user, posts } = start({ 'GET /settings': settingsResponse({ 'planner.effort': 'xhigh' }), ...withModels(SAGA, { ...SAGA, id: 'tale', model: 'claude-tale-1', label: 'Tale 1', efforts: [] }, QWEN) });
    const model = await screen.findByRole('combobox', { name: 'Planner model' });
    await waitFor(() => expect(texts(model)).toContain('Saga 1 · $2 / $10'));
    expect(texts(model).join()).not.toContain('qwen3');
    const effort = screen.getByRole('group', { name: 'Planner effort' });
    const pressed = () => within(effort).queryAllByRole('button').map((b) => [b.textContent, b.getAttribute('aria-pressed')]);
    expect(pressed()).toEqual([['xhigh', 'true'], ['high', 'false']]);
    await user.selectOptions(model, 'claude-tale-1');
    expect(pressed()).toEqual([]);
    expect(effort).toHaveTextContent('model นี้ไม่มีระดับ effort');
    await user.selectOptions(model, 'opus');
    expect(pressed()).toEqual([['xhigh', 'true'], ['high', 'false']]);
    await user.selectOptions(model, 'claude-saga-1');
    expect(pressed()).toEqual([['high', 'true']]);
    await user.type(screen.getByRole('textbox', { name: 'อยากให้ทำอะไร' }), 'x{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts()[0]?.body).toMatchObject({ plannerModel: 'claude-saga-1', plannerEffort: 'high' }));
  });

  it.each([
    ['is off', 'fable', 'Fable 9 · $2 / $10', 'ปิดอยู่ เพราะอาจใช้ paid credit'],
    ['is gone from the list', 'claude-opus-4-9', 'claude-opus-4-9', 'ไม่มีในรายการ model'],
  ])('a stored model that %s stays chosen with the reason, and nothing starts until another one is picked', async (_, stored, text, reason) => {
    const { user, posts } = start({
      ...withModels(FABLE),
      'GET /settings': settingsResponse({ 'planner.model': stored }),
      'GET /agents': { agents: [agent('assistant', { state: 'warning', frontmatter: { ...agent('assistant').frontmatter!, model: stored } })] },
    });
    await user.type(await screen.findByRole('textbox', { name: 'อยากให้ทำอะไร' }), 'x');
    for (const [name, button] of [['Planner model', /ร่างแผน/], ['Model', /เริ่มงาน/]] as const) {
      const model = screen.getByRole('combobox', { name });
      await waitFor(() => expect(model).toHaveDisplayValue(text));
      expect(model).toHaveValue(stored);
      expect(model).toHaveAccessibleDescription(`ราคา USD ต่อ 1M tokens (input / output) ใช้ไม่ได้: ${reason}`);
      expect(screen.getByRole('button', { name: button })).toBeDisabled();
      expect(screen.getByText(/ไม่ได้จนกว่าจะเลือก model อื่น/)).toBeInTheDocument();
      await user.keyboard('{Control>}{Enter}{/Control}');
      await user.selectOptions(model, 'claude-sonnet-5-5');
      expect(screen.getByRole('button', { name: button })).toBeEnabled();
      if (name === 'Planner model') await user.click(screen.getByRole('switch', { name: 'ข้าม Planner' }));
    }
    expect(posts()).toEqual([]);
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
    expect(list.getByText(/ไม่มี agent ที่ Planner ให้เป็น main ได้/)).toBeInTheDocument();
    expect(list.getByText(/อีก 2 agent มีคำเตือน/)).toBeInTheDocument();
  });

  it('leaves out an agent whose own model cannot run now, as app does, and says why', async () => {
    const local = (name: string, role?: 'worker') => agent(name, { frontmatter: { ...agent(name, {}, role).frontmatter!, model: QWEN.id, effort: undefined } }, role);
    const away = withModels({ ...QWEN, unavailable: 'ollama_unreachable' });
    start({ ...away, 'GET /agents': { agents: [agent('coder'), local('local-helper', 'worker')] } });
    const list = within(await screen.findByRole('region', { name: 'Agents ที่ Planner เลือกได้' }));
    expect(await list.findByText('อีก 1 agent ใช้ model ที่ใช้ไม่ได้ตอนนี้ Planner จึงไม่เลือก: local-helper (ต่อ Ollama ไม่ได้)')).toBeInTheDocument();
    expect(list.getAllByRole('listitem').map((li) => li.firstChild?.textContent)).toEqual(['coder']);
  });

  it('lists none when the only agent for main cannot run now, and shows the reasons when app refuses the task', async () => {
    const lead = agent('lead', { frontmatter: { ...agent('lead').frontmatter!, model: QWEN.id, effort: undefined } });
    const { user } = start({
      ...withModels({ ...QWEN, unavailable: 'ollama_unreachable' }),
      'GET /agents': { agents: [lead, agent('reviewer', {}, 'worker')] },
      'POST /tasks': () => errorResponse(409, 'no_main_agent', 'No agent can run as main now.', ['lead: ollama:qwen3:8b runs on Ollama, which does not answer.']),
    });
    const list = within(await screen.findByRole('region', { name: 'Agents ที่ Planner เลือกได้' }));
    expect(await list.findByText(/ไม่มี agent ที่ Planner ให้เป็น main ได้/)).toBeInTheDocument();
    expect(list.queryAllByRole('listitem')).toEqual([]);
    await user.type(screen.getByRole('textbox', { name: 'อยากให้ทำอะไร' }), 'x');
    await user.click(screen.getByRole('button', { name: /ร่างแผน/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('ส่งให้ Planner ไม่ได้: ตอนนี้ไม่มี agent ที่เริ่มเป็น main ได้');
    expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['lead: ollama:qwen3:8b runs on Ollama, which does not answer.']);
  });

  it('skip Planner: the agent with its own model and effort, and the task starts at once', async () => {
    // Its AGENT.md names the family. What starts is the version that the page shows.
    const coder = agent('coder', { frontmatter: { ...agent('coder').frontmatter!, model: 'sonnet' } });
    const { user, router, posts } = start({ 'GET /agents': { agents: [coder, ...agents.agents.slice(1)] } });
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
    expect(posts()).toEqual([{ method: 'POST', path: '/tasks', body: { request: 'create hello.txt', workspaceId: 'w1', skipPlanner: true, agent: 'coder', model: 'claude-sonnet-5-5', effort: 'high', budgetUsd: 3 } }]);
  });

  it('skip Planner: another model and effort for this task; another agent brings its own back', async () => {
    const local = agent('local', { frontmatter: { ...agent('local').frontmatter!, model: 'ollama:qwen3:8b', effort: undefined } });
    const { user, posts } = start({ ...withModels(SAGA, QWEN), 'GET /settings': settingsResponse({ 'planner.skip_by_default': true }), 'GET /agents': { agents: [agent('assistant'), agent('coder'), local] } });
    const model = await screen.findByRole('combobox', { name: 'Model' });
    const effort = () => screen.queryByRole<HTMLSelectElement>('combobox', { name: 'Effort' });
    await waitFor(() => expect(texts(model)).toContain('qwen3:8b · ฟรี'));
    expect([model, effort()].map((s) => (s as HTMLSelectElement).value)).toEqual(['claude-sonnet-5-5', 'high']);
    expect(screen.getByText(/ใช้กับงานนี้เท่านั้น AGENT\.md ไม่เปลี่ยน/)).toBeInTheDocument();
    await user.selectOptions(effort()!, 'max');
    await user.selectOptions(model, 'claude-saga-1');
    expect(effort()).toHaveValue('high');

    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'coder');
    expect([model, effort()].map((s) => (s as HTMLSelectElement).value)).toEqual(['claude-sonnet-5-5', 'high']);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'local');
    expect(model).toHaveValue('ollama:qwen3:8b');
    expect(effort()).toBeNull();
    const request = screen.getByRole('textbox', { name: 'อยากให้ทำอะไร' });
    await user.type(request, 'x{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ request: 'x', workspaceId: 'w1', budgetUsd: 5, skipPlanner: true, agent: 'local', model: 'ollama:qwen3:8b' });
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
    expect(posts()[0]!.body).toEqual({ request: 'x', workspaceId: 'w1', budgetUsd: 5, plannerModel: 'claude-opus-5-5', plannerEffort: 'xhigh' });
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
  /** Like app: "bad" is an error on line 3, "hm" a warning, and a "[" without its "]" does not parse. */
  const check = (content: string): ValidateAgentResponse => {
    if (/\[[^\]\n]*\n/.test(content)) return { state: 'error', issues: [{ severity: 'error', message: 'YAML is broken', line: 2 }], readable: false };
    if (content.includes('bad')) return { state: 'error', issues: [{ severity: 'error', message: 'role is wrong', line: 3 }], readable: true };
    if (content.includes('hm')) return { state: 'warning', issues: [{ severity: 'warning', message: 'no such model', line: null }], readable: true };
    return { state: 'valid', issues: [], readable: true };
  };
  const detail = (name: string): AgentDetail | Response => {
    const content = files[name];
    return content === undefined ? errorResponse(404, 'agent_not_found') : { ...agent(name, check(content)), content };
  };
  const start = (path: string, extra: Parameters<typeof signedInApi>[0] = {}, more: Record<string, string> = {}) => {
    for (const name of Object.keys(files)) delete files[name];
    Object.assign(files, { coder: 'coder text', reviewer: 'reviewer text bad', ...more });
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
      ...extra,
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

  it('is not changed once the text is back, also when the line ends of the editor differ from those of the file', async () => {
    // Two kinds in one file. The editor has one, as a text field does.
    const { user, refresh } = start('/agents/coder');
    const text = await editor('coder');
    files.coder = 'one\r\ntwo\nthree';
    await refresh();
    await waitFor(() => expect(text).toHaveValue('one\ntwo\nthree'));
    await user.type(text, '!');
    expect(useUi.getState().agentDrafts.coder?.content).toBe('one\ntwo\nthree!');
    await user.type(text, '{Backspace}');
    expect(useUi.getState().agentDrafts).toEqual({});
    expect(screen.queryByRole('button', { name: 'ทิ้งที่แก้' })).toBeNull();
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

  describe('the picker', () => {
    const TEXT = '---\nname: coder\nmodel: sonnet                # mine\neffort: max                  # low | max\n# a comment\n---\nDo it.\n';
    const open = async (text: string, ...more: Partial<ModelDto>[]) => {
      const view = start('/agents/coder', withModels(...more), { coder: text });
      const box = await editor('coder');
      const model = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Model' });
      const effort = () => screen.queryByRole<HTMLSelectElement>('combobox', { name: 'Effort' });
      const shown = () => [model().selectedOptions[0]?.textContent, effort()?.value ?? null];
      await waitFor(() => expect(saveButton()).toBeDisabled());
      return { ...view, box, model, effort, shown };
    };

    it('offers a family that follows the newest version and the exact version, and says which one is set', async () => {
      const { model, shown, box, user, saves } = await open(TEXT, SAGA, FABLE, QWEN);
      await waitFor(() => expect(shown()).toEqual(['Sonnet 5.5 · ตามรุ่นใหม่สุด · $2 / $10', 'max']));
      expect(texts(model())).toEqual([
        'Opus 5.5 · ตามรุ่นใหม่สุด · $4 / $20', 'Sonnet 5.5 · ตามรุ่นใหม่สุด · $2 / $10', 'Haiku 5.5 · ตามรุ่นใหม่สุด · $0.1 / $0.5', 'Saga 1 · ตามรุ่นใหม่สุด · $2 / $10', 'Fable 9 · ตามรุ่นใหม่สุด · $2 / $10 · ปิดอยู่ เพราะอาจใช้ paid credit',
        'Opus 5.5 · ตรึงรุ่นนี้ · $4 / $20', 'Sonnet 5.5 · ตรึงรุ่นนี้ · $2 / $10', 'Haiku 5.5 · ตรึงรุ่นนี้ · $0.1 / $0.5', 'Saga 1 · ตรึงรุ่นนี้ · $2 / $10', 'Fable 9 · ตรึงรุ่นนี้ · $2 / $10 · ปิดอยู่ เพราะอาจใช้ paid credit',
        'qwen3:8b · ฟรี',
      ]);
      expect(within(model()).getAllByRole('option', { name: /Fable 9/ }).every((o) => (o as HTMLOptionElement).disabled)).toBe(true);
      await user.selectOptions(model(), 'claude-sonnet-5-5');
      expect(shown()).toEqual(['Sonnet 5.5 · ตรึงรุ่นนี้ · $2 / $10', 'max']);
      // Only the value changed, and nothing is saved before บันทึก.
      expect(box).toHaveValue(TEXT.replace('sonnet                #', 'claude-sonnet-5-5     #'));
      expect(saves()).toEqual([]);
      await user.selectOptions(model(), 'sonnet');
      expect(box).toHaveValue(TEXT);
      expect(screen.queryByRole('button', { name: 'ทิ้งที่แก้' })).toBeNull();
    });

    it('changes nothing by being shown, also with an effort that the model does not have, and keeps the stored effort when another model is picked', async () => {
      const { model, effort, shown, box, user, saves } = await open(TEXT, SAGA);
      await user.selectOptions(model(), 'saga');
      expect(shown()).toEqual(['Saga 1 · ตามรุ่นใหม่สุด · $2 / $10', 'high']);
      expect(box).toHaveValue(TEXT.replace('sonnet ', 'saga   '));
      await user.selectOptions(effort()!, 'low');
      expect(box).toHaveValue(TEXT.replace('sonnet ', 'saga   ').replace('max    ', 'low    '));
      await waitFor(() => expect(saveButton()).toBeEnabled());
      await user.click(saveButton());
      await waitFor(() => expect(saves()).toHaveLength(1));
    });

    it('adds an effort on the way from Ollama to Claude, and removes it on the way back', async () => {
      const local = TEXT.replace('sonnet ', 'ollama:qwen3:8b ').replace(/effort.*\n/, '');
      const { model, effort, shown, box, user } = await open(local, QWEN);
      await waitFor(() => expect(shown()).toEqual(['qwen3:8b · ฟรี', null]));
      await user.selectOptions(model(), 'opus');
      expect(shown()).toEqual(['Opus 5.5 · ตามรุ่นใหม่สุด · $4 / $20', 'medium']);
      expect((box as HTMLTextAreaElement).value).toMatch(/^model: opus +# mine\neffort: medium\n# a comment\n/m);
      await user.selectOptions(model(), 'ollama:qwen3:8b');
      expect(effort()).toBeNull();
      expect((box as HTMLTextAreaElement).value).toMatch(/^model: ollama:qwen3:8b +# mine\n# a comment\n/m);
    });

    it('follows what is typed, keeps an unsaved edit, and takes any Claude ID, which app checks', async () => {
      const { model, shown, box, user } = await open(TEXT, FABLE);
      await user.type(box, 'More.');
      await user.selectOptions(model(), 'haiku');
      expect(box).toHaveValue(`${TEXT.replace('sonnet ', 'haiku  ')}More.`);
      const type = async (text: string) => {
        await user.clear(box);
        await user.click(box);
        await user.paste(text);
      };
      await type(TEXT.replace('sonnet ', 'claude-opus-4-9 ').replace('max', 'low'));
      expect(shown()).toEqual(['claude-opus-4-9 · ตรึงรุ่นนี้', 'low']);
      expect(model()).toHaveAttribute('aria-invalid', 'false');
      await type(TEXT.replace('sonnet ', 'fable '));
      expect(shown()[0]).toBe('Fable 9 · ตามรุ่นใหม่สุด · $2 / $10');
      expect(model()).toHaveAccessibleDescription(/ใช้ไม่ได้: ปิดอยู่ เพราะอาจใช้ paid credit$/);
      await type(TEXT.replace('sonnet ', 'gpt-9 ').replace('max', 'much'));
      expect(shown()).toEqual(['gpt-9', '']);
      expect(model()).toHaveAccessibleDescription(/ใช้ไม่ได้: ไม่มีในรายการ model$/);
    });

    it('is off and says why when the front matter cannot be read, and leaves the text as it is', async () => {
      const { model, effort, box, user } = await open(TEXT);
      await waitFor(() => expect(model()).toBeEnabled());
      await user.clear(box);
      await user.type(box, 'no front matter');
      expect(model()).toBeDisabled();
      expect(effort()).toBeNull();
      expect(model()).toHaveAccessibleDescription('เลือกตรงนี้ไม่ได้: ไม่มี front matter ระหว่างบรรทัด --- สองบรรทัด แก้ใน editor ก่อน');
      expect(box).toHaveValue('no front matter');

      // Both lines are fine, but app says that the YAML around them is not.
      await user.clear(box);
      await user.click(box);
      await user.paste(TEXT.replace('# a comment', 'tools: [Read'));
      await waitFor(() => expect(model()).toHaveAccessibleDescription('เลือกตรงนี้ไม่ได้: YAML ใน front matter ผิด ดูปัญหาใต้ editor แก้ใน editor ก่อน'));
      expect(model()).toBeDisabled();
      expect(model()).toHaveDisplayValue('sonnet');
      await user.clear(box);
      await user.click(box);
      await user.paste(TEXT);
      await waitFor(() => expect(model()).toBeEnabled());
      expect(box).toHaveValue(TEXT);
    });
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
