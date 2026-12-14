// The UI in headless Chromium: the production build from the built image, its real CSP, the fake API.
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { BASE, PASSWORD, SHOTS, check, finish, makeProject, ready, sleep, task, until } from './lib.mjs';

rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });
const WIDE = { width: 1280, height: 860 };
const NARROW = { width: 390, height: 844 };

await ready();
makeProject('shop-api');
const browser = await chromium.launch();
const problems = { csp: [], console: [], foreign: [], crash: [], overflow: [] };
const requests = [];

async function open(colorScheme) {
  const context = await browser.newContext({ viewport: WIDE, colorScheme, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  await context.exposeBinding('reportCsp', (_source, text) => problems.csp.push(text));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => window.reportCsp(`${e.violatedDirective} ${e.blockedURI} on ${location.pathname} (${e.sourceFile}:${e.lineNumber})`));
  });
  context.on('request', (r) => {
    requests.push({ at: Date.now(), method: r.method(), url: r.url() });
    if (!r.url().startsWith(BASE) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) problems.foreign.push(r.url());
  });
  context.on('weberror', (e) => problems.crash.push(String(e.error())));
  context.on('console', (m) => {
    // A refused login is a 401 that Chromium writes to the console by itself.
    if (['error', 'warning'].includes(m.type()) && !/status of 40[0-9]/.test(m.text())) problems.console.push(`${m.type()}: ${m.text()}`);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

/** A full shot is a window as tall as the page: in Chromium's own the composer floats in the middle. */
async function capture(page, file, full) {
  const size = page.viewportSize();
  if (full) {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width: size.width, height: Math.max(height, size.height) });
    await sleep(120);
  }
  await page.screenshot({ path: path.join(SHOTS, `${file}.png`), animations: 'disabled' });
  if (full) await page.setViewportSize(size);
}

let n = 0;
/** The state as it is, in both themes and, when asked, in a narrow window. */
async function shoot(page, name, { narrow = false, full = true, themes = ['dark', 'light'] } = {}) {
  const at = String(++n).padStart(2, '0');
  const was = await page.evaluate(() => document.documentElement.dataset.theme);
  const take = async (suffix) => {
    const wide = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
    if (wide[0] > wide[1] + 1) problems.overflow.push(`${name} ${suffix}: ${wide.join(' > ')}`);
    await capture(page, `${at}-${name}-${suffix}`, full);
  };
  const setTheme = (theme) => page.evaluate((t) => void (document.documentElement.dataset.theme = t), theme);
  for (const theme of themes) {
    await setTheme(theme);
    await sleep(180);
    await take(theme);
  }
  if (narrow) {
    await page.setViewportSize(NARROW);
    await sleep(350);
    await take('narrow');
    await page.setViewportSize(WIDE);
    await sleep(250);
  }
  await setTheme(was);
}
/** A mouse that counts one click as two: the same spot again after `gap` ms. */
async function doubleClick(page, locator, gap) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await sleep(gap);
  const under = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y)?.closest('button, a, [role=switch]');
    return el ? el.getAttribute('aria-label') || el.innerText.replace(/\s+/g, ' ').trim() || el.getAttribute('role') : '';
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  console.log(`      second click lands on: ${under || 'nothing'}`);
  await page.mouse.down();
  await page.mouse.up();
  return under;
}
const since = (from, method, part) => requests.filter((r) => r.at >= from && r.method === method && r.url.includes(part));
const button = (scope, name) => scope.getByRole('button', { name, exact: typeof name === 'string' });
const idOf = (page) => page.url().split('/tasks/')[1].split(/[?#]/)[0];
const say = async (page, text) => {
  await page.getByRole('textbox', { name: /ส่งถึง main/ }).fill(text);
  await page.keyboard.press('Enter');
};
const closePopover = async (page) => {
  await page.keyboard.press('Escape');
  await page.locator('[data-slot=popover]').waitFor({ state: 'detached' });
};

// --- login and the first run -------------------------------------------------------
console.log('--- login and first run');
const page = await open('dark');
const csp = (await page.goto(`${BASE}/`)).headers()['content-security-policy'];
check("the CSP is the production one: script-src 'self'", csp.includes("script-src 'self';") && !csp.includes('unsafe-eval'), csp);
await page.waitForURL('**/login');
await shoot(page, 'login', { narrow: true });
await page.getByLabel('รหัสผ่าน').fill('wrong');
await page.locator('button[type=submit]').click();
await page.getByRole('alert').waitFor();
await shoot(page, 'login-wrong-password');
await page.getByLabel('รหัสผ่าน').fill(PASSWORD);
await page.locator('button[type=submit]').click();
await page.waitForURL('**/setup');
check('the first login leads to the first-run wizard', true);
await page.getByText('ตั้งค่าครั้งแรก').waitFor();
await sleep(600);
await shoot(page, 'setup-1-claude', { narrow: true });
await button(page, 'ถัดไป').click();
await page.getByRole('heading', { name: /2\. Ollama/ }).waitFor();
await sleep(500);
await shoot(page, 'setup-2-ollama');
await page.locator('form button[type=submit], button[type=submit]').first().click();
await page.getByRole('heading', { name: /3\. Workspace/ }).waitFor();
await page.getByLabel('ชื่อ workspace').fill('shop-api');
await button(page, 'สร้าง').click();
await sleep(1200);
await shoot(page, 'setup-3-workspace');
if (await page.getByRole('heading', { name: /3\. Workspace/ }).isVisible()) await button(page, 'ถัดไป').click();
await page.getByRole('heading', { name: /4\. / }).waitFor();
await shoot(page, 'setup-4-ready');
await page.locator('main button').filter({ hasNotText: 'ย้อนกลับ' }).last().click();
await page.waitForURL((url) => !url.pathname.startsWith('/setup'));
await sleep(500);
await shoot(page, 'home-empty', { narrow: true });
// The rail's list of agents, meters and health have loaded by now.

// --- New task to a plan --------------------------------------------------------------
console.log('--- New task and the Plan card');
await page.getByRole('link', { name: 'งานใหม่' }).first().click();
await page.getByLabel('อยากให้ทำอะไร').fill('เพิ่ม endpoint /healthz ให้ API server ใช้กับ monitoring แล้วเขียน test ด้วย');
await shoot(page, 'new-task', { narrow: true });
await page.getByLabel('ข้าม Planner').click();
await page.getByText('เฉพาะ agent ที่เป็น main ได้').waitFor();
await shoot(page, 'new-task-skip-planner');
await page.getByLabel('ข้าม Planner').click();
await page.getByLabel('อยากให้ทำอะไร').press('Control+Enter');
await page.waitForURL('**/tasks/*');
const id = idOf(page);
await page.getByText('กำลังร่างแผน…').waitFor();
await sleep(1100);
await shoot(page, 'planner-drafting');
const card = page.getByRole('article', { name: 'แผนรอยืนยัน' });
await card.waitFor();
check('every new task gets a Plan card', await button(card, /ยืนยันแผน/).isEnabled());
await shoot(page, 'plan-card-v1', { narrow: true });
const cutSelects = () =>
  card.locator('table select').evaluateAll((all) =>
    all.flatMap((select) => {
      const style = getComputedStyle(select);
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = style.font;
      const needed = ctx.measureText(select.selectedOptions[0].text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      return select.getBoundingClientRect().width < needed ? [`${select.getAttribute('aria-label')}: ${Math.round(select.getBoundingClientRect().width)} < ${Math.round(needed)}`] : [];
    }),
  );
await page.setViewportSize(NARROW);
await sleep(300);
check('in a narrow window the selects of the Plan card show their text', (await cutSelects()).length === 0, await cutSelects());
await page.setViewportSize(WIDE);
await sleep(200);
await button(card, /ดู prompt ของ main/).click();
await shoot(page, 'plan-card-v1-prompt-open');
await button(card, /ซ่อน prompt ของ main/).click();

console.log('--- auto-accept in the Plan card, with a double click');
let from = Date.now();
const planSwitch = card.getByRole('switch', { name: 'อนุมัติอัตโนมัติของ main' });
await doubleClick(page, planSwitch, 90);
await sleep(1300);
check('a double click turns the switch on once, with one save', (await planSwitch.getAttribute('aria-checked')) === 'true' && since(from, 'PUT', '/edits').length === 1, [await planSwitch.getAttribute('aria-checked'), since(from, 'PUT', '/edits').length]);
await planSwitch.click();
await sleep(900);
check('a click later turns it off', (await planSwitch.getAttribute('aria-checked')) === 'false');

console.log('--- edit, revise by chatting, revise by answering');
await card.getByLabel('Effort ของ main').selectOption('medium');
await page.getByText(/แก้ในการ์ด 1 จุด · บันทึกแล้ว/).waitFor();
await shoot(page, 'plan-card-edited');
await page.reload();
await card.waitFor();
check('the edit survives a reload', (await card.getByLabel('Effort ของ main').inputValue()) === 'medium');
await button(card, 'แก้แผน').click();
await page.keyboard.type('เพิ่มเลข version ในคำตอบ และใช้ Vitest');
await page.keyboard.press('Enter');
await page.getByText('กำลังร่างแผน…').waitFor();
await sleep(500);
check('during a draft Confirm is off', await button(card, /ยืนยันแผน/).isDisabled());
await shoot(page, 'plan-card-while-drafting-v2');
await card.getByText('v2 ·').waitFor();
check('a message gives v2', true);
await card.getByRole('button', { name: /^เก็บ/ }).or(card.getByRole('radio', { name: /^เก็บ/ })).first().click();
await shoot(page, 'plan-card-v2-answered');
await button(card, 'ส่งคำตอบให้ Planner').click();
await card.getByText('v3 ·').waitFor();
check('an answer gives v3', true);
await shoot(page, 'plan-card-v3');

// --- plan history ----------------------------------------------------------------------------
console.log('--- the plan history');
const openHistory = async () => {
  await button(page, 'รายละเอียดของ Planner').click();
  await page.getByRole('list', { name: 'ประวัติแผน' }).waitFor();
};
await openHistory();
const list = page.getByRole('list', { name: 'ประวัติแผน' });
const rows = await list.getByRole('listitem').allInnerTexts();
check('three versions, newest first, each with time and cost', rows.length === 3 && rows.every((r, i) => r.startsWith(`v${3 - i}`) && /\$\d/.test(r)), rows);
check('v3 and v2 were mostly read from the cache, v1 not', [0, 1].every((i) => rows[i].includes('ส่วนใหญ่อ่านจาก cache')) && !rows[2].includes('cache'), rows);
check('a row says the summary, never the message sent', rows[0].includes('เก็บ /healthz ไว้ใน request log') && rows.every((r) => !/Revise the plan|question → answer/.test(r)), rows);
await shoot(page, 'history-list', { full: false });
await closePopover(page);
await page.setViewportSize(NARROW);
await sleep(300);
await openHistory();
await sleep(400);
const inside = await page.locator('[data-slot=popover]').evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), window: [innerWidth, innerHeight] };
});
check('in a narrow window the whole popover is in view', inside.top >= 0 && inside.left >= 0 && inside.right <= inside.window[0] && inside.bottom <= inside.window[1], inside);
await page.screenshot({ path: path.join(SHOTS, `${String(n).padStart(2, '0')}-history-list-narrow.png`) });
await closePopover(page);
await page.setViewportSize(WIDE);
await sleep(300);
await openHistory();

from = Date.now();
await doubleClick(page, list.getByRole('button', { name: /^v1 / }), 120);
const old = page.getByRole('article', { name: 'แผน v1 อ่านอย่างเดียว' });
await old.waitFor();
await sleep(700);
check('a double click on v1 opens it and does nothing else', (await old.isVisible()) && since(from, 'POST', '/api/').length === 0 && (await task(id)).task.status === 'planning', since(from, 'POST', '/api/'));
check('it is read-only: no Confirm, no field to edit', (await old.getByRole('button', { name: /ยืนยันแผน|ยกเลิก/ }).count()) === 0 && (await old.locator('input, select, textarea:not([readonly])').count()) === 0);
const changed = old.getByRole('region', { name: 'เปลี่ยนจาก v1 เป็น v3' });
const diff = await changed.evaluate((el) => {
  const texts = [...el.querySelectorAll('*')].filter((x) => x.children.length === 0 && (x.textContent ?? '').length > 120);
  return { text: el.innerText, lines: texts.map((x) => ({ height: x.getBoundingClientRect().height, line: parseFloat(getComputedStyle(x).lineHeight), wide: x.scrollWidth > x.clientWidth + 1 })) };
});
check('it lists what changed, with the diff of the prompt', /prompt ของ main/.test(diff.text) && /Budget ของ main/.test(diff.text) && diff.text.includes('@@'), diff.text.slice(0, 600));
check('long lines of the prompt wrap', diff.lines.length > 0 && diff.lines.some((l) => l.height > l.line * 1.5) && diff.lines.every((l) => !l.wide), diff.lines);
await shoot(page, 'old-version-v1', { narrow: true });
// The second half of a double click, when ยืนยันแผน or ยกเลิก is what lies under the pointer by then.
const clickNow = async (locator) => {
  const box = await locator.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
};
for (const [how, back] of [
  ['กลับไปที่ v3', () => button(old, 'กลับไปที่ v3').click()],
  ['the list', async () => (await openHistory(), list.getByRole('button', { name: /^v3 / }).click())],
]) {
  if (!(await old.isVisible())) {
    await openHistory();
    await list.getByRole('button', { name: /^v1 / }).click();
    await old.waitFor();
    await sleep(700);
  }
  await back();
  from = Date.now();
  await card.waitFor();
  await clickNow(button(card, /ยืนยันแผน/));
  await clickNow(button(card, 'ยกเลิก'));
  await page.keyboard.press('Control+Enter');
  const took = Date.now() - from;
  await sleep(800);
  check(`back by ${how}: ยืนยันแผน, ยกเลิก and Ctrl+Enter within ${took} ms do nothing`, took < 500 && since(from, 'POST', '/api/').length === 0 && (await task(id)).task.status === 'planning', [took, since(from, 'POST', '/api/')]);
}
await clickNow(button(card, /ดู prompt ของ main/));
check('after the pause the same kind of click works', await card.getByRole('textbox', { name: 'prompt ของ main' }).isVisible());
await clickNow(button(card, /ซ่อน prompt ของ main/));

// --- Confirm, and main at work ----------------------------------------------------------
console.log('--- Confirm and the transcript');
await card.getByLabel('ชื่องาน').fill('เพิ่ม /healthz พร้อม test');
await card.getByLabel('ชื่องาน').press('Control+Enter');
const approval = page.getByRole('article', { name: /main .*Bash|main .*คำสั่ง/ });
await approval.first().waitFor();
check('Confirm (Ctrl+Enter) runs main, under the title from the card', (await page.getByRole('heading', { level: 1 }).innerText()) === 'เพิ่ม /healthz พร้อม test');
await sleep(600);
await shoot(page, 'main-approval-card', { narrow: true });
await button(page, 'รายละเอียดของ main').click();
await page.getByRole('list', { name: 'รายการที่ต้องทำ' }).waitFor();
await shoot(page, 'main-details-todo', { full: false });
await closePopover(page);
await button(approval.first(), 'อนุญาตครั้งนี้').click();
await page.getByText('เพิ่ม GET /healthz แล้ว และ test ผ่าน').waitFor();
await until('idle', () => task(id), (t) => t.sessions[0].status === 'idle');
await sleep(900);
await button(page, /คิด/).first().click();
await page.getByRole('button', { name: /Write src\/server\.ts|Write/ }).first().click();
await shoot(page, 'main-transcript', { narrow: true });
check('code in the answer has colours (Shiki without WebAssembly)', await page.evaluate(() => new Set([...document.querySelectorAll('pre span')].map((s) => getComputedStyle(s).color)).size > 2));

// --- double clicks -----------------------------------------------------------------
console.log('--- double clicks');
await say(page, 'ลองสองคำสั่ง');
// Claude Code runs them one by one, so the second card comes when the first is answered.
await page.getByText('card-one').first().waitFor();
await until('a card', () => task(id), (t) => t.pendingApprovals.length === 1);
await sleep(700);
from = Date.now();
await doubleClick(page, button(approval.first(), 'อนุญาตครั้งนี้'), 420);
const [clicked, arrived] = [Date.now(), (await task(id)).pendingApprovals[0]];
check('the second card had come before the second click', arrived?.request.input.command.includes('card-two') && arrived.createdAt < clicked, [clicked, arrived]);
await sleep(900);
await shoot(page, 'second-approval-card');
check('a double click on อนุญาต answers one card, the next one still waits', since(from, 'POST', '/api/approvals/').length === 1 && (await task(id)).pendingApprovals.length === 1, since(from, 'POST', '/api/approvals/').length);
await button(approval.first(), 'อนุญาตครั้งนี้').click();
await until('idle', () => task(id), (t) => t.sessions[0].status === 'idle' && t.pendingApprovals.length === 0);
check('after the pause a click answers it', since(from, 'POST', '/api/approvals/').length === 2);

await say(page, 'ทำงานนาน');
await page.getByText('เริ่มทำ', { exact: true }).waitFor();
await shoot(page, 'main-running');
from = Date.now();
await doubleClick(page, button(page, 'หยุดงาน'), 200);
await button(page, 'ปิดงาน').waitFor();
await sleep(800);
check('a double click on หยุดงาน does not close the task', since(from, 'POST', '/done').length === 0 && since(from, 'POST', '/stop').length === 1 && (await task(id)).task.status !== 'done', [since(from, 'POST', '/done').length, since(from, 'POST', '/stop').length]);
await shoot(page, 'main-stopped');
await say(page, 'ทำงานนาน');
await until('running', () => task(id), (t) => t.sessions[0].status === 'running');
await button(page, 'รายละเอียดของ main').click();
const details = page.locator('[data-slot=popover]');
const stopSession = button(details, 'หยุด session นี้');
await stopSession.waitFor();
await sleep(1500);
from = Date.now();
await doubleClick(page, stopSession, 200);
await button(details, 'ทำต่อ').waitFor();
await sleep(800);
check('a double click on หยุด session นี้ does not start it again', since(from, 'POST', '/resume').length === 0 && (await task(id)).sessions[0].status === 'interrupted', since(from, 'POST', '/resume').length);

console.log('--- auto-accept in the details');
from = Date.now();
const detailSwitch = details.getByRole('switch', { name: 'อนุมัติอัตโนมัติ' });
await doubleClick(page, detailSwitch, 90);
await until('on', () => task(id), (t) => t.sessions[0].autoAccept === true);
await sleep(900);
check('a double click turns it on once', since(from, 'PUT', '/auto-accept').length === 1 && (await task(id)).sessions[0].autoAccept === true);
await shoot(page, 'main-details-auto-accept', { full: false });
await detailSwitch.click();
await until('off', () => task(id), (t) => t.sessions[0].autoAccept === false);
await closePopover(page);

// --- refused calls --------------------------------------------------------------------
console.log('--- refused calls');
await say(page, 'ลองอ่านไฟล์นอก workspace');
await page.getByText('harness ไม่ให้อ่านทั้งสามไฟล์').waitFor();
await sleep(500);
const refused = page.getByRole('button', { name: /ถูกปฏิเสธ/ });
const refusedTexts = await refused.allInnerTexts();
check('three rows say ถูกปฏิเสธ and why', refusedTexts.length === 3 && refusedTexts.filter((t) => t.includes('ไฟล์ของ session อื่น')).length === 2 && refusedTexts.filter((t) => t.includes('อยู่นอก workspace')).length === 1, refusedTexts);
check('none of them counts as an error', refusedTexts.every((t) => !t.includes('ผิดพลาด')) && !(await page.locator('body').innerText()).includes('hook error'));
// Every row of the transcript, at each width: nothing of it may stand outside its border, and the columns line up.
const rowsAt = async (width) => {
  await page.setViewportSize({ width, height: 844 });
  await sleep(300);
  const found = await page.locator('li > div > button[aria-expanded], li > button[aria-expanded]').evaluateAll((all) =>
    all.map((row) => {
      const right = row.getBoundingClientRect().right;
      const kids = [...row.children].filter((el) => !el.matches('.sr-only'));
      return { text: row.innerText.replace(/\s+/g, ' ').slice(0, 40), out: Math.max(...kids.map((el) => Math.round(el.getBoundingClientRect().right - right))), arg: Math.round(kids[2].getBoundingClientRect().left) };
    }),
  );
  await page.setViewportSize(WIDE);
  return found;
};
const WIDTHS = [320, 390, 639, 640, 900, 1280];
const checkRows = async (what) => {
  for (const width of WIDTHS) {
    const found = await rowsAt(width);
    check(`${what} at ${width} px: ${found.length} rows, nothing outside a row, the columns line up`, found.length > 0 && found.every((r) => r.out <= 0) && new Set(found.filter((r) => !r.text.startsWith('คิด')).map((r) => r.arg)).size === 1, found.filter((r) => r.out > 0).concat(found.map((r) => r.arg)));
  }
};
await checkRows('refused calls');
await refused.nth(1).click();
await shoot(page, 'refused-calls', { narrow: true });

// --- long output: the chip -----------------------------------------------------------------------------
console.log('--- long output');
await say(page, 'ขอผลลัพธ์ยาว');
await page.getByText('ได้ตัวเลข 60,000 บรรทัด').waitFor();
await until('idle', () => task(id), (t) => t.sessions[0].status === 'idle');
await sleep(700);
const chips = page.getByRole('link', { name: /ผลลัพธ์เต็ม/ });
check('a chip on the row, in the text and in the code block, with the size', (await chips.count()) === 3 && (await chips.allInnerTexts()).every((t) => t.trim() === 'ผลลัพธ์เต็ม · 341 KB'), await chips.allInnerTexts());
check('no path of the sessions folder is on the page', !(await page.locator('main').innerText()).includes('tool-results'));
await checkRows('with a chip');
await shoot(page, 'long-output-chip', { narrow: true });
const [tab] = await Promise.all([page.context().waitForEvent('page'), chips.first().click()]);
await tab.waitForLoadState();
const opened = await tab.evaluate(() => ({ type: document.contentType, text: document.body.innerText }));
check('it opens the whole output as plain text in a new tab', opened.type === 'text/plain' && opened.text.startsWith('1\n2\n3') && opened.text.trimEnd().endsWith('60000'), opened.type);
await tab.screenshot({ path: path.join(SHOTS, `${String(++n).padStart(2, '0')}-long-output-tab.png`) });
await tab.close();

// The history still works after planning is over.
await button(page.getByRole('region', { name: 'Session ของงานนี้' }), /Planner/).click();
await page.getByText('ยืนยันแผน v3 แล้ว').waitFor();
await openHistory();
await list.getByRole('button', { name: /^v2 / }).click();
await page.getByRole('article', { name: 'แผน v2 อ่านอย่างเดียว' }).waitFor();
await shoot(page, 'old-version-after-confirm');

// --- drafts that do not go well -------------------------------------------------------------------------
console.log('--- other states of the Planner');
const newTask = async (request) => {
  await page.goto(`${BASE}/new`);
  await page.getByLabel('อยากให้ทำอะไร').fill(request);
  await button(page, /^ร่างแผน/).click();
  await page.waitForURL('**/tasks/*');
  return idOf(page);
};
await newTask('ร่างช้า แล้วหยุด');
await button(page.getByRole('region', { name: 'Planner' }), /หยุดร่าง/).click();
await page.getByRole('article', { name: 'หยุดร่างแล้ว' }).waitFor();
await shoot(page, 'planner-stopped');
await button(page, 'ยกเลิก').click();
await page.getByText('ยกเลิกงานแล้ว').waitFor();
await shoot(page, 'planner-cancelled');
await newTask('ตอบเป็นข้อความ ไม่ใช่แผน');
await page.getByRole('article', { name: /Planner ใช้ turn หมด/ }).waitFor();
await shoot(page, 'planner-failed', { narrow: true });
const wrong = await newTask('แผนผิด ทั้งสองครั้ง สองครั้ง');
await card.waitFor();
await page.getByRole('region', { name: 'คำเตือนจากการตรวจ' }).waitFor();
await button(card, /ยืนยันแผน/).click();
await card.getByRole('alert').waitFor();
check('a plan with problems is not confirmed', (await task(wrong)).task.status === 'planning');
await shoot(page, 'plan-card-warnings');

// --- every page, loaded fresh in both themes ---------------------------------------------------------------
console.log('--- every page, both themes');
const light = await open('light');
await light.goto(`${BASE}/login`);
await light.getByLabel('รหัสผ่าน').fill(PASSWORD);
await light.locator('button[type=submit]').click();
await light.waitForURL(`${BASE}/`);
const PAGES = [
  ['home', '/', /เลือกงาน/],
  ['agents', '/agents', 'เลือก agent'],
  ['agent-coder', '/agents/coder', null],
  ['workspaces', '/workspaces', 'เลือก workspace'],
  ['workspace-shop-api', '/workspaces/shop-api', 'package.json'],
  ['usage', '/usage', 'Usage'],
  ['settings', '/settings', 'วิธี auth'],
  ['setup', '/setup', 'ตั้งค่าครั้งแรก'],
  ['new', '/new', 'อยากให้ทำอะไร'],
  ['task', `/tasks/${id}`, 'เพิ่ม /healthz พร้อม test'],
  ['task-missing', '/tasks/nope', 'ไม่พบงานนี้'],
  ['not-found', '/nope', 'ไม่พบหน้านี้'],
];
for (const [name, url, text] of PAGES) {
  const at = String(++n).padStart(2, '0');
  for (const [p, theme] of [[page, 'dark'], [light, 'light']]) {
    await p.goto(`${BASE}${url}`);
    if (text) await p.getByText(text).first().waitFor();
    else await p.locator('.monaco-editor .view-line').first().waitFor();
    await sleep(900);
    const is = await p.evaluate(() => document.documentElement.dataset.theme);
    if (is !== theme) check(`${url} is ${theme}`, false, is);
    for (const [suffix, size] of [[theme, WIDE], ...(theme === 'dark' ? [['narrow', NARROW]] : [])]) {
      await p.setViewportSize(size);
      await sleep(250);
      const wide = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
      if (wide[0] > wide[1] + 1) problems.overflow.push(`${name} ${suffix}: ${wide.join(' > ')}`);
      await capture(p, `${at}-page-${name}-${suffix}`, true);
    }
    await p.setViewportSize(WIDE);
  }
}
check('every page opens, dark and light by the system', true);

// --- what must not happen --------------------------------------------------------------------------------------
console.log('--- the CSP');
check('no CSP violation on any page', problems.csp.length === 0, problems.csp);
check('no uncaught error', problems.crash.length === 0, problems.crash);
check('nothing in the console', problems.console.length === 0, problems.console);
check('no request to another host', problems.foreign.length === 0, problems.foreign);
check('no page is wider than its window', problems.overflow.length === 0, problems.overflow);
await page.evaluate(() => {
  const s = document.createElement('script');
  s.textContent = 'window.injected = true';
  document.body.append(s);
});
await sleep(300);
check('the CSP works: an inline script is blocked and reported', (await page.evaluate(() => window.injected)) === undefined && problems.csp.some((v) => v.startsWith('script-src')), problems.csp);
await browser.close();
finish();
