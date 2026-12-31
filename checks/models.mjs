// Every picker for a model and its effort, and the list of models in Settings (DESIGN.md "เลือก model ได้อิสระ"), in
// headless Chromium: both themes, 1440 and 400 px. What ran is read from the requests that the fake API got, never
// from the page. Without a part it runs all of them, on a fresh stack:
//   node --env-file=checks/out/stack/env checks/models.mjs [settings|pickers|runs|showing|editor|fable|gone ...]
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { BASE, OUT, SHOTS, api, calls, check, cookieValue, finish, flag, login, makeProject, planned, sleep, sql, stack, task, textsOf, until } from './lib.mjs';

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
for (const name of ['hold', 'ollama-down']) flag(name, false);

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
/** Both themes and both widths, of the page or of one part of it. On a phone the menu stands above the page, so there it is left out. */
async function shoot(page, name, of = page) {
  for (const [size, where] of [[NARROW, '-narrow'], [WIDE, '']]) {
    await page.setViewportSize(size);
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
    await shows('Confirm is refused, with the row that is wrong', () => card.getByRole('alert').innerText().catch(() => null), (t) => t?.includes('แผนนี้ยังไม่ผ่านการตรวจ') && t.includes(`main: model "${FABLE}"`));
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
