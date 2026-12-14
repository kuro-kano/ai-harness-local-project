// The Definition of done of the Planner on the built images (DESIGN.md "Roadmap", P2):
// every new task gets a Plan card, it can be revised by chatting or answering, and Confirm runs it.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { api, calls, check, fast, finish, lastUser, makeProject, planned, plannerCalls, ready, sleep, sql, stack, task, textsOf, until } from './lib.mjs';

const REQUEST = 'เพิ่ม endpoint /healthz ให้ API server';
const health = await ready();
check('subscription: Claude token found, Ollama reachable', health.claude.code === 'token_found' && health.ollama.state === 'ok', health);
const dir = makeProject('shop-api');
const ws = (await api('POST', '/workspaces', { name: 'shop-api' })).json.workspace;
await api('PUT', '/settings', { 'setup.completed': true });
const create = async (request, more = {}) => (await api('POST', '/tasks', { request, workspaceId: ws.id, ...more })).json;
const code = (r) => `${r.status} ${r.json?.error?.code ?? ''}`.trim();

async function lifecycle(mode) {
  console.log(`\n--- ${mode}`);
  await api('PUT', '/settings', { 'claude.auth_mode': mode });
  const h = (await api('GET', '/health?refresh=1')).json;
  check(`${mode}: health`, h.claude.state === 'ok', h.claude);
  const request = `${REQUEST} (${mode})`;
  const tokenOf = (id) => sql(`select planner_token_hash h from tasks where id='${id}'`)[0].h;

  // 1. A new task gets a plan.
  const made = await create(request);
  check('a new task starts no session', made.taskId && made.sessionId === null, made);
  const id = made.taskId;
  const drafting = await until('drafting', () => task(id), (t) => t.planner.state === 'drafting');
  check('it is planning, the Planner drafts', drafting.task.status === 'planning' && drafting.planner.startedAt !== null && drafting.planner.lastDraft === null);
  check('done while planning: 409 task_planning', code(await api('POST', `/tasks/${id}/done`)) === '409 task_planning');
  let t = await planned(id, 1);
  const v1 = t.plans[0];
  check('plan v1 waits, without warnings', v1.status === 'proposed' && v1.warnings.length === 0, v1.warnings);
  check("the task has the plan's title", t.task.title === v1.plan.title);
  check('the card has Thai summary, a question with assumed, a budget', /[ก-๙]/.test(v1.plan.summary_th) && v1.plan.questions[0].assumed && v1.plan.main.budget_usd === 1.5);
  const [first] = plannerCalls(request);
  const sections = ['# Agents', '# Models', '# Limits', '# Workspace files', '# Task'].map((s) => textsOf(first.body.messages[0]).join('\n').indexOf(s));
  check('first message: agents, models, limits, files, task', sections.every((at, i) => at >= 0 && (i === 0 || at > sections[i - 1])), sections);
  check('it lists the workspace and the request as data', textsOf(first.body.messages[0]).join('\n').includes('src/server.ts') && textsOf(first.body.messages[0]).join('\n').includes(`<task_request>\n${request}`));
  check('the Planner has no tool but StructuredOutput', first.body.tools.filter((x) => !x.defer_loading).map((x) => x.name).join() === 'StructuredOutput', first.body.tools.map((x) => x.name));
  check('Opus 5.5 at xhigh', first.body.model === 'claude-opus-5-5' && first.body.output_config?.effort === 'xhigh', [first.body.model, first.body.output_config]);
  check(mode === 'api_key' ? 'through the gateway, with the API key' : 'straight to Anthropic, with the plan token', mode === 'api_key' ? first.auth === 'api-key' && first.credential === 'sk-ant-a' : first.auth === 'bearer' && first.credential === 'sk-ant-o', [first.auth, first.credential]);
  check(mode === 'api_key' ? 'the Planner has a gateway token' : 'the Planner has no gateway token', (tokenOf(id) !== null) === (mode === 'api_key'));

  // 2. Revise by chatting, with an edit in the card.
  const edits = { ...v1.plan, main: { ...v1.plan.main, effort: 'medium' } };
  const saved = await api('PUT', `/plans/${v1.id}/edits`, { edited: edits });
  check('an edit in the card is stored without a draft', saved.status === 200 && saved.json.edited.main.effort === 'medium' && plannerCalls(request).length === 1, saved.json);
  const feedback = 'เพิ่มเลข version ในคำตอบ และใช้ Vitest';
  check('revise by chatting: 202', (await api('POST', `/plans/${v1.id}/revise`, { feedback })).status === 202);
  check('during the draft, revise: 409 planner_busy', code(await api('POST', `/plans/${v1.id}/revise`, { feedback: 'x' })) === '409 planner_busy');
  check('during the draft, Confirm: 409 planner_busy', code(await api('POST', `/plans/${v1.id}/approve`, {})) === '409 planner_busy');
  t = await planned(id, 2);
  const v2 = t.plans[0];
  check('v2 waits and v1 is superseded', v2.status === 'proposed' && t.plans[1].status === 'superseded');
  const second = plannerCalls(request).at(-1);
  check('the Planner got the feedback and the edit', lastUser(second).includes(feedback) && lastUser(second).includes('main.effort from "high" to "medium"'), lastUser(second));
  const prefix = (c) => JSON.stringify([c.body.tools, textsOf(c.body.messages[0]).filter((x) => x.includes('# Task'))]);
  check('in the same conversation, with the same prefix', second.body.messages.length > first.body.messages.length && prefix(second) === prefix(first));
  check('v2 was mostly read from the cache, v1 was not', v2.cacheHitRate > 0.5 && t.plans[1].cacheHitRate < 0.5, [v2.cacheHitRate, t.plans[1].cacheHitRate]);
  check('each version has its message, cost and time', t.plans.every((p) => p.message && p.costUsd > 0 && p.durationMs > 0));
  check('Confirm on v1 now: 409 plan_superseded', code(await api('POST', `/plans/${v1.id}/approve`, {})) === '409 plan_superseded');

  // 3. Revise by answering the question.
  const question = v2.plan.questions[0].question;
  check('answer the question: 202', (await api('POST', `/plans/${v2.id}/revise`, { answers: { [question]: ['เก็บ'] } })).status === 202);
  t = await planned(id, 3);
  check('the Planner got the answer', lastUser(plannerCalls(request).at(-1)).includes(`- ${question} → เก็บ`), lastUser(plannerCalls(request).at(-1)));
  check('v3 has no question left', t.plans[0].plan.questions.length === 0);

  // 4. Both containers restart while the plan waits.
  if (mode === 'subscription') {
    stack('restart', 'runner', 'app');
    await ready();
    t = await task(id);
    check('after a restart of both containers v3 still waits', t.plans[0].version === 3 && t.planner.state === 'waiting');
    await api('POST', `/plans/${t.plans[0].id}/revise`, { feedback: 'ขอแบบเดิมอีกครั้ง' });
    t = await planned(id, 4);
    const after = plannerCalls(request).at(-1);
    check('and revise resumes the same conversation', prefix(after) === prefix(first) && after.body.messages.length > second.body.messages.length && !JSON.stringify(after.body.messages).includes('Conversation so far'));
  }

  // 5. A revision that is stopped leaves the plan.
  const before = t.plans[0];
  await api('POST', `/plans/${before.id}/revise`, { feedback: 'ร่างช้า ๆ' });
  await sleep(1500);
  check('Stop during a revision', (await api('POST', `/tasks/${id}/stop`)).status === 200);
  t = await until('stopped', () => task(id), (x) => x.planner.state === 'waiting');
  check('the plan still waits, with a note that the draft stopped', t.plans[0].id === before.id && t.planner.lastDraft.outcome === 'stopped' && t.planner.lastDraft.finishedAt, t.planner);

  // 6. Edit in place, then Confirm.
  const prompt = t.plans[0].plan.main.prompt.replace('Do this:', 'Do this, in this order:');
  const final = { ...t.plans[0].plan, title: 'เพิ่ม /healthz (แก้ชื่อในการ์ด)', main: { ...t.plans[0].plan.main, effort: 'low', budget_usd: 1.25, prompt } };
  await api('PUT', `/plans/${t.plans[0].id}/edits`, { edited: final });
  const approved = await api('POST', `/plans/${t.plans[0].id}/approve`, {});
  check('Confirm: 200 with the main session', approved.status === 200 && approved.json.sessionId, approved);
  t = await until('a card', () => task(id), (x) => x.pendingApprovals.length > 0);
  const [main] = t.sessions;
  check('the task has the title edited in the card', t.task.title === final.title, t.task.title);
  check('the approved plan is the edited one', t.plans[0].status === 'approved' && JSON.stringify(t.plans[0].edited) === JSON.stringify(final));
  check("main runs on the plan's agent, model, effort and budget", main.agent === 'coder' && main.model === 'claude-sonnet-5-5' && main.effort === 'low' && main.budgetUsd === 1.25, main);
  const events = (await api('GET', `/sessions/${main.id}/events`)).json.events;
  const opening = events.find((e) => e.type === 'harness.message')?.payload;
  check('its first message is the approved prompt, marked as from the plan', opening?.origin === 'plan' && opening.text === prompt && opening.planVersion === t.plans[0].version, opening);
  const mainCall = calls().findLast((c) => c.body?.tools?.some((x) => x.name === 'Write') && JSON.stringify(c.body.messages).includes('in this order'));
  check('Claude got the prompt and the effort', mainCall.body.output_config?.effort === 'low' && textsOf(mainCall.body.messages[0]).some((x) => x.includes(prompt)), mainCall.body.output_config);
  check('the Bash call waits for approval', t.pendingApprovals[0].kind === 'tool' && t.pendingApprovals[0].request.toolName === 'Bash');
  await api('POST', `/approvals/${t.pendingApprovals[0].id}`, { kind: 'tool', decision: 'allow_once' });
  t = await until('idle', () => task(id), (x) => x.sessions[0].status === 'idle');
  check('main finished: the file is changed, the command ran', readFileSync(path.join(dir, 'src/server.ts'), 'utf8').includes('/healthz') && existsSync(path.join(dir, '.tests-ran')));
  check('the Planner token is cleared', tokenOf(id) === null);
  const usage = sql(`select kind, source, count(*) n, sum(cost_usd) c from usage where task_id='${id}' group by kind, source`);
  const source = mode === 'api_key' ? 'gateway' : 'sdk';
  check(`the ledger has the Planner and the session, source ${source}`, usage.length === 2 && usage.every((u) => u.source === source && u.c > 0) && usage.map((u) => u.kind).sort().join() === 'planner,session', usage);
  check('the task costs what both cost', Math.abs(t.costUsd - usage.reduce((s, u) => s + u.c, 0)) < 1e-9 && Math.abs(t.planner.costUsd - usage.find((u) => u.kind === 'planner').c) < 1e-9);
  check('close the task: done', (await api('POST', `/tasks/${id}/done`)).status === 200 && (await task(id)).task.status === 'done');
}

await lifecycle('subscription');
await lifecycle('api_key');
await api('PUT', '/settings', { 'claude.auth_mode': 'subscription' });

console.log('\n--- drafts that do not go well');
{
  const { taskId } = await create('ร่างช้า แล้วหยุด');
  await sleep(1500);
  await api('POST', `/tasks/${taskId}/stop`);
  let t = await until('stopped', () => task(taskId), (x) => x.planner.state === 'stopped');
  check('a first draft that is stopped: no plan, stopped', t.plans.length === 0 && t.planner.lastDraft.outcome === 'stopped');
  fast(true);
  check('Retry: 202', (await api('POST', `/tasks/${taskId}/planner/retry`)).status === 202);
  t = await planned(taskId, 1);
  check('and the plan comes', t.plans[0].status === 'proposed');
  fast(false);
  check('Cancel', (await api('POST', `/tasks/${taskId}/cancel`)).status === 200 && (await task(taskId)).task.status === 'cancelled');
  check('done on a cancelled task: 409 task_cancelled', code(await api('POST', `/tasks/${taskId}/done`)) === '409 task_cancelled');
}
{
  const { taskId } = await create('แผนผิด ครั้งเดียว');
  const t = await planned(taskId, 1);
  const sent = plannerCalls('แผนผิด ครั้งเดียว');
  check('a plan that does not pass goes back once and is fixed', sent.length === 2 && lastUser(sent[1]).startsWith('The harness checked your plan') && t.plans[0].warnings.length === 0, [sent.length, t.plans[0].warnings]);
  const ok = await api('POST', `/plans/${t.plans[0].id}/approve`, {});
  check('Confirm runs it', ok.status === 200 && (await until('idle', () => task(taskId), (x) => x.sessions[0]?.status === 'idle')) && existsSync(path.join(dir, 'note.txt')));
}
{
  const { taskId } = await create('แผนผิด ทั้งสองครั้ง สองครั้ง');
  const t = await planned(taskId, 1);
  const [p] = t.plans;
  check('wrong twice: the plan is kept, with warnings', p.warnings.length > 0, p.warnings);
  const refused = await api('POST', `/plans/${p.id}/approve`, {});
  check('Confirm: 400 plan_invalid with the list', code(refused) === '400 plan_invalid' && refused.json.error.details.length > 0, refused.json);
  const fixed = await api('PUT', `/plans/${p.id}/edits`, { edited: { ...p.plan, main: { ...p.plan.main, model: 'claude-haiku-5-5', prompt: 'SMALL JOB 3: write note.txt.' } } });
  check('fixed in the card: no warnings', fixed.json.warnings.length === 0, fixed.json);
  check('and Confirm runs it', (await api('POST', `/plans/${p.id}/approve`, {})).status === 200 && (await until('idle', () => task(taskId), (x) => x.sessions[0]?.status === 'idle')).sessions[0].model === 'claude-haiku-5-5');
}
{
  const { taskId } = await create('ตอบเป็นข้อความ ไม่ใช่แผน');
  let t = await until('failed', () => task(taskId), (x) => x.planner.state === 'failed');
  check('no plan at all: no_plan, out of turns', t.planner.lastDraft.error.code === 'no_plan' && t.planner.lastDraft.error.reason === 'max_turns', t.planner.lastDraft);
  check('a message to the Planner: 202', (await api('POST', `/tasks/${taskId}/planner/revise`, { feedback: 'มีแผนได้แล้ว' })).status === 202);
  t = await planned(taskId, 1);
  check('and the plan comes', t.plans[0].status === 'proposed');
  await api('POST', `/tasks/${taskId}/cancel`);
}
{
  const made = await create('SMALL JOB 9: skip', { skipPlanner: true, agent: 'coder' });
  const t = await until('idle', () => task(made.taskId), (x) => x.sessions[0]?.status === 'idle');
  check('skipping the Planner still starts main at once', made.sessionId === t.sessions[0].id && t.planner.state === 'skipped' && t.plans[0].status === 'approved');
}
const end = (await api('GET', '/health?refresh=1')).json;
check('health is green at the end', end.claude.state === 'ok', end.claude);
check('nothing but the expected paths was called', calls().every((c) => ['/v1/messages', '/v1/models', '/v1/messages/count_tokens'].includes(c.path) || c.path.startsWith('/api/')), [...new Set(calls().map((c) => c.path))]);
finish();
