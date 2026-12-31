// Shared by the checks: the API of the throwaway stack, what the fake API saw, and the results.
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CHECK_DIR = import.meta.dirname;
/** Everything the checks write; git ignores it. */
export const OUT = path.join(CHECK_DIR, 'out');
export const SHOTS = path.join(OUT, 'screenshots');
const STACK = path.join(OUT, 'stack');
export const BASE = 'http://127.0.0.1:3900';
export const PASSWORD = process.env.HARNESS_PASSWORD;
if (!PASSWORD) throw new Error('HARNESS_PASSWORD is not set. Run the check with node --env-file=checks/out/stack/env');
export const stack = (...args) => execFileSync(path.join(CHECK_DIR, 'stack.sh'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
export function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 1500) : ''}`);
  return Boolean(ok);
}
export function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} passed`);
  for (const f of failed) console.log(`  failed: ${f.name}`);
  process.exitCode = failed.length ? 1 : 0;
}

let cookie = '';
export const cookieValue = () => cookie;
export async function api(method, url, body) {
  const res = await fetch(`${BASE}/api${url}`, {
    method,
    headers: { origin: BASE, cookie, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const set = res.headers.getSetCookie()[0];
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Plain text.
  }
  return { status: res.status, json, text };
}
export const login = () => api('POST', '/auth/login', { password: PASSWORD });

export async function until(what, read, done, timeout = 60_000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) {
    try {
      value = await read();
      if (done(value)) return value;
    } catch (error) {
      value = String(error);
    }
    await sleep(150);
  }
  throw new Error(`Timed out: ${what}. Last: ${JSON.stringify(value)?.slice(0, 1200)}`);
}
export const task = async (id) => (await api('GET', `/tasks/${id}`)).json;
export const planned = (id, version, timeout) => until(`plan v${version}`, () => task(id), (t) => t.plans[0]?.version === version && t.planner.state === 'waiting', timeout);
export const ready = () => until('the runner', async () => (await login(), (await api('GET', '/health?refresh=1')).json), (h) => h?.runner?.connected);

/** Requests at the fake API, oldest first. The file only grows, and it is large, so only its new lines are read. */
const seen = { bytes: 0, all: [] };
export const calls = () => {
  const file = path.join(STACK, 'fake/calls.jsonl');
  const size = existsSync(file) ? statSync(file).size : 0;
  if (size > seen.bytes) {
    const fresh = Buffer.alloc(size - seen.bytes);
    const fd = openSync(file, 'r');
    readSync(fd, fresh, 0, fresh.length, seen.bytes);
    closeSync(fd);
    // The last line may be half written.
    const whole = fresh.subarray(0, fresh.lastIndexOf('\n') + 1);
    seen.bytes += whole.length;
    seen.all.push(...whole.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  }
  return seen.all;
};
export const textsOf = (m) => (typeof m?.content === 'string' ? [m.content] : (m?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text));
export const plannerCalls = (request) =>
  calls().filter((c) => c.path === '/v1/messages' && c.body?.tools?.some((t) => t.name === 'StructuredOutput') && textsOf(c.body.messages[0]).join('\n').includes(request));
export const lastUser = (call) => textsOf(call.body.messages.findLast((m) => m.role === 'user')).join('\n');

/** A query on the stack's database, inside app's container. */
export const sql = (query) =>
  JSON.parse(
    stack('exec', '-T', 'app', 'node', '--no-warnings', '-e', `const {DatabaseSync}=require('node:sqlite');const f=require('fs').readdirSync('/data').find(n=>/\\.(db|sqlite3?)$/.test(n));console.log(JSON.stringify(new DatabaseSync('/data/'+f,{readOnly:true}).prepare(${JSON.stringify(query)}).all()))`),
  );

/** A small project for the agent to work in. */
export function makeProject(name) {
  const dir = path.join(STACK, 'workspaces', name);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'test'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{ "name": "shop-api", "version": "1.4.0", "type": "module" }\n');
  writeFileSync(path.join(dir, 'CLAUDE.md'), '# shop-api\n\nA small Fastify API. Tests run with `npm test`.\n');
  writeFileSync(path.join(dir, 'src/server.ts'), "import Fastify from 'fastify';\n\nconst app = Fastify({ logger: true });\n\napp.get('/users', async () => [{ id: 1, name: 'A' }]);\n\nexport default app;\n");
  writeFileSync(path.join(dir, 'test/users.test.ts'), "import { expect, it } from 'vitest';\n\nit('lists users', () => expect(1).toBe(1));\n");
  return dir;
}
/** A file that the fake API looks for: `fast`, `hold` and `ollama-down` in fake-api.mjs say what each does. */
export const flag = (name, on) => (on ? writeFileSync(path.join(STACK, 'fake', name), '') : rmSync(path.join(STACK, 'fake', name), { force: true }));
export const fast = (on) => flag('fast', on);
