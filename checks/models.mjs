// Every picker for a model and its effort, the list of models in Settings, and what the Planner may pick (DESIGN.md
// "เลือก model ได้อิสระ"), in headless Chromium: both themes, 1440 and 400 px. What ran and what the Planner was told is
// read from the requests that the fake API got, never from the page. Without a part it runs all of them, on a fresh stack:
//   node --env-file=checks/out/stack/env checks/models.mjs [settings|pickers|runs|showing|editor|fable|gone|switches|picks ...]
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { BASE, OUT, SHOTS, api, calls, check, cookieValue, finish, flag, lastUser, login, makeProject, planned, sleep, sql, stack, task, textsOf, until } from './lib.mjs';

const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 400, height: 860 };
const AGENTS = path.join(OUT, 'stack/agents');

// What the page calls the models that the SDK in the images offers. A new SDK changes these lines.
const OPUS = 'Opus 5.6 · $4 / $20';
const SONNET = 'Sonnet 5.6 · $2 / $10';
const HAIKU = 'Haiku 5.5 · $0.1 / $0.5';
const LOCAL = 'qwen3:8b · ฟรี';
const OFF = 'ปิดอยู่ เพราะอาจใช้ paid credit';
const FABLE_OFF = `(Fable 5.2 · $8 / $40 · ${OFF})`;
/** One row per version, in brackets when it cannot be picked. */
const VERSIONS = [OPUS, SONNET, FABLE_OFF, HAIKU];
const kind = (text, name) => text.replace(' · ', ` · ${name} · `);
/** The two pickers that offer both: a family and an exact version. */
const KINDS = ['ตามรุ่นใหม่สุด', 'ตรึงรุ่นนี้'].flatMap((name) => VERSIONS.map((text) => kind(text, name)));
/** The fake API has every ID but this one. */
const MISSING = 'claude-opus-9-9';
/** What the Planner reads about the same models. */
const costs = (input, output) => `$${input} input and $${output} output per million tokens, context 1000000 tokens`;
const COST = { opus: costs(4, 20), sonnet: costs(2, 10), haiku: costs(0.1, 0.5) };
const TOLD = { opus: `opus (Opus 5.6): ${COST.opus}`, sonnet: `sonnet (Sonnet 5.6): ${COST.sonnet}`, haiku: `haiku (Haiku 5.5): ${COST.haiku}`, fable: `fable (Fable 5.2): ${costs(8, 40)}`, older: `claude-opus-5-5 (Opus 5.5): ${COST.opus}` };

// --- the stack ----------------------------------------------------------------

const answers = () =>
  fetch(BASE).then(
    (r) => r.status === 200,
    () => false,
  );
const connected = () => until('app and the runner', async () => (await answers()) && (await api('GET', '/health?refresh=1')).json, (h) => h?.runner?.connected, 90_000);
await until('app', answers, Boolean, 90_000);
// Once: five logins a minute are allowed.
if ((await login()).status !== 200) throw new Error('The login failed');
await connected();
const listed = async () => (await api('GET', '/models')).json;
await until('the list of models', listed, (m) => m?.readAt !== null);
makeProject('shop-api');
await api('POST', '/workspaces', { name: 'shop-api' });
const workspaceId = (await api('GET', '/workspaces')).json.workspaces.find((w) => w.name === 'shop-api').id;
const setting = (patch) => api('PUT', '/settings', patch);
await setting({ 'setup.completed': true });
for (const name of ['fast', 'hold', 'ollama-down']) flag(name, false);

const agentMd = (name, model, effort) =>
  `---\nname: ${name}\ndescription: Only for this check.\nrole: both\nmodel: ${model}\n${effort ? `effort: ${effort}\n` : ''}system_prompt: custom\ntools: [Read, Write]\npermission_mode: acceptEdits\nbudget_usd: 1.00\n---\nDo what you are asked.\n`;
const saveAgent = async (name, model, effort) => {
  const res = await api('PUT', `/agents/${name}`, { content: agentMd(name, model, effort) });
  if (res.status !== 200) throw new Error(`agent ${name}: ${res.text}`);
};
const dropAgent = async (...names) => {
  for (const name of names) rmSync(path.join(AGENTS, name), { recursive: true, force: true });
  await until('the agents are gone', async () => (await api('GET', '/agents')).json.agents, (all) => !all.some((a) => names.includes(a.name)));
};
const addId = (id) => api('POST', '/models', { id });
const removeId = (id) => api('DELETE', `/models/${id}`);
/** The switch "Planner เลือกเองได้" of a model. */
const turn = (id, on) => api('PUT', '/models/planner', { id, on });
const newTask = async (body) => {
  const res = await api('POST', '/tasks', { workspaceId, ...body });
  if (!res.json?.taskId) throw new Error(`new task: ${res.text}`);
  return res.json.taskId;
};

// --- what ran -----------------------------------------------------------------

/** Where the part that runs began: parts use the same words, and a stack may have run one already. */
let begun = 0;
const messages = () => calls().slice(begun).filter((c) => c.method === 'POST' && c.path === '/v1/messages' && c.body?.messages);
const sessionOf = (c) => JSON.parse(c.body.metadata?.user_id ?? '{}').session_id;
const isPlanner = (c) => c.body.tools?.some((t) => t.name === 'StructuredOutput') ?? false;
/** "model/effort" of every request of the session with a message that begins with `text`, or of a Planner with that request. */
const ran = (text, { planner = false } = {}) => {
  const all = messages();
  const says = (c) => c.body.messages.some((m) => m.role === 'user' && textsOf(m).some((t) => (planner ? t.includes(text) : t.trim().startsWith(text))));
  const one = all.find((c) => c.body.tools?.length > 0 && isPlanner(c) === planner && says(c));
  return one ? all.filter((c) => sessionOf(c) === sessionOf(one)).map((c) => `${c.body.model}/${c.body.output_config?.effort ?? 'none'}`) : [];
};
/** Waits until `count` requests are there, and says whether every one is `wanted`. */
async function ranOn(name, text, wanted, { count = 1, ...options } = {}) {
  const all = await until(`${name}: a request`, () => ran(text, options), (r) => r.length >= count, 20_000).catch(() => ran(text, options));
  return check(name, all.length >= count && all.every((r) => r === wanted), { wanted, count, all });
}

// --- what the Planner was told --------------------------------------------------

/** What was sent to the Planner of the task with this request, one message for each request to the API. */
const told = (request) => messages().filter((c) => isPlanner(c) && textsOf(c.body.messages[0]).join('\n').includes(request)).map(lastUser);
const section = (message, name) => message.split(/^# /m).find((part) => part.startsWith(`${name}\n`)) ?? '';
/** What a message offers: the models, and the agents with the price that stands beside the model of each, or null. */
const offered = (message) => ({
  models: section(message, 'Models').split('\n').flatMap((l) => (l.startsWith('- ') ? [l.slice(2)] : [])),
  agents: Object.fromEntries(section(message, 'Agents').split(/^## /m).slice(1).map((a) => [a.split('\n')[0], /^Model price: (.*)$/m.exec(a)?.[1] ?? null])),
});
/** The first message of a new task, which is cancelled then. */
async function firstMessage(request) {
  const before = told(request).length;
  const id = await newTask({ request });
  const all = await until('the first message to the Planner', () => told(request), (m) => m.length > before, 20_000);
  await api('POST', `/tasks/${id}/cancel`);
  return all.at(-1);
}
/** Revises the plan that waits, up to the next version. Gives what the Planner was told: one message when nothing was sent back. */
async function revise(id, request, feedback) {
  const [{ id: planId, version }] = (await task(id)).plans;
  const before = told(request).length;
  const { status, text } = await api('POST', `/plans/${planId}/revise`, { feedback });
  if (status !== 202) throw new Error(`revise: ${text}`);
  await planned(id, version + 1);
  return told(request).slice(before);
}
const REVISE = (feedback, ...more) => [`Revise the plan.\n\nFeedback from the user:\n${feedback}`, ...more].join('\n\n');
const EDITED = 'The user changed the plan in the card before this message. Keep these changes unless the feedback asks for something else:\n';
const EARLIER = 'The user picked these models in the card of an earlier version. Keep them unless the feedback asks for something else:\n';
const LOST = 'The user picked these models in the card, but they cannot run now. Choose another model for each of these rows:\n';

// --- the pages ------------------------------------------------------------------

const wanted = process.argv.slice(2);
mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch();
const problems = { csp: [], console: [], foreign: [], crash: [], width: [] };

async function open(url) {
  const context = await browser.newContext({ viewport: WIDE, colorScheme: 'dark', locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  const [name, ...value] = cookieValue().split('=');
  await context.addCookies([{ name, value: value.join('='), url: BASE }]);
  await context.exposeBinding('reportCsp', (_source, text) => problems.csp.push(text));
  await context.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.reportCsp(`${e.violatedDirective} ${e.blockedURI} on ${location.pathname}`)));
  context.on('weberror', (e) => problems.crash.push(String(e.error())));
  context.on('console', (m) => {
    // A refused request is a line that Chromium writes by itself, and so is a socket that goes away with app.
    if (['error', 'warning'].includes(m.type()) && !/status of [45]0[0-9]|WebSocket connection|net::ERR/.test(m.text())) problems.console.push(`${m.type()}: ${m.text()}`);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  /** What the page asked app to change, and the text of the editor each time that the page had it checked. */
  page.writes = [];
  page.checked = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(BASE) && !/^(data|blob):/.test(r.url())) problems.foreign.push(r.url());
    if (r.method() === 'GET') return;
    if (r.url().endsWith('/agents/validate')) page.checked.push(r.postDataJSON().content);
    else page.writes.push(`${r.method()} ${r.url().slice(`${BASE}/api`.length)}`);
  });
  await page.goto(`${BASE}${url}`);
  return page;
}
const done = (page) => page.context().close();
const button = (scope, name) => scope.getByRole('button', { name, exact: typeof name === 'string' });
const theme = (page, name) => page.evaluate((t) => void (document.documentElement.dataset.theme = t), name);

/** Whether something is wider than the window. A page can hide that: a box that scrolls down scrolls sideways too. */
async function tooWide(page) {
  return page.evaluate(() => {
    const wide = [];
    if (document.documentElement.scrollWidth > innerWidth) wide.push(`the page: ${document.documentElement.scrollWidth} > ${innerWidth}`);
    for (const el of document.querySelectorAll('main *')) {
      // A table, a code block and the session line scroll sideways on purpose.
      if (el.closest('.monaco-editor, pre, select, textarea, .overflow-x-auto') || el.scrollWidth <= el.clientWidth + 1 || !['auto', 'scroll'].includes(getComputedStyle(el).overflowX)) continue;
      wide.push(`${el.tagName.toLowerCase()} "${el.className.slice(0, 60)}": ${el.scrollWidth} > ${el.clientWidth}`);
    }
    return wide;
  });
}
/**
 * Both themes and both widths, of the page or of one part of it. On a phone the menu stands above the page, so there it is
 * left out. `at`: what a box that scrolls sideways begins with there.
 */
async function shoot(page, name, of = page, at = null) {
  for (const [size, where] of [[NARROW, '-narrow'], [WIDE, '']]) {
    await page.setViewportSize(size);
    await at?.evaluate((el) => {
      const box = el.closest('.overflow-x-auto');
      box.scrollLeft += el.getBoundingClientRect().left - box.getBoundingClientRect().left;
    });
    await sleep(300);
    problems.width.push(...(await tooWide(page)).map((text) => `${name}${where}: ${text}`));
    for (const t of ['light', 'dark']) {
      await theme(page, t);
      await sleep(150);
      await (of === page && size === NARROW ? page.locator('main') : of).screenshot({ path: path.join(SHOTS, `${name}${where}-${t}.png`), animations: 'disabled' });
    }
  }
}

/** The texts of a picker, in brackets when one cannot be picked. */
const options = (select) => select.locator('option').evaluateAll((all) => all.map((o) => (o.disabled ? `(${o.text})` : o.text)));
const shown = (select) => select.evaluate((s) => s.selectedOptions[0]?.text ?? null);
/** Why the chosen one cannot be used, from the text that a screen reader gets with the picker too. */
const reason = (select) =>
  select.evaluate((s) => {
    const texts = (s.getAttribute('aria-describedby') ?? '').split(' ').map((id) => (id && document.getElementById(id)?.innerText) || '');
    return texts.find((t) => t.startsWith('ใช้ไม่ได้')) ?? null;
  });
async function pick(select, text) {
  // A page that has just been opened waits for the list.
  const find = () => select.locator('option').evaluateAll((all, t) => all.find((o) => o.text.startsWith(t))?.value, text);
  const value = await until(`the option "${text}"`, find, (v) => v !== undefined, 8_000).catch(() => undefined);
  if (value === undefined) throw new Error(`no option "${text}" in ${JSON.stringify(await options(select))}`);
  await select.selectOption(value);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const offers = async (name, select, expected) => check(`${name} offers what it should`, same(await options(select), expected), await options(select));
/** Waits for what the page shows: it hears of a change from app. */
const shows = async (name, read, expected, timeout = 8_000) => {
  const ok = typeof expected === 'function' ? expected : (value) => same(value, expected);
  let last;
  await until(name, async () => (last = await read()), ok, timeout).catch(() => {});
  return check(name, ok(last), last);
};
/** With the keyboard alone: Tab goes to the picker, then `keys`. */
async function byKeyboard(page, name, select, keys, expected) {
  await select.evaluate((s) => {
    const before = [...document.querySelectorAll('a[href], button, input, textarea, select, [tabindex="0"]')].filter((el) => !el.disabled && el.checkVisibility());
    before[before.indexOf(s) - 1]?.focus();
  });
  await page.keyboard.press('Tab');
  const reached = await select.evaluate((s) => document.activeElement === s);
  for (const key of keys) await page.keyboard.press(key);
  await sleep(150);
  check(`${name}: Tab reaches it, and ${keys.join(' ')} picks ${expected}`, reached && (await shown(select)).startsWith(expected), { reached, shown: await shown(select) });
}
/** The reason stands below the picker, on more than one line when it has to, and never wider than the picker's own place. */
async function wraps(page, name, select) {
  await page.setViewportSize(NARROW);
  await sleep(250);
  const box = await select.evaluate((s) => {
    const p = document.getElementById(s.getAttribute('aria-describedby').split(' ').at(-1));
    const [a, b] = [s.getBoundingClientRect(), p.getBoundingClientRect()];
    return { below: b.top >= a.bottom - 1, picker: Math.round(a.width), text: Math.round(b.width), cut: p.scrollWidth > p.clientWidth + 1 };
  });
  check(`${name}: at 400 px the reason stands below the picker and is not wider`, box.below && !box.cut && box.text <= box.picker + 1, box);
  await page.setViewportSize(WIDE);
}

const planCard = (page) => page.getByRole('article', { name: 'แผนรอยืนยัน' });
const deltaCard = (page, key) => page.getByRole('article', { name: new RegExp(`(ขอเริ่ม|ขอเพิ่ม worker) ${key}$`) });
/** แก้แผน on the page, up to the next version. Gives what the Planner was told, as `revise` does. */
async function reviseOn(page, request, feedback) {
  const card = planCard(page);
  const version = Number(/v(\d+) · budget/.exec(await card.innerText())[1]);
  const before = told(request).length;
  await button(card, 'แก้แผน').click();
  await page.keyboard.type(feedback);
  await page.keyboard.press('Enter');
  await card.getByText(new RegExp(`^v${version + 1} · budget`)).waitFor({ timeout: 30_000 });
  return told(request).slice(before);
}
/** What stands under the pickers of a Plan card about the models that the Planner chose, from the texts that a screen reader gets with them. */
const notesOn = async (card) =>
  Object.fromEntries(
    await Promise.all(
      ['main', 'w1', 'w2'].map(async (key) => [
        key,
        await card.getByLabel(`Model ของ ${key}`).evaluate((s) => (s.getAttribute('aria-describedby') ?? '').split(' ').flatMap((id) => [...(document.getElementById(id)?.querySelectorAll('p') ?? [])].map((p) => p.innerText.trim()))),
      ]),
    ),
  );
const SWITCH_OFF = (label) => `สวิตช์ "Planner เลือกเองได้" ของ ${label} ปิดอยู่`;
const PICKED = (label) => `คุณเลือก ${label} ไว้ในแผนก่อนหน้า แผนนี้ใช้ model อื่น`;
const checksOn = (card) => card.getByRole('region', { name: 'คำเตือนจากการตรวจ' });
const modelIn = (scope) => scope.getByLabel('Model', { exact: true });
const effortIn = (scope) => scope.getByLabel('Effort', { exact: true });
/** A task whose plan waits, without the page. */
async function waitingPlan(request) {
  const id = await newTask({ request });
  await planned(id, 1);
  return id;
}
/** Stops what still works in a task, if anything does. */
async function stopTask(id) {
  await api('POST', `/tasks/${id}/stop`);
  await until('it has stopped', async () => (await task(id)).sessions.map((s) => s.status), (all) => !all.some((s) => ['queued', 'running', 'waiting'].includes(s)));
}
/** One whose main has asked for both workers, so that both kinds of the card wait. */
async function waitingCards() {
  const id = await waitingPlan('งานที่มี worker');
  const { status, text } = await api('POST', `/plans/${(await task(id)).plans[0].id}/approve`, {});
  if (status !== 200) throw new Error(`approve: ${text}`);
  await until('both cards', () => task(id), (t) => t.pendingApprovals.filter((c) => c.kind === 'plan_delta').length === 2);
  return id;
}

// --- the parts --------------------------------------------------------------------

const PARTS = {
  /** The section "Models", and the Planner's default below it. */
  async settings() {
    const page = await open('/settings');
    const list = page.getByRole('list', { name: 'รายการ model' });
    const rows = () => list.getByRole('listitem').evaluateAll((all) => all.map((li) => li.innerText.replace(/\s+/g, ' ').trim()));
    const row = async (text) => (await rows()).find((r) => r.includes(text)) ?? null;
    const planner = page.locator('#planner-model');
    const models = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Models' }) });
    const plannerSection = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Planner', exact: true }) });
    const save = button(page, 'บันทึก');
    const fable = page.getByRole('switch', { name: 'plan ของฉันรวม Fable' });
    const input = page.getByLabel('เพิ่ม model ด้วย ID');
    const alert = models.getByRole('alert');
    await list.waitFor();
    check('the list has the four families and the model of Ollama, with version and price', same((await rows()).map((r) => /^.*?(\$\S+ \/ \$\S+|ฟรี)/.exec(r)?.[0]), ['Opus 5.6 claude-opus-5-6 $4 / $20', 'Sonnet 5.6 claude-sonnet-5-6 $2 / $10', 'Fable 5.2 claude-fable-5-2 $8 / $40', 'Haiku 5.5 claude-haiku-5-5 $0.1 / $0.5', 'qwen3:8b ollama:qwen3:8b ฟรี']), await rows());
    check('Fable is off, with the reason', (await row('Fable 5.2')).includes(`ใช้ไม่ได้: ${OFF}`), await row('Fable 5.2'));
    await offers("the Planner's default", planner, KINDS);
    await byKeyboard(page, "the Planner's default", planner, ['ArrowDown', 'ArrowDown'], 'Haiku 5.5 · ตามรุ่นใหม่สุด');
    check('a pick waits for บันทึก', (await save.isEnabled()) && page.writes.length === 0, page.writes);
    await button(page, 'ยกเลิกการแก้').click();
    check('ยกเลิกการแก้ brings the stored one back', (await planner.inputValue()) === 'opus' && !(await save.isEnabled()));
    await shoot(page, '01-settings-models-off', models);

    await fable.click();
    await save.click();
    await shows('switched on, Fable can be used in the list', () => row('Fable 5.2'), (r) => r && !r.includes('ใช้ไม่ได้'));
    await shows("and in the Planner's default", () => options(planner), KINDS.map((t) => t.replace(/^\((.*) · ปิดอยู่.*\)$/, '$1')));
    // A default that cannot run any more.
    await pick(planner, 'Fable 5.2 · ตามรุ่นใหม่สุด');
    await save.click();
    await until('it is saved', async () => (await api('GET', '/settings')).json.values['planner.model'], (m) => m === 'fable');
    await fable.click();
    await save.click();
    await shows('switched off with Fable as the default, the picker keeps it and says why', () => reason(planner), `ใช้ไม่ได้: ${OFF}`);
    check('and it is the one that is chosen', (await shown(planner)) === 'Fable 5.2 · ตามรุ่นใหม่สุด · $8 / $40', await shown(planner));
    await wraps(page, "the Planner's default", planner);
    await shoot(page, '02-settings-planner-unavailable', plannerSection);
    const task = await open('/new');
    const plannerModel = task.getByLabel('Planner model');
    await plannerModel.waitFor();
    await task.getByLabel('อยากให้ทำอะไร').fill('งานเล็ก');
    await shows('New task shows the same reason', () => reason(plannerModel), `ใช้ไม่ได้: ${OFF}`);
    check('and drafts nothing until another model is picked', !(await button(task, /ร่างแผน/).isEnabled()) && (await task.getByText('ร่างไม่ได้จนกว่าจะเลือก model อื่น').isVisible()));
    await shoot(task, '03-new-task-default-unavailable');
    await pick(plannerModel, 'Sonnet 5.6');
    check('then it can', await button(task, /ร่างแผน/).isEnabled());
    await done(task);
    await pick(planner, 'Opus 5.6 · ตามรุ่นใหม่สุด');
    await save.click();
    await until('the default is back', async () => (await api('GET', '/settings')).json.values['planner.model'], (m) => m === 'opus');

    const before = messages().length;
    await input.fill(MISSING);
    await button(models, 'เพิ่ม').click();
    await shows('a wrong ID is refused', () => alert.innerText().catch(() => null), 'login ของคุณไม่มี model นี้ ตรวจ ID แล้วลองใหม่', 40_000);
    check('it stays in the field and is not in the list', (await input.inputValue()) === MISSING && (await row(MISSING)) === null);
    check('the check was one request of one token', messages().length === before + 1 && messages().at(-1).body.max_tokens === 1, messages().slice(before).map((c) => [c.body.model, c.body.max_tokens]));
    await shoot(page, '04-settings-wrong-id', models);
    await input.fill('Opus 5.5');
    await button(models, 'เพิ่ม').click();
    await shows('a name is no ID', () => alert.innerText().catch(() => null), 'ID ของ model Claude ขึ้นต้นด้วย claude- และมีแค่ตัวพิมพ์เล็ก ตัวเลข จุด และขีด');
    await input.fill('claude-opus-5-5');
    await input.press('Enter');
    await shows('Enter adds a valid ID', () => row('Opus 5.5'), (r) => r?.includes('$4 / $20') && r.includes('คุณเพิ่มเอง'), 40_000);
    check('and saves no setting', (await input.inputValue()) === '' && !(await save.isEnabled()) && !page.writes.slice(-1)[0].includes('/settings'), page.writes.slice(-3));
    check("the Planner's default offers it at once, as an exact version", (await options(planner)).includes('Opus 5.5 · ตรึงรุ่นนี้ · $4 / $20'), await options(planner));
    await input.fill('claude-opus-4-6');
    await input.press('Enter');
    await shows('an ID without a price says so', () => row('claude-opus-4-6'), (r) => r?.includes('ไม่รู้ราคา'), 40_000);

    await saveAgent('pinned', 'claude-opus-5-5', 'high');
    await saveAgent('ghost', MISSING, 'medium');
    await shows('an ID in use says by whom', () => row('Opus 5.5'), (r) => r?.includes('ใช้โดย agent pinned จึงลบไม่ได้'));
    check('and cannot be removed', await button(list, 'ลบ claude-opus-5-5').isDisabled());
    check('nor on the server', (await removeId('claude-opus-5-5')).json.error.code === 'model_in_use');
    await shows('an ID that the login does not have stands there with the reason', () => row(MISSING), (r) => r?.includes('ใช้ไม่ได้: login ของคุณไม่มี model นี้') && r.includes('ใช้โดย agent ghost'), 40_000);
    flag('ollama-down', true);
    await button(models, 'รีเฟรชรายการ').click();
    await shows('Ollama away: its model stays with the reason', () => row('qwen3:8b'), (r) => r?.includes('ใช้ไม่ได้: ต่อ Ollama ไม่ได้'), 40_000);
    await shoot(page, '05-settings-models-full', models);
    flag('ollama-down', false);
    await dropAgent('pinned', 'ghost');
    await shows('nothing uses it any more, so it can go', async () => (await button(list, 'ลบ claude-opus-5-5').isEnabled()) && !(await row(MISSING)), true);
    for (const id of ['claude-opus-5-5', 'claude-opus-4-6']) await button(list, `ลบ ${id}`).click();
    await shows('two removed: the list is as it was', async () => (await rows()).length, 5);
    await shows("and so is the Planner's default", () => options(planner), KINDS);
    await done(page);
  },

  /** What every picker offers, how it is used with the keyboard, and one whose stored model cannot run. */
  async pickers() {
    const why = 'login ของคุณไม่มี model นี้';
    await saveAgent('ghost', MISSING, 'medium');
    await saveAgent('local', 'ollama:qwen3:8b');
    await addId('claude-haiku-4-5');
    await until('the check of the missing ID', listed, (l) => l.models.find((m) => m.id === MISSING)?.unavailable === 'not_found', 60_000);
    const extra = ['claude-haiku-4-5 · ไม่รู้ราคา', `(${MISSING} · ไม่รู้ราคา · ${why})`];

    let page = await open('/new');
    let select = page.getByLabel('Planner model');
    await select.waitFor();
    await page.getByLabel('อยากให้ทำอะไร').fill('ดู picker');
    await shows("New task, the Planner's: Claude alone", () => options(select), [...VERSIONS, ...extra]);
    await byKeyboard(page, 'New task, the Planner', select, ['s'], 'Sonnet 5.6');
    await byKeyboard(page, 'New task, the Planner: past Fable, which is off', select, ['ArrowDown'], 'Haiku 5.5');
    const levels = () => page.getByRole('group', { name: 'Planner effort' }).getByRole('button').allInnerTexts();
    check('its efforts are xhigh and high', same((await levels()).sort(), ['high', 'xhigh']), await levels());
    await shoot(page, '10-new-task');
    await pick(select, 'claude-haiku-4-5');
    check('a model without effort says so', same(await levels(), []) && (await page.getByText('model นี้ไม่มีระดับ effort').isVisible()));

    await page.getByLabel('ข้าม Planner').click();
    select = modelIn(page);
    await shows('New task with ข้าม Planner: Ollama too', () => options(select), [...VERSIONS, ...extra, LOCAL]);
    await page.getByLabel('Agent', { exact: true }).selectOption('coder');
    check("it starts at the agent's own", (await shown(select)) === SONNET && (await effortIn(page).inputValue()) === 'high', [await shown(select), await effortIn(page).inputValue()]);
    await byKeyboard(page, 'New task with ข้าม Planner', select, ['q'], 'qwen3:8b');
    check('an Ollama model has no effort', (await effortIn(page).count()) === 0);
    await byKeyboard(page, 'New task with ข้าม Planner, back', select, ['Home'], 'Opus 5.6');
    await byKeyboard(page, 'its effort', effortIn(page), ['x'], 'xhigh');
    await page.getByLabel('Agent', { exact: true }).selectOption('writer');
    check('another agent begins with its own again', (await shown(select)) === SONNET && (await effortIn(page).inputValue()) === 'medium');
    await shoot(page, '11-new-task-skip');
    await page.getByLabel('Agent', { exact: true }).selectOption('ghost');
    check('an agent whose model cannot run: chosen, with the reason', (await shown(select)) === `${MISSING} · ไม่รู้ราคา` && (await reason(select)) === `ใช้ไม่ได้: ${why}`, [await shown(select), await reason(select)]);
    check('and it cannot start', !(await button(page, /เริ่มงาน/).isEnabled()) && (await page.getByText('เริ่มไม่ได้จนกว่าจะเลือก model อื่น').isVisible()));
    await wraps(page, 'New task with ข้าม Planner', select);
    await shoot(page, '12-new-task-skip-unavailable');
    check('showing all this wrote nothing', page.writes.length === 0, page.writes);
    await done(page);

    // An ID that the user adds and removes again while a plan names it: gone from the list, but still on its row.
    await addId('claude-opus-5-5');
    const plan = await waitingPlan('งานที่มี worker');
    page = await open(`/tasks/${plan}`);
    const card = planCard(page);
    await card.waitFor();
    for (const [name, own] of [['main', OPUS], ['w1', SONNET]]) {
      select = card.getByLabel(`Model ของ ${name}`);
      check(`Plan card, ${name}: the plan's own is chosen`, (await shown(select)) === own, await shown(select));
      await offers(`Plan card, ${name}`, select, [...VERSIONS, 'claude-haiku-4-5 · ไม่รู้ราคา', `(${MISSING} · ไม่รู้ราคา · ${why})`, 'Opus 5.5 · $4 / $20', LOCAL].sort(byPlace(await options(select))));
    }
    await byKeyboard(page, 'Plan card, main', card.getByLabel('Model ของ main'), ['s'], 'Sonnet 5.6');
    await byKeyboard(page, 'Plan card, the effort of main', card.getByLabel('Effort ของ main'), ['l'], 'low');
    await byKeyboard(page, 'Plan card, w1', card.getByLabel('Model ของ w1'), ['End'], 'qwen3:8b');
    check('w1 on Ollama: no effort and no อนุมัติอัตโนมัติ', (await card.getByLabel('Effort ของ w1').count()) === 0 && (await card.getByRole('switch', { name: 'อนุมัติอัตโนมัติของ w1' }).count()) === 0);
    await shoot(page, '13-plan-card', card);
    await pick(card.getByLabel('Model ของ w1'), 'Opus 5.5');
    await page.getByText(/แก้ในการ์ด 3 จุด · บันทึกแล้ว/).waitFor();
    await removeId('claude-opus-5-5');
    select = card.getByLabel('Model ของ w1');
    await shows('Plan card: a removed ID stays chosen, with the reason', () => reason(select), 'ใช้ไม่ได้: ไม่มีในรายการ model');
    check('and the checks of the plan name it', (await card.getByRole('region', { name: 'คำเตือนจากการตรวจ' }).innerText()).includes('w1: model "claude-opus-5-5" is not in the list of models'));
    await wraps(page, 'Plan card, w1', select);
    await shoot(page, '14-plan-card-unavailable', card);
    await button(card, /ยืนยันแผน/).click();
    await shows('Confirm is refused', () => card.getByRole('alert').innerText().catch(() => null), (t) => t?.includes('แผนนี้ยังไม่ผ่านการตรวจ'));
    await pick(select, 'Sonnet 5.6');
    await shows('another model can be picked on the row', () => reason(select), null);
    await done(page);
    await api('POST', `/tasks/${plan}/cancel`);

    page = await open(`/tasks/${await waitingCards()}`);
    for (const [key, name] of [['w1', 'the card of "รอฉันกด"'], ['w2', 'the card of a worker outside the plan']]) {
      const delta = deltaCard(page, key);
      await delta.waitFor();
      select = modelIn(delta);
      check(`${name}: it starts at what is stored`, (await shown(select)) === SONNET && (await effortIn(delta).inputValue()) === 'medium', [await shown(select), await effortIn(delta).inputValue()]);
      await offers(name, select, [...VERSIONS, ...extra, LOCAL]);
      await byKeyboard(page, name, select, ['End'], 'qwen3:8b');
      check(`${name}: on Ollama no effort and no อนุมัติอัตโนมัติ`, (await effortIn(delta).count()) === 0 && (await delta.getByRole('switch').count()) === 0);
      await byKeyboard(page, `${name}, back`, select, ['Home'], 'Opus 5.6');
      await byKeyboard(page, `${name}, its effort`, effortIn(delta), ['m', 'a'], 'max');
      await shoot(page, key === 'w1' ? '15-card-planned' : '16-card-outside', delta);
    }
    check('showing and picking wrote nothing', page.writes.length === 0, page.writes);
    await done(page);

    page = await open('/agents/ghost');
    select = modelIn(page);
    await shows('Agents: a family, an exact version, and Ollama', () => options(select), (all) => same(all.filter((t) => !t.includes('haiku-4-5') && !t.includes(MISSING)), [...KINDS, LOCAL]));
    check('Agents: a stored model that cannot run stays chosen, with the reason', (await reason(select)) === `ใช้ไม่ได้: ${why}`, await reason(select));
    await page.locator('.monaco-editor .view-line').first().waitFor();
    await wraps(page, 'Agents', select);
    await shoot(page, '17-agents-unavailable');
    await page.goto(`${BASE}/agents/local`);
    await shows('Agents: one on Ollama', () => shown(select), LOCAL);
    check('has no effort to pick', (await effortIn(page).count()) === 0);
    await done(page);
    await dropAgent('ghost', 'local');
    await removeId('claude-haiku-4-5');
  },

  /** What is picked is what runs, in the requests to the API. */
  async runs() {
    const page = await open('/new');
    await page.getByLabel('อยากให้ทำอะไร').fill('ทำงานนาน ข้าม');
    await page.getByLabel('ข้าม Planner').click();
    await page.getByLabel('Agent', { exact: true }).selectOption('coder');
    await pick(modelIn(page), 'Haiku 5.5');
    await effortIn(page).selectOption('low');
    const file = path.join(AGENTS, 'coder/AGENT.md');
    const agent = readFileSync(file, 'utf8');
    await button(page, /เริ่มงาน/).click();
    await page.waitForURL('**/tasks/*');
    await ranOn('New task with ข้าม Planner runs the pick', 'ทำงานนาน ข้าม', 'claude-haiku-5-5/low');
    await button(page, 'หยุดงาน').click();
    const stopped = page.getByRole('article', { name: /หยุดอยู่/ });
    await stopped.waitFor();
    await sleep(700);
    const first = ran('ทำงานนาน ข้าม').length;
    await button(stopped, 'ทำต่อ').click();
    await ranOn('and again after ทำต่อ', 'ทำงานนาน ข้าม', 'claude-haiku-5-5/low', { count: first + 1 });
    check('the resumed request says that it goes on', messages().some((c) => c.body.model === 'claude-haiku-5-5' && c.body.messages.some((m) => textsOf(m).join('').includes('Continue where you left off'))));
    check('AGENT.md is as it was', readFileSync(file, 'utf8') === agent);
    // It may be at its long job again, and it can write: the workers below would wait for it.
    await stopTask(page.url().split('/tasks/')[1]);

    await page.goto(`${BASE}/new`);
    await page.getByLabel('อยากให้ทำอะไร').fill('งานที่มี worker หนึ่งตัว');
    await pick(page.getByLabel('Planner model'), 'Sonnet 5.6');
    await page.getByRole('group', { name: 'Planner effort' }).getByRole('button', { name: 'high', exact: true }).click();
    await button(page, /ร่างแผน/).click();
    const card = planCard(page);
    await card.waitFor();
    await ranOn("the Planner's own model", 'งานที่มี worker หนึ่งตัว', 'claude-sonnet-5-6/high', { planner: true });
    await pick(card.getByLabel('Model ของ main'), 'Sonnet 5.6');
    await card.getByLabel('Effort ของ main').selectOption('low');
    flag('hold', true);
    await button(card, /ยืนยันแผน/).click();
    await deltaCard(page, 'w2').waitFor();
    await ranOn('main as picked on the Plan card', 'LEAD JOB', 'claude-sonnet-5-6/low');
    const id = page.url().split('/tasks/')[1];

    await pick(modelIn(deltaCard(page, 'w1')), 'Opus 5.6');
    await effortIn(deltaCard(page, 'w1')).selectOption('xhigh');
    await pick(modelIn(deltaCard(page, 'w2')), 'Haiku 5.5');
    await effortIn(deltaCard(page, 'w2')).selectOption('max');
    await button(page, 'เริ่ม w1').click();
    await ranOn('w1 ("รอฉันกด") as picked on its card', 'WORKER JOB w1', 'claude-opus-5-6/xhigh');
    await sleep(700);
    await button(page, 'อนุมัติและเริ่ม w2').click();
    const worker = (key) => sql(`select status, model, effort from sessions where task_id = '${id}' and key = '${key}'`)[0];
    await shows('w2 waits in the queue with its pick, because w1 writes', () => worker('w2'), { status: 'queued', model: 'claude-haiku-5-5', effort: 'max' });
    const restarted = Date.now();
    stack('restart', 'app');
    await connected();
    check(`after a restart of app (${Math.round((Date.now() - restarted) / 1000)} s) it still waits with its pick`, same(worker('w2'), { status: 'queued', model: 'claude-haiku-5-5', effort: 'max' }) && ran('WORKER JOB w2').length === 0, worker('w2'));
    flag('hold', false);
    await ranOn('w2 (outside the plan) starts as picked on its card, after the restart', 'WORKER JOB w2', 'claude-haiku-5-5/max');
    await shows('both hand in their report', async () => (await task(id)).sessions.map((s) => s.status), (all) => same(all, ['idle', 'done', 'done']), 30_000);
    await ranOn('main went on as picked', 'LEAD JOB', 'claude-sonnet-5-6/low', { count: 4 });
    await done(page);
  },

  /** Showing is not editing (decision 31). */
  async showing() {
    // What the pickers show for these is not what is stored: no effort at all, a lower one, a version for a family.
    await addId('claude-haiku-4-5');
    await saveAgent('older', 'claude-haiku-4-5', 'high');
    await until('the check of the older ID', listed, (l) => l.models.find((m) => m.id === 'claude-haiku-4-5')?.checked);
    // Files that another editor wrote. Monaco has its own idea of line ends.
    const plain = (name) => agentMd(name, 'sonnet', 'high');
    const written = { crlf: plain('crlf').replaceAll('\n', '\r\n'), mixed: plain('mixed').replace('role: both\n', 'role: both\r\n'), bom: `\uFEFF${plain('bom')}` };
    for (const [name, content] of Object.entries(written)) {
      mkdirSync(path.join(AGENTS, name), { recursive: true });
      writeFileSync(path.join(AGENTS, name, 'AGENT.md'), content);
    }
    await until('app has read them', async () => (await api('GET', '/agents')).json.agents.map((a) => a.name), (all) => Object.keys(written).every((name) => all.includes(name)));
    const files = () => Object.fromEntries(readdirSync(AGENTS).map((name) => [name, readFileSync(path.join(AGENTS, name, 'AGENT.md'), 'utf8')]));
    const [agents, stored] = [files(), (await api('GET', '/settings')).json.values];

    let page = await open('/settings');
    await page.getByRole('list', { name: 'รายการ model' }).waitFor();
    await sleep(1500);
    check('Settings: nothing to save', !(await button(page, 'บันทึก').isEnabled()) && !(await button(page, 'ยกเลิกการแก้').isEnabled()));
    check('Settings: nothing was sent or changed', page.writes.length === 0 && same((await api('GET', '/settings')).json.values, stored), page.writes);
    await done(page);

    page = await open('/agents');
    for (const name of Object.keys(agents)) {
      await page.getByRole('navigation', { name: 'รายการ agent' }).getByRole('link', { name: new RegExp(`^${name}\\b`) }).click();
      await page.getByRole('region', { name: `AGENT.md ของ ${name}` }).locator('.monaco-editor .view-line').first().waitFor();
      await sleep(500);
    }
    const marked = await page.getByRole('navigation', { name: 'รายการ agent' }).getByRole('link').filter({ hasText: 'ยังไม่บันทึก' }).allInnerTexts();
    check('Agents: every page was open and no agent is marked as changed', marked.length === 0, marked);
    check('Agents: nothing was sent, and every file is as it was', page.writes.length === 0 && same(files(), agents), page.writes);
    await page.goto(`${BASE}/agents/older`);
    await modelIn(page).waitFor();
    await shows('Agents: a stored effort that the model does not have is not offered', () => effortIn(page).count(), 0);
    await done(page);

    const id = await waitingPlan('งานที่มี worker');
    const { id: planId, plan } = (await task(id)).plans[0];
    page = await open(`/tasks/${id}`);
    const card = planCard(page);
    await card.waitFor();
    await sleep(1500);
    const line = () => card.getByRole('status').innerText();
    const edited = () => sql(`select edited_json from plans where id = '${planId}'`)[0].edited_json;
    check('Plan card: it says that nothing is edited, and nothing was sent', (await line()).startsWith('ปรับชื่องาน') && page.writes.length === 0 && edited() === null, [await line(), page.writes]);
    check('Plan card: the plan names families, and the page shows their versions', same([plan.main.model, plan.workers[0].model], ['opus', 'sonnet']) && (await shown(card.getByLabel('Model ของ main'))) === OPUS);
    await pick(card.getByLabel('Model ของ main'), 'Sonnet 5.6');
    await shows('Plan card: a pick is one edit', line, 'แก้ในการ์ด 1 จุด · บันทึกแล้ว');
    await pick(card.getByLabel('Model ของ main'), 'Opus 5.6');
    await shows('Plan card: going back is none', line, (t) => t.startsWith('ปรับชื่องาน'));
    await shows('and none is stored', edited, null);
    await done(page);
    await api('POST', `/tasks/${id}/cancel`);
    await dropAgent('older', ...Object.keys(written));
    await removeId('claude-haiku-4-5');
  },

  /** The Agents page with the real editor. */
  async editor() {
    const original = agentMd('commented', 'sonnet                # mine', 'high                 # mine too').replace('Do what you are asked.', 'You are a test.\n\nThe last line.');
    const file = path.join(AGENTS, 'commented/AGENT.md');
    const res = await api('PUT', '/agents/commented', { content: original });
    if (res.status !== 200) throw new Error(res.text);
    const page = await open('/agents/commented');
    const [model, effort] = [modelIn(page), effortIn(page)];
    const lineOf = (text) => page.locator('.monaco-editor .view-line').filter({ hasText: text });
    await lineOf('You are a test.').waitFor();
    await until('the page has checked the text', () => page.checked.length, (n) => n > 0);
    /** The text as the page has it now: it sends it to be checked a moment after each change. */
    const text = async () => {
      await sleep(500);
      return page.checked.at(-1);
    };
    /** The lines that Monaco draws, from the top. */
    const drawn = () =>
      page.locator('.monaco-editor .view-lines').evaluate((all) => [...all.querySelectorAll('.view-line')].sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top)).map((l) => l.textContent.replaceAll('\u00a0', ' ')));
    const cursor = () => page.locator('.monaco-editor .cursors-layer .cursor').first().evaluate((c) => ({ left: c.style.left, top: c.style.top }));
    /** Focus as Tab gives it, so the cursor stays where it is. */
    const focus = () => page.locator('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea').first().focus();
    const line = (all, name) => all.split('\n').find((l) => l.startsWith(`${name}:`)) ?? null;
    const [MODEL, EFFORT] = [line(original, 'model'), line(original, 'effort')];
    const saved = () => readFileSync(file, 'utf8') === original;
    const clickEnd = async (of) => {
      await lineOf(of).click();
      await page.keyboard.press('End');
    };

    // The cursor below the two lines, at the end of a line of the instructions.
    await clickEnd('You are a test.');
    const at = await cursor();
    await pick(model, 'Opus 5.6 · ตรึงรุ่นนี้');
    let now = await text();
    const pinned = 'model: claude-opus-5-6       # mine';
    check('a pick changes the line model: and nothing else, and the comment stays in its column', now === original.replace(MODEL, pinned), line(now, 'model'));
    check('and Monaco draws it', (await drawn()).includes(pinned), await drawn());
    check('the cursor is where it was', same(await cursor(), at), [at, await cursor()]);
    check('the page says that it is not saved', (await page.getByRole('navigation', { name: 'รายการ agent' }).innerText()).includes('ยังไม่บันทึก') && saved());
    await shoot(page, '20-agents-picked');
    await focus();
    await page.keyboard.press('Control+z');
    now = await text();
    check('one undo brings the text back', now === original, line(now, 'model'));
    check('the cursor is still there', same(await cursor(), at), [at, await cursor()]);
    check('the picker follows, and nothing is marked as changed', (await shown(model)).startsWith('Sonnet 5.6 · ตามรุ่นใหม่สุด') && (await button(page, 'ทิ้งที่แก้').count()) === 0, await shown(model));
    await page.keyboard.press('Control+Shift+z');
    check('one redo picks again', (await text()) === original.replace(MODEL, pinned));
    await lineOf('The last line.').click();
    await page.keyboard.press('Control+z');
    check('one undo after a click somewhere else too', (await text()) === original);

    // Typed text that is not saved, then a pick.
    await clickEnd('You are a test.');
    await page.keyboard.type(' Typed.');
    const typed = await text();
    const typedAt = await cursor();
    await effort.selectOption('max');
    now = await text();
    check('a pick of the effort keeps what was typed', typed === original.replace('a test.', 'a test. Typed.') && now === typed.replace(EFFORT, 'effort: max                  # mine too'), line(now, 'effort'));
    check('and the cursor behind it', same(await cursor(), typedAt), [typedAt, await cursor()]);
    await focus();
    await page.keyboard.type('X');
    check('typing goes on at the cursor', (await text()) === now.replace(' Typed.', ' Typed.X'));
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    check('two undos: the X, then the pick, and the typed text stays', (await text()) === typed, line(await text(), 'effort'));
    await button(page, 'ทิ้งที่แก้').click();
    check('ทิ้งที่แก้ brings the file back', (await text()) === original && saved());

    // Claude to Ollama and back.
    await clickEnd('You are a test.');
    const above = await cursor();
    await pick(model, 'qwen3:8b');
    now = await text();
    check('to Ollama: the line effort: goes, with its comment', now === original.replace(MODEL, 'model: ollama:qwen3:8b       # mine').replace(`${EFFORT}\n`, ''), [line(now, 'model'), line(now, 'effort')]);
    check('the picker of the effort goes with it', (await effort.count()) === 0);
    check('the cursor stays in its text, one line higher', same(await cursor(), { left: above.left, top: `${parseFloat(above.top) - 22}px` }), [above, await cursor()]);
    await shoot(page, '21-agents-ollama');
    await pick(model, 'Sonnet 5.6 · ตามรุ่นใหม่สุด');
    now = await text();
    check('back to Claude: it comes back as medium', now === original.replace(EFFORT, 'effort: medium') && (await effort.inputValue()) === 'medium', [line(now, 'model'), line(now, 'effort')]);
    check('and the cursor is where it was', same(await cursor(), above), [above, await cursor()]);
    await focus();
    await page.keyboard.press('Control+z');
    check('one undo: on Ollama again', line(await text(), 'model') === 'model: ollama:qwen3:8b       # mine' && line(await text(), 'effort') === null);
    await page.keyboard.press('Control+z');
    check('a second one: as it was, with effort: high', (await text()) === original);

    // Front matter that cannot be read.
    for (const [name, more, why] of [
      ['name', ' x: y: z', 'YAML ใน front matter ผิด ดูปัญหาใต้ editor'],
      ['role', '\nmodel: opus', 'มีบรรทัด model: มากกว่าหนึ่งบรรทัด'],
    ]) {
      await clickEnd(new RegExp(`^${name}:`));
      await page.keyboard.type(more);
      const broken = await text();
      const hint = page.getByText(`เลือกตรงนี้ไม่ได้: ${why} แก้ใน editor ก่อน`);
      await hint.waitFor({ timeout: 5_000 }).catch(() => {});
      check(`broken at ${name}: the picker is off with the reason, and the text stays`, (await hint.isVisible()) && (await model.isDisabled()) && broken === original.replace(line(original, name), `${line(original, name)}${more}`), [await model.isDisabled(), broken]);
      if (name === 'name') await shoot(page, '22-agents-broken');
      await button(page, 'ทิ้งที่แก้').click();
      await shows(`and works again without it (${name})`, () => model.isEnabled(), true);
    }
    check('nothing was sent to app all this time', page.writes.length === 0 && saved(), page.writes);

    await pick(model, 'Opus 5.6 · ตามรุ่นใหม่สุด');
    await button(page, 'บันทึก').click();
    await page.getByText('บันทึกแล้ว มีผลกับ session ใหม่').waitFor();
    check('บันทึก writes the picked line and nothing else', readFileSync(file, 'utf8') === original.replace(MODEL, 'model: opus                  # mine'), line(readFileSync(file, 'utf8'), 'model'));
    await done(page);

    // A file as other editors leave it: Monaco has neither a BOM nor two kinds of line ends.
    const odd = `\uFEFF${agentMd('odd', 'sonnet', 'high').replace('role: both\n', 'role: both\r\n')}`;
    const oddFile = path.join(AGENTS, 'odd/AGENT.md');
    mkdirSync(path.dirname(oddFile), { recursive: true });
    writeFileSync(oddFile, odd);
    await until('app has read it', async () => (await api('GET', '/agents')).json.agents.map((a) => a.name), (all) => all.includes('odd'));
    const other = await open('/agents/odd');
    await pick(modelIn(other), 'Opus 5.6 · ตามรุ่นใหม่สุด');
    await button(other, 'บันทึก').click();
    await other.getByText('บันทึกแล้ว มีผลกับ session ใหม่').waitFor();
    check('a BOM and two kinds of line ends stay when a pick is saved', readFileSync(oddFile, 'utf8') === odd.replace('model: sonnet', 'model: opus'), JSON.stringify(readFileSync(oddFile, 'utf8')));
    await done(other);
    await dropAgent('commented', 'odd');
  },

  /** Fable is picked while its switch is on, which then goes off. */
  async fable() {
    const FABLE = 'claude-fable-5-2';
    const on = (value) => setting({ 'models.fable_included': value });
    const fableRuns = () => messages().filter((c) => c.body.model.includes('fable')).length;
    await on(true);
    const plan = await waitingPlan('งานเล็ก Fable');
    const cards = await waitingCards();
    const [skip, planner, waiting, delta, running] = [await open('/new'), await open('/new'), await open(`/tasks/${plan}`), await open(`/tasks/${cards}`), await open('/new')];

    await running.getByLabel('อยากให้ทำอะไร').fill('ทำงานนาน Fable');
    await running.getByLabel('ข้าม Planner').click();
    await running.getByLabel('Agent', { exact: true }).selectOption('coder');
    await pick(modelIn(running), 'Fable 5.2');
    await button(running, /เริ่มงาน/).click();
    await ranOn('the switch on: a session runs on Fable', 'ทำงานนาน Fable', `${FABLE}/high`);
    await button(running, 'หยุดงาน').click();
    await running.getByRole('article', { name: /หยุดอยู่/ }).waitFor();

    await skip.getByLabel('อยากให้ทำอะไร').fill('ไม่ควรเริ่ม');
    await skip.getByLabel('ข้าม Planner').click();
    await pick(modelIn(skip), 'Fable 5.2');
    await planner.getByLabel('อยากให้ทำอะไร').fill('ไม่ควรร่าง');
    await pick(planner.getByLabel('Planner model'), 'Fable 5.2');
    const card = planCard(waiting);
    await pick(card.getByLabel('Model ของ main'), 'Fable 5.2');
    await waiting.getByText(/แก้ในการ์ด 1 จุด · บันทึกแล้ว/).waitFor();
    const w1 = deltaCard(delta, 'w1');
    await pick(modelIn(w1), 'Fable 5.2');
    check('the switch on: each picker takes it without a word', (await Promise.all([modelIn(skip), planner.getByLabel('Planner model'), card.getByLabel('Model ของ main'), modelIn(w1)].map(reason))).every((r) => r === null) && (await button(skip, /เริ่มงาน/).isEnabled()) && (await button(planner, /ร่างแผน/).isEnabled()));

    const before = fableRuns();
    await on(false);
    for (const [name, select] of [['New task with ข้าม Planner', modelIn(skip)], ['New task', planner.getByLabel('Planner model')], ['the Plan card', card.getByLabel('Model ของ main')], ['the Plan delta card', modelIn(w1)]]) {
      await shows(`the switch off: ${name} says why, without a reload`, () => reason(select), `ใช้ไม่ได้: ${OFF}`);
      check(`and ${name} keeps the pick`, (await shown(select)) === 'Fable 5.2 · $8 / $40', await shown(select));
    }
    check('New task cannot start either way', !(await button(skip, /เริ่มงาน/).isEnabled()) && !(await button(planner, /ร่างแผน/).isEnabled()));
    await shoot(skip, '30-fable-off-new-task');
    await button(card, /ยืนยันแผน/).click();
    await shows('Confirm is refused, with the row that is wrong', () => card.getByRole('alert').innerText().catch(() => null), (t) => t?.includes('แผนนี้ยังไม่ผ่านการตรวจ') && t.includes(`main: model "${FABLE}" is off, because it can use paid credits`));
    await shoot(waiting, '31-fable-off-plan-card', card);
    await button(w1, 'เริ่ม w1').click();
    await shows('the Plan delta card is refused, and stays', () => w1.getByRole('alert').innerText().catch(() => null), 'Fable ปิดอยู่ เพราะอาจใช้ paid credit เปิด "plan ของฉันรวม Fable" ใน Settings ก่อน');
    await shoot(delta, '32-fable-off-card', w1);
    const refused = async (body) => (await api('POST', '/tasks', { workspaceId, request: 'ไม่ควรเริ่ม', ...body })).json?.error?.code;
    check('the server refuses both kinds of New task by itself', same([await refused({ skipPlanner: true, agent: 'coder', model: FABLE }), await refused({ plannerModel: FABLE })], ['fable_off', 'fable_off']));
    await sleep(700);
    await button(running.getByRole('article', { name: /หยุดอยู่/ }), 'ทำต่อ').click();
    await shows('and Resume of the session on Fable', () => running.getByRole('alert').first().innerText().catch(() => null), (t) => t?.startsWith('Fable ปิดอยู่'));
    check('no request went to Fable after the switch', fableRuns() === before && ran('ไม่ควรเริ่ม').length === 0, fableRuns() - before);
    for (const page of [skip, planner, waiting, delta, running]) await done(page);
  },

  /** A plan and a session whose model has left the list, because the user removed the ID. */
  async gone() {
    // The second is an ID that no file of ours names, without effort levels: once it is gone, nothing says so any more.
    for (const [id, label, drafts, works] of [
      ['claude-opus-5-5', 'Opus 5.5', 'xhigh', 'low'],
      ['claude-haiku-4-5', 'claude-haiku-4-5', 'none', 'none'],
    ]) {
      if ((await addId(id)).status !== 200) throw new Error(`cannot add ${id}`);
      const page = await open('/new');
      await page.getByLabel('อยากให้ทำอะไร').fill(`งานเล็ก ${id}`);
      await until('the ID is offered', () => options(page.getByLabel('Planner model')), (all) => all.some((t) => t.startsWith(label)));
      await pick(page.getByLabel('Planner model'), label);
      await button(page, /ร่างแผน/).click();
      await planCard(page).waitFor();
      const taskId = page.url().split('/tasks/')[1];
      // An agent that only reads: one that writes would wait for the other ID's session, which holds the write lock.
      const session = await newTask({ request: `ทำงานนาน ${id}`, skipPlanner: true, agent: 'assistant', model: id, effort: 'low' });
      await until('the session works', () => ran(`ทำงานนาน ${id}`).length, (n) => n > 0);
      await stopTask(session);
      const removed = await removeId(id);
      check(`${id} leaves the list, because nothing names it`, removed.status === 200 && !removed.json.models.some((m) => m.id === id), removed.text);
      await ranOn(`the Planner drafts on ${id}`, `งานเล็ก ${id}`, `${id}/${drafts}`, { planner: true });
      const drafted = ran(`งานเล็ก ${id}`, { planner: true }).length;
      await button(planCard(page), 'แก้แผน').click();
      await page.keyboard.type('ขอสั้นกว่านี้');
      await page.keyboard.press('Enter');
      await shows(`แก้แผน still works (${id})`, async () => (await task(taskId)).plans[0]?.version, 2, 30_000);
      await ranOn('and the Planner stays on it', `งานเล็ก ${id}`, `${id}/${drafts}`, { planner: true, count: drafted + 1 });
      check('the page shows no error', (await page.getByRole('alert').count()) === 0, await page.getByRole('alert').allInnerTexts());
      if (drafts === 'none') await shoot(page, '40-plan-of-a-removed-planner-model');
      const before = ran(`ทำงานนาน ${id}`).length;
      const { sessions } = await task(session);
      check('Resume is taken too', (await api('POST', `/sessions/${sessions[0].id}/resume`)).status < 300);
      await ranOn('and the session stays on it', `ทำงานนาน ${id}`, `${id}/${works}`, { count: before + 1 });
      await stopTask(session);
      await done(page);
    }
  },

  /** The switches that say what the Planner may pick by itself, and the agents and models that it reads (decisions 6, 19, 29 and 34 to 40). */
  async switches() {
    const [SAME, REVISED, STOPPED] = ['ตามกติกา ค่าเริ่มต้น', 'ตามกติกา แก้แผน', 'ตามกติกา ร่างช้า'];
    const CHANGED = 'The agents and models that you can choose from have changed. These two lists replace the earlier ones. Where the plan uses an agent or a model that is not in them any more, choose another, except a model that the user picked in the card.';
    const QWEN = 'ollama:qwen3:8b';
    const FREE = 'local, free, context 65536 tokens';
    await saveAgent('quick', 'haiku', 'low');
    await saveAgent('local', QWEN);
    const page = await open('/settings');
    const list = page.getByRole('list', { name: 'รายการ model' });
    const models = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Models' }) });
    const save = button(page, 'บันทึก');
    const included = page.getByRole('switch', { name: 'plan ของฉันรวม Fable' });
    const input = page.getByLabel('เพิ่ม model ด้วย ID');
    const switchOf = (label) => list.getByRole('switch', { name: `Planner เลือก ${label} เองได้` });
    const states = () =>
      list.getByRole('switch').evaluateAll((all) => Object.fromEntries(all.map((s) => [/^Planner เลือก (.*) เองได้$/.exec(s.ariaLabel)[1], `${s.ariaChecked === 'true' ? 'on' : 'off'}${s.disabled ? ', disabled' : ''}`])));
    const state = async (label) => (await states())[label];
    const START = { 'Opus 5.6': 'on', 'Sonnet 5.6': 'on', 'Fable 5.2': 'off, disabled', 'Haiku 5.5': 'on', 'qwen3:8b': 'off' };
    // No price beside a model that the list has.
    const PRICES = { assistant: null, coder: null, local: FREE, orchestrator: null, quick: null, researcher: null, reviewer: null, writer: null };

    await shows('every model has a switch: on for three families, off for Fable and for the model of Ollama', states, START);
    check("Fable's cannot be turned while Fable is off, and says why", (await reason(switchOf('Fable 5.2'))) === `ใช้ไม่ได้: ${OFF}`, await reason(switchOf('Fable 5.2')));
    check('nor on the server', (await turn('fable', true)).json?.error?.code === 'fable_off');
    await setting({ 'ollama.worker_model': QWEN });
    await shows('the model that Settings gives to workers on Ollama is on by itself', () => state('qwen3:8b'), 'on');
    await setting({ 'ollama.worker_model': null });
    await shows('and only as long as Settings names it', () => state('qwen3:8b'), 'off');

    const [first, revised, stopped] = await Promise.all([firstMessage(SAME), waitingPlan(REVISED), newTask({ request: STOPPED })]);
    await until('the slow draft', () => told(STOPPED).length, (n) => n === 1);
    await api('POST', `/tasks/${stopped}/stop`);
    // Its next message has the first one in it again, because that got no answer.
    flag('fast', true);
    check('the first message has the models that are on', same(offered(first).models, [TOLD.opus, TOLD.sonnet, TOLD.haiku]), offered(first).models);
    check('and the agents, with the price beside a model that it does not list', same(offered(first).agents, PRICES), offered(first).agents);
    const rules = readFileSync(path.join(import.meta.dirname, '../apps/app/assets/prompts/planner.md'), 'utf8').trim();
    check('the Planner works by the planner.md of this repo', JSON.stringify(messages().find(isPlanner).body.system).includes(JSON.stringify(rules).slice(1, -1)));
    let sent = await revise(revised, REVISED, 'ขอสั้นลง');
    check('a revise with no change carries no lists', same(sent, [REVISE('ขอสั้นลง')]), sent);

    await switchOf('Opus 5.6').focus();
    for (const key of ['Tab', 'Tab']) await page.keyboard.press(key);
    const reached = await switchOf('Haiku 5.5').evaluate((s) => document.activeElement === s);
    await page.keyboard.press('Space');
    await shows('Tab goes from switch to switch, past the disabled one, and Space turns it', async () => [reached, await state('Haiku 5.5')], [true, 'off']);
    check('it is done at once, and there is nothing to save', same(page.writes, ['PUT /models/planner']) && !(await save.isEnabled()), page.writes);
    await page.reload();
    await shows('it is off after a reload too', states, { ...START, 'Haiku 5.5': 'off' });

    const [without, news] = await Promise.all([
      firstMessage('ตามกติกา ปิด haiku'),
      revise(revised, REVISED, 'ขอสั้นลงอีก'),
      // No plan yet: its first draft was stopped.
      api('POST', `/tasks/${stopped}/planner/revise`, { feedback: 'ขอแผนสั้นๆ' }).then(() => planned(stopped, 1, 20_000)),
    ]);
    flag('fast', false);
    const lists = `${CHANGED}\n\n${without.slice(0, without.indexOf('\n\n# Limits'))}\n\n# Message\n\n`;
    check('a family that is off is only at the agent whose own model it is, with its price', same(offered(without), { models: [TOLD.opus, TOLD.sonnet], agents: { ...PRICES, quick: COST.haiku } }), offered(without));
    check('the next revise begins with these lists', same(news, [`${lists}${REVISE('ขอสั้นลงอีก')}`]), news);
    const redraft = told(STOPPED).slice(1);
    check('so does แก้แผน without a plan, once', redraft.length === 1 && redraft[0].endsWith(`${lists}There is no plan yet: the last draft ended without one. Draft the plan.\n\nFeedback from the user:\nขอแผนสั้นๆ`), redraft);
    sent = await revise(revised, REVISED, 'ขอสั้นลงอีกนิด');
    check('and the one after it carries none', same(sent, [REVISE('ขอสั้นลงอีกนิด')]), sent);

    const add = async () => {
      await input.fill('claude-opus-5-5');
      await input.press('Enter');
      await switchOf('Opus 5.5').waitFor({ timeout: 40_000 });
    };
    await add();
    check('an added ID starts as off', (await state('Opus 5.5')) === 'off');
    await switchOf('Opus 5.5').click();
    await shows('and can be turned on', () => state('Opus 5.5'), 'on');
    await button(list, 'ลบ claude-opus-5-5').click();
    await switchOf('Opus 5.5').waitFor({ state: 'detached' });
    await add();
    check('removed and added again, it is off again', (await state('Opus 5.5')) === 'off');
    await switchOf('Opus 5.5').click();
    await included.click();
    await save.click();
    await shows("with Fable in the plan, Fable's can be turned", () => state('Fable 5.2'), 'off');
    await switchOf('Fable 5.2').click();
    await shows('and it turns', () => state('Fable 5.2'), 'on');
    const more = offered(await firstMessage('ตามกติกา รวม Fable')).models;
    check('the first message has Fable and the added ID then', same(more, [TOLD.opus, TOLD.sonnet, TOLD.fable, TOLD.older]), more);
    await included.click();
    await save.click();
    await shows('Fable off again: the switch cannot be turned, and keeps what was set', () => state('Fable 5.2'), 'on, disabled');

    await switchOf('qwen3:8b').click();
    await shows('the one of Ollama turns too', () => state('qwen3:8b'), 'on');
    await shoot(page, '50-settings-switches', models);
    for (const [size, where] of [[NARROW, ' at 400 px'], [WIDE, '']]) {
      await page.setViewportSize(size);
      await sleep(250);
      const column = await list.getByRole('switch').evaluateAll((all) => [...new Set(all.map((s) => Math.round(s.getBoundingClientRect().right)))]);
      check(`the switches stand in one column${where}`, column.length === 1, column);
      const line = await switchOf('Opus 5.5').evaluate((s) => [...s.closest('li').querySelectorAll('button')].map((b) => b.getBoundingClientRect()).map((r) => r.top + r.height / 2));
      check(`the bin of an added ID stands in line with its switch${where}`, line.length === 2 && Math.abs(line[0] - line[1]) <= 1, line);
    }
    const AWAY = { models: [TOLD.opus, TOLD.sonnet, TOLD.older], agents: { ...PRICES, local: undefined, quick: COST.haiku } };
    const here = offered(await firstMessage('ตามกติกา Ollama ตอบ'));
    check('Ollama answers: its model is there, and Fable is not, whatever its switch says', same(here, { models: [...AWAY.models, `${QWEN}: ${FREE}`], agents: { ...PRICES, local: null, quick: COST.haiku } }), here);
    flag('ollama-down', true);
    const away = offered(await firstMessage('ตามกติกา Ollama ไม่ตอบ'));
    check('Ollama does not answer: neither its model nor the agent that runs on it', same(away, AWAY), away);
    const other = await open('/new');
    await shows('New task names the agent that is left out, with the reason', () => other.getByRole('region', { name: 'Agents ที่ Planner เลือกได้' }).innerText(), (t) => t?.includes('อีก 1 agent ใช้ model ที่ใช้ไม่ได้ตอนนี้ Planner จึงไม่เลือก: local (ต่อ Ollama ไม่ได้)'));
    await shoot(other, '51-new-task-agent-left-out');
    await done(other);
    flag('ollama-down', false);

    for (const label of ['Opus 5.6', 'Sonnet 5.6', 'Opus 5.5', 'qwen3:8b']) await switchOf(label).click();
    await shows('every switch can be off', states, { 'Opus 5.6': 'off', 'Sonnet 5.6': 'off', 'Fable 5.2': 'on, disabled', 'Haiku 5.5': 'off', 'Opus 5.5': 'off', 'qwen3:8b': 'off' });
    const none = await firstMessage('ตามกติกา ปิดทุกสวิตช์');
    const { opus, sonnet, haiku } = COST;
    check('the Planner reads then that every session gets the model of its agent', section(none, 'Models').endsWith('There is no model in this list now: give every session the model of its agent.\n\n') && offered(none).models.length === 0, section(none, 'Models'));
    check('with the price at each agent', same(offered(none).agents, { assistant: sonnet, coder: sonnet, local: FREE, orchestrator: opus, quick: haiku, researcher: sonnet, reviewer: sonnet, writer: sonnet }), offered(none).agents);

    await setting({ 'models.fable_included': true });
    for (const [id, on] of Object.entries({ opus: true, sonnet: true, haiku: true, fable: false })) await turn(id, on);
    await setting({ 'models.fable_included': false });
    await removeId('claude-opus-5-5');
    await shows('all as at the start', states, START);
    check('the same switches give the same first message, byte for byte', (await firstMessage(SAME)) === first);
    await done(page);
    for (const id of [revised, stopped]) await api('POST', `/tasks/${id}/cancel`);
    await dropAgent('quick', 'local');

    // Every agent that can be main on a model that cannot run.
    const leads = ['assistant', 'coder', 'orchestrator', 'writer'];
    const files = Object.fromEntries(leads.map((name) => [name, readFileSync(path.join(AGENTS, name, 'AGENT.md'), 'utf8')]));
    for (const name of leads) await api('PUT', `/agents/${name}`, { content: files[name].replace(/^model: \w+/m, 'model: fable') });
    const idle = await open('/new');
    await idle.getByText('ตอนนี้ไม่มี agent ที่ Planner ให้เป็น main ได้ จึงยังร่างแผนไม่ได้').waitFor();
    await idle.getByLabel('อยากให้ทำอะไร').fill('ไม่มีใครเป็น main');
    const before = (await api('GET', '/tasks')).json.tasks.length;
    await button(idle, /ร่างแผน/).click();
    await shows('no agent for main: New task is refused, with the reason for each agent', () => idle.getByRole('alert').getByRole('listitem').allInnerTexts(), leads.map((name) => `${name}: model: Fable 5.2 is off, because it can use paid credits. Turn on "plan ของฉันรวม Fable" in Settings if your plan includes it.`));
    check('before a task is made or the Planner is asked', (await api('GET', '/tasks')).json.tasks.length === before && told('ไม่มีใครเป็น main').length === 0);
    await shoot(idle, '56-new-task-no-main');
    await done(idle);
    for (const name of leads) await api('PUT', `/agents/${name}`, { content: files[name] });
    check('the agents are as they were', leads.every((name) => readFileSync(path.join(AGENTS, name, 'AGENT.md'), 'utf8') === files[name]));
  },

  /** The models of a plan against the switches, and against what the user picked in the card (decisions 30 and 41 to 49). */
  async picks() {
    const [OLDER, GOING] = ['claude-opus-5-5', 'claude-haiku-4-5'];
    const NONE = { main: [], w1: [], w2: [] };
    const modelOf = (card, key) => card.getByLabel(`Model ของ ${key}`);
    /** The plan that waits: the models of its rows, and the errors that the API has for it. */
    const stored = async (id) => {
      const { plan, warnings } = (await task(id)).plans[0];
      return { models: [plan.main, ...plan.workers].map((row) => row.model), warnings };
    };
    const show = async (id) => {
      const page = await open(`/tasks/${id}`);
      await planCard(page).waitFor();
      return [page, planCard(page)];
    };
    await saveAgent('quick', 'haiku', 'low');
    await saveAgent('ghost', MISSING, 'low');
    await setting({ 'models.fable_included': true });
    await turn('haiku', false);
    for (const { status, text } of await Promise.all([addId(OLDER), addId(GOING)])) if (status !== 200) throw new Error(`add: ${text}`);
    await until('the check of the missing ID', listed, (l) => l.models.find((m) => m.id === MISSING)?.unavailable === 'not_found', 60_000);

    // The Planner picks two models whose switch is off. The third row is an agent on its own model, which is one of them.
    const OFFS = `ตามกติกา สวิตช์ปิด main=haiku w1=${OLDER} w2=haiku@quick`;
    const off = await waitingPlan(OFFS);
    let [page, card] = await show(off);
    const notes = { main: [SWITCH_OFF('Haiku 5.5')], w1: [SWITCH_OFF('Opus 5.5')], w2: [] };
    await shows('a row on a model whose switch is off says so, except an agent on its own model', () => notesOn(card), notes);
    check('that is no error: no box of the checks, no warning in the API, and nothing went back to the Planner', (await checksOn(card).count()) === 0 && (await stored(off)).warnings.length === 0 && told(OFFS).length === 1, [await stored(off), told(OFFS).length]);
    await wraps(page, 'the note about a switch', modelOf(card, 'w1'));
    await shoot(page, '52-plan-switch-off', card, modelOf(card, 'main'));
    await turn('haiku', true);
    await shows('the switch turned on, the note goes without a reload', () => notesOn(card), { ...notes, main: [] });
    await turn('haiku', false);
    await shows('and comes back with it', () => notesOn(card), notes);
    await button(card, /ยืนยันแผน/).click();
    await ranOn('ยืนยันแผน works, and main runs on the model whose switch is off', 'RULES JOB', 'claude-haiku-5-5/high');
    await done(page);
    await stopTask(off);

    /** A pick whose switch is off: it stays over two revises, an answer changes it, and it is over then. */
    const kept = async () => {
      const request = 'ตามกติกา เลือกเอง';
      const id = await waitingPlan(request);
      const [page, card] = await show(id);
      const w1 = modelOf(card, 'w1');
      const earlier = (feedback) => [REVISE(feedback, `${EARLIER}- workers.w1.model: "${OLDER}"`)];
      await pick(w1, 'Opus 5.5');
      let sent = await reviseOn(page, request, 'ขอสั้นลง');
      check('my pick: the first revise names it among the edits', same(sent, [REVISE('ขอสั้นลง', `${EDITED}- workers.w1.model from "sonnet" to "${OLDER}"`)]), sent);
      await shows('the new version has it, without a word about its switch', async () => [await shown(w1), await notesOn(card)], ['Opus 5.5 · $4 / $20', NONE]);
      sent = await reviseOn(page, request, 'ขอสั้นลงอีก');
      check('the second revise names it as an earlier pick', same(sent, earlier('ขอสั้นลงอีก')), sent);
      await shows('and the version after it has it too, without a word', async () => [await shown(w1), await notesOn(card)], ['Opus 5.5 · $4 / $20', NONE]);
      sent = await reviseOn(page, request, 'w1=haiku');
      check('so does a third one', same(sent, earlier('w1=haiku')), sent);
      const changed = { ...NONE, w1: [PICKED('Opus 5.5'), SWITCH_OFF('Haiku 5.5')] };
      await shows('an answer with another model: the row says what I had picked, and that the switch of this one is off', () => notesOn(card), changed);
      await wraps(page, 'both notes', w1);
      await shoot(page, '53-plan-pick-not-used', card, modelOf(card, 'main'));
      await page.reload();
      await card.waitFor();
      await shows('the same after a reload', () => notesOn(card), changed);
      await pick(w1, 'Opus 5.5');
      await shows('a new pick at the row ends both notes', () => notesOn(card), NONE);
      await pick(w1, 'Haiku 5.5');
      await shows('back at the model of the plan they are there again', () => notesOn(card), changed);
      sent = await reviseOn(page, request, 'ขอสั้นลงอีกนิด');
      check('a revise without a new pick does not name the old one any more', same(sent, [REVISE('ขอสั้นลงอีกนิด')]), sent);
      await shows('and the version after it says only that the switch is off', () => notesOn(card), { ...NONE, w1: [SWITCH_OFF('Haiku 5.5')] });
      await done(page);
      await api('POST', `/tasks/${id}/cancel`);
    };
    /** Picks that stop being usable: two from an earlier version, and one in the version that is revised. */
    const lost = async () => {
      const request = 'ตามกติกา ใช้ไม่ได้แล้ว';
      const id = await waitingPlan(request);
      const [page, card] = await show(id);
      await pick(modelOf(card, 'w1'), 'Fable 5.2');
      await pick(modelOf(card, 'w2'), GOING);
      let sent = await reviseOn(page, request, 'ขอสั้นลง');
      check('two picks are two edits in one message', same(sent, [REVISE('ขอสั้นลง', `${EDITED}- workers.w1.model from "sonnet" to "claude-fable-5-2"\n- workers.w2.model from "sonnet" to "${GOING}"`)]), sent);
      await pick(modelOf(card, 'main'), 'Fable 5.2');
      await page.getByText(/แก้ในการ์ด 1 จุด · บันทึกแล้ว/).waitFor();
      await setting({ 'models.fable_included': false });
      await removeId(GOING);
      await shows('they stop being usable: each picker says why', () => Promise.all(['main', 'w1', 'w2'].map((key) => reason(modelOf(card, key)))), [`ใช้ไม่ได้: ${OFF}`, `ใช้ไม่ได้: ${OFF}`, 'ใช้ไม่ได้: ไม่มีในรายการ model']);
      sent = await reviseOn(page, request, 'ขอสั้นลงอีก');
      const fableOff = '"claude-fable-5-2" is off, because it can use paid credits';
      check('the revise gives the reason for each, once, and nothing went back to the Planner', same(sent, [REVISE('ขอสั้นลงอีก', `${LOST}- main.model: ${fableOff}\n- workers.w1.model: ${fableOff}\n- workers.w2.model: "${GOING}" is not in the list of models`)]), sent);
      check('the answer with other models is taken', same(await stored(id), { models: ['opus', 'sonnet', 'sonnet'], warnings: [] }), await stored(id));
      await shows('and each row says what I had picked', () => notesOn(card), { main: [PICKED('Fable 5.2')], w1: [PICKED('Fable 5.2')], w2: [PICKED(GOING)] });
      await shoot(page, '54-plan-picks-lost', card, modelOf(card, 'main'));
      await done(page);
      await api('POST', `/tasks/${id}/cancel`);
    };
    /** Ollama away is no reason to give up a pick (decision 46). */
    const away = async () => {
      const request = 'ตามกติกา Ollama หายไป';
      const id = await waitingPlan(request);
      const [page, card] = await show(id);
      await pick(modelOf(card, 'w2'), 'qwen3:8b');
      await reviseOn(page, request, 'ขอสั้นลง');
      flag('ollama-down', true);
      const sent = await reviseOn(page, request, 'ขอสั้นลงอีก');
      flag('ollama-down', false);
      check('a pick on Ollama stays one while Ollama does not answer', same(sent, [REVISE('ขอสั้นลงอีก', `${EARLIER}- workers.w2.model: "ollama:qwen3:8b"`)]) && same(await stored(id), { models: ['opus', 'sonnet', 'ollama:qwen3:8b'], warnings: [] }), [sent, await stored(id)]);
      await done(page);
      await api('POST', `/tasks/${id}/cancel`);
    };
    await Promise.all([kept(), lost(), away()]);

    // Fable is off now.
    const [WRONG, TWICE] = [`ตามกติกา ส่งกลับ main=fable w1=${MISSING}`, 'ตามกติกา สองครั้ง main=haiku w1=fable'];
    const [once, twice] = await Promise.all([waitingPlan(WRONG), waitingPlan(TWICE)]);
    const fableOff = 'model "fable" is off, because it can use paid credits';
    const back = `The harness checked your plan and found these problems:\n- main: ${fableOff}\n- w1: model "${MISSING}" does not exist for this login\n\nAnswer again with the whole plan: fix these and keep everything else unchanged.`;
    check('the Planner picks models that cannot run: they go back once, each with the real reason', same(told(WRONG).slice(1), [back]), told(WRONG).slice(1));
    check('and the second answer is taken', same(await stored(once), { models: ['opus', 'sonnet', 'sonnet'], warnings: [] }), await stored(once));
    check('a second wrong answer is stored with the reason, and does not go back again', told(TWICE).length === 2 && same((await stored(twice)).warnings, [`w1: ${fableOff}`]), [told(TWICE).length, await stored(twice)]);
    [page, card] = await show(twice);
    await shows('its row has the reason at the picker and no word about the switch', async () => [await reason(modelOf(card, 'w1')), await notesOn(card)], [`ใช้ไม่ได้: ${OFF}`, { ...NONE, main: [SWITCH_OFF('Haiku 5.5')] }]);
    check('the box of the checks has the error and nothing else', same(await checksOn(card).getByRole('listitem').allInnerTexts(), [`w1: ${fableOff}`]), await checksOn(card).innerText());
    await shoot(page, '55-plan-not-passed', card, modelOf(card, 'main'));
    await done(page);
    for (const id of [once, twice]) await api('POST', `/tasks/${id}/cancel`);
    await turn('haiku', true);
    await removeId(OLDER);
    await dropAgent('quick', 'ghost');
  },
};
/** Sorts by the order of `all`: the place of an added ID is the page's own business. */
function byPlace(all) {
  return (a, b) => all.indexOf(a) - all.indexOf(b);
}

for (const name of wanted) if (!(name in PARTS)) throw new Error(`No part "${name}": ${Object.keys(PARTS).join(', ')}`);
for (const [name, run] of Object.entries(PARTS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue;
  console.log(`--- ${name}`);
  begun = calls().length;
  try {
    await run();
  } catch (error) {
    check(`${name} ran to its end`, false, error.stack);
    // What the last page looked like when it stopped.
    const page = browser.contexts().at(-1)?.pages()[0];
    await page?.screenshot({ path: path.join(OUT, `stopped-${name}.png`) }).catch(() => {});
  }
  for (const context of browser.contexts()) await context.close();
}
console.log('--- everywhere');
check('no page was wider than the window', problems.width.length === 0, problems.width);
check('the CSP blocked nothing', problems.csp.length === 0, problems.csp);
check('no error in the console', problems.console.length === 0 && problems.crash.length === 0, [...problems.console, ...problems.crash]);
check('nothing came from another host', problems.foreign.length === 0, problems.foreign);
await browser.close();
finish();
