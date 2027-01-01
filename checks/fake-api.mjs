// Plays api.anthropic.com (HTTPS on 443) and Ollama (HTTP on 11434) for the throwaway stack.
// The wire format is the one of apps/runner/test/fake-anthropic.ts; the "model" here follows a
// script of plans and turns, so that the pages show something real to look at.
// Every request is appended to /fake/calls.jsonl, which the checks on the host read. Of a token it
// keeps the first 8 characters: enough to tell an API key (sk-ant-a) from the plan token (sk-ant-o).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

const DIR = '/fake';
const CALLS = `${DIR}/calls.jsonl`;
/** The one ID that this login does not have. Every other ID gets an answer. */
const MISSING_MODEL = 'claude-opus-9-9';
/** A file that a check on the host makes (`flag()` in lib.mjs). */
const flag = (name) => existsSync(`${DIR}/${name}`);
let nextId = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const blocksOf = (message) => (typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : (message?.content ?? []));
const textOf = (message) =>
  blocksOf(message)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

// --- plans ------------------------------------------------------------------

const PROMPT_V1 = `Add a GET /healthz endpoint to the API server in this workspace.

Context:
- The server is in src/server.ts. Routes are registered at the bottom of that file, one per line, and each handler lives next to its registration.
- There is no database yet, so the endpoint only reports that the process answers requests.

Do this:
1. Add the route GET /healthz that answers 200 with the JSON body { "ok": true }.
2. Do not require a login for it, and keep it out of the request log, because monitoring calls it every few seconds.
3. Add a test next to the existing ones.

Rules:
- Do not change any other route.
- Do not add a dependency.

Style:
- Follow the code around your change: two spaces, single quotes, semicolons.
- Keep the handler on one line when it fits in 100 characters.
- Name the test file after the route.
- Do not write comments that repeat the code.
- Leave the formatting of other lines alone.
- Use the logger of the server, not console.log.

When you are done, give your final answer to the user in Thai: what you changed, which files, and the result of the tests.`;
const PROMPT_V2 = PROMPT_V1.replace('{ "ok": true }', '{ "ok": true, "version": "<version from package.json>" }')
  .replace('3. Add a test next to the existing ones.', '3. Add a test next to the existing ones with Vitest, and check both the status and the body, including that the version equals the one in package.json so that a release which forgets to bump it is noticed at once.')
  .replace('- Do not add a dependency.', '- Do not add a dependency: Vitest is already there.')
  .replace('and the result of the tests.', 'the result of the tests, and an example of the answer of the endpoint with the version in it.');
const PROMPT_V3 = PROMPT_V2.replace('2. Do not require a login for it, and keep it out of the request log, because monitoring calls it every few seconds.', '2. Do not require a login for it. Keep it in the request log.');

const main = (over = {}) => ({ agent: 'coder', model: 'sonnet', effort: 'high', budget_usd: 1.5, prompt: PROMPT_V1, ...over });
const QUESTION = {
  header: 'Log',
  question: 'อยากให้ /healthz อยู่ใน request log ไหม',
  multi_select: false,
  options: [
    { label: 'ไม่ต้องเก็บ', description: 'log ไม่รก เพราะ monitoring เรียกทุกไม่กี่วินาที' },
    { label: 'เก็บ', description: 'เห็นทุกครั้งที่ monitoring เรียก' },
  ],
  assumed: 'ไม่ต้องเก็บ',
};
const plan = (over = {}) => ({
  title: 'เพิ่ม endpoint /healthz พร้อม test',
  summary_th: 'ให้ coder เพิ่ม GET /healthz ที่ตอบ 200 พร้อม { "ok": true } โดยไม่ต้อง login แล้วเขียน test หนึ่งตัว งานเล็กและอยู่ในไฟล์เดียว จึงใช้ session เดียว',
  mode: 'single',
  main: main(),
  workers: [],
  questions: [QUESTION],
  assumptions: ['server ใช้ Fastify ตามที่เห็นใน src/server.ts', 'ไม่ต้องตรวจฐานข้อมูลเพราะยังไม่มี'],
  ...over,
});
const V1 = plan();
const V2 = plan({
  summary_th: 'เพิ่มเลข version ในคำตอบและระบุให้ใช้ Vitest ตามที่ขอ! ที่เหลือเหมือนเดิม: coder เพิ่ม GET /healthz ที่ไม่ต้อง login และเขียน test หนึ่งตัว',
  main: main({ prompt: PROMPT_V2, budget_usd: 2 }),
});
const V3 = plan({
  summary_th: 'เก็บ /healthz ไว้ใน request log ตามคำตอบของคุณ! ที่เหลือเหมือน version ก่อน',
  main: main({ prompt: PROMPT_V3, budget_usd: 2 }),
  questions: [],
  assumptions: ['server ใช้ Fastify ตามที่เห็นใน src/server.ts'],
});
const SMALL = (n) =>
  plan({
    title: `งานเล็กหมายเลข ${n}`,
    summary_th: 'ให้ coder เขียนไฟล์ note.txt หนึ่งไฟล์ แล้วจบงาน',
    main: main({ prompt: `SMALL JOB ${n}: write note.txt with the single word "done", then answer in Thai.`, budget_usd: 1 }),
    questions: [],
    assumptions: [],
  });

/** Both workers of its main wait for the user: w1 is "รอฉันกด", and w2 is not in the plan (`LEAD JOB` in TURNS). */
const TEAM = plan({
  title: 'งานที่มี worker รอคุณกด',
  summary_th: 'ให้ orchestrator นำงาน และให้ writer เขียน guide.md เป็น worker w1 ที่รอคุณกดเริ่ม',
  mode: 'orchestrated',
  main: main({ agent: 'orchestrator', model: 'opus', prompt: 'LEAD JOB: get guide.md written by w1 and checked by w2, then answer in Thai.', budget_usd: 1 }),
  workers: [{ key: 'w1', agent: 'writer', model: 'sonnet', effort: 'medium', budget_usd: 1, brief: 'WORKER JOB w1: write guide.md with one line, then report.', depends_on: [], run: 'manual' }],
  questions: [],
  assumptions: [],
});

/** The first plan of a Planner that keeps to planner.md (`keepsTheRules`). Nothing starts its workers. */
const RULES = plan({
  title: 'เขียนคู่มือแล้วให้อ่านทวน',
  summary_th: 'ให้ writer เขียน guide.md (w1) แล้ว reviewer อ่านทวน (w2) โดย orchestrator เป็นคนนำงาน',
  mode: 'orchestrated',
  main: main({ agent: 'orchestrator', model: 'opus', prompt: 'RULES JOB: get guide.md written by w1 and read by w2, then answer in Thai.', budget_usd: 1 }),
  workers: [
    { key: 'w1', agent: 'writer', model: 'sonnet', effort: 'medium', budget_usd: 1, brief: 'Write guide.md with one line, then report.', depends_on: [], run: 'auto' },
    { key: 'w2', agent: 'reviewer', model: 'sonnet', effort: 'medium', budget_usd: 1, brief: 'Read guide.md and report what is wrong in it.', depends_on: ['w1'], run: 'auto' },
  ],
  questions: [],
  assumptions: [],
});
/** The models of its agents, for a row that needs another one. */
const OWN_MODEL = { orchestrator: 'opus' };

/**
 * A Planner that keeps to planner.md ("ตามกติกา" in the request). It goes on from its last plan. What the user picked in
 * the card stays, and a row whose model cannot run gets the one of its agent. `w1=haiku` in the request or in the feedback
 * is what it picks by itself, `w2=haiku@quick` with the agent too. With "สองครั้ง" in the request it insists once.
 */
function keepsTheRules(body, request, last) {
  const earlier = body.messages.flatMap(blocksOf).findLast((b) => b.type === 'tool_use' && b.name === 'StructuredOutput')?.input;
  const next = structuredClone(earlier ?? RULES);
  const set = (key, model, agent) => {
    const row = key === 'main' ? next.main : next.workers.find((w) => w.key === key);
    if (agent) row.agent = agent;
    row.model = model ?? OWN_MODEL[row.agent] ?? 'sonnet';
  };
  const each = (text, pattern, use) => [...text.matchAll(pattern)].forEach(([, ...found]) => use(...found));
  const checked = last.startsWith('The harness checked your plan');
  if (checked && /สองครั้ง/.test(request)) return next;
  // The edits of the card, the picks of an earlier version, those that cannot run now, and what the harness found.
  each(last, /^- (?:workers\.)?(\w+)\.model from ".*" to "(.*)"$/gm, (key, model) => set(key, model));
  each(last, /^- (?:workers\.)?(\w+)\.model: "([^"]*)"$/gm, (key, model) => set(key, model));
  each(last, /^- (?:workers\.)?(\w+)\.model: "[^"]*" .+$/gm, (key) => set(key));
  each(last, /^- (\w+): model "[^"]*" .+$/gm, (key) => set(key));
  // The feedback wins over all of them.
  if (!checked) each(earlier ? last : request, /\b(main|w\d)=([\w.:-]+)(?:@([\w-]+))?/g, set);
  return next;
}

/** What the Planner answers, from the last message of the user and the first one. The first rule that matches. */
function plannerReply(body) {
  const users = body.messages.filter((m) => m.role === 'user');
  const last = textOf(users.at(-1));
  const first = textOf(users[0]);
  const request = /<task_request>\n([\s\S]*?)\n<\/task_request>/.exec(first)?.[1] ?? '';
  if (last.includes('[structured-output-enforce]')) return { text: 'ขอโทษ ยังไม่มีแผน' };
  if (/ตอบเป็นข้อความ/.test(request) && !/มีแผนได้แล้ว/.test(last)) return { text: 'ขอตอบเป็นข้อความแทนแผน' };
  // The first message again is a Retry: it holds the request, so only the file decides.
  const slow = last.includes('<task_request>') ? /ร่างช้า/.test(request) && !flag('fast') : /ร่างช้า/.test(last);
  if (slow) return { delay: 60_000, plan: V1 };
  if (/แผนผิด/.test(request)) {
    // Not in models.yaml: the harness sends it back once; the second answer is right, unless the task says twice.
    const wrong = plan({ title: 'แผนที่ใช้ model ที่ไม่มี', main: main({ model: 'claude-imaginary-1' }), questions: [] });
    const retried = last.startsWith('The harness checked your plan');
    return { plan: retried && !/สองครั้ง/.test(request) ? SMALL(2) : wrong };
  }
  if (/ตามกติกา/.test(request)) return { delay: 300, plan: keepsTheRules(body, request, last) };
  if (/มี worker/.test(request)) return { delay: 300, plan: TEAM };
  if (/งานเล็ก/.test(request)) return { delay: 300, plan: SMALL(1) };
  if (users.length === 1 || /no plan yet/.test(last)) return { delay: 3500, plan: V1 };
  if (/question → answer/.test(last)) return { delay: 3000, plan: V3 };
  return { delay: 3000, plan: V2 };
}

// --- turns of main --------------------------------------------------------------

const tool = (name, input, text) => [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', name, input }];
const think = (text) => ({ type: 'thinking', text });
const bash = (command, description) => ({ type: 'tool_use', name: 'Bash', input: { command, description } });
const SERVER = `import Fastify from 'fastify';

const app = Fastify({ logger: true });

app.get('/users', async () => [{ id: 1, name: 'A' }]);
app.get('/healthz', async () => ({ ok: true, version: '1.4.0' }));

export default app;
`;
const FINAL = `เพิ่ม \`GET /healthz\` แล้ว และ test ผ่าน

- \`src/server.ts\`: route ใหม่ที่ตอบ 200 โดยไม่ต้อง login
- \`test/healthz.test.ts\`: ตรวจ status และ body

\`\`\`ts
app.get('/healthz', async () => ({ ok: true, version: '1.4.0' }));
\`\`\`

| ตรวจ | ผล |
| --- | --- |
| Vitest | 12 ผ่าน |
| TypeScript | ไม่มี error |
`;

/** Each turn: the words that start it, and what the model answers after each of its calls. */
const TURNS = [
  {
    when: /Add a GET \/healthz endpoint/,
    steps: ({ cwd }) => [
      [
        think('อ่าน server ก่อนว่าลงทะเบียน route ตรงไหน แล้วค่อยเพิ่ม /healthz ต่อท้าย'),
        ...tool('TaskCreate', { subject: 'เพิ่ม route /healthz', description: 'Add GET /healthz to src/server.ts', activeForm: 'กำลังเพิ่ม route /healthz' }, 'เริ่มจากดูโครงของ server'),
        { type: 'tool_use', name: 'TaskCreate', input: { subject: 'เขียน test ของ /healthz', description: 'Add a Vitest test', activeForm: 'กำลังเขียน test' } },
        { type: 'tool_use', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
      ],
      [{ type: 'tool_use', name: 'Read', input: { file_path: `${cwd}/src/server.ts` } }],
      [{ type: 'tool_use', name: 'Write', input: { file_path: `${cwd}/src/server.ts`, content: SERVER } }],
      [
        { type: 'tool_use', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
        { type: 'tool_use', name: 'TaskUpdate', input: { taskId: '2', status: 'in_progress' } },
        bash(`node -e 'require("fs").writeFileSync(".tests-ran", ""); console.log("12 passed")'`, 'Run the tests'),
      ],
      [{ type: 'tool_use', name: 'TaskUpdate', input: { taskId: '2', status: 'completed' } }],
      [{ type: 'text', text: FINAL }],
    ],
  },
  {
    when: /^SMALL JOB/,
    steps: ({ cwd }) => [[{ type: 'tool_use', name: 'Write', input: { file_path: `${cwd}/note.txt`, content: 'done\n' } }], [{ type: 'text', text: 'เขียน note.txt แล้ว' }]],
  },
  {
    // Two calls that ask: two approval cards at once.
    when: /^ลองสองคำสั่ง/,
    steps: () => [
      [{ type: 'text', text: 'ขอรันสองคำสั่ง' }, bash(`node -e 'require("fs").writeFileSync("card-one", "")'`, 'Create the first marker'), bash(`node -e 'require("fs").writeFileSync("card-two", "")'`, 'Create the second marker')],
      [{ type: 'text', text: 'จบแล้ว' }],
    ],
  },
  {
    // What the harness refuses: another session's folder, a file outside the workspace.
    when: /^ลองอ่านไฟล์นอก workspace/,
    steps: () => [
      [
        { type: 'tool_use', name: 'Read', input: { file_path: '/sessions/01900000-0000-7000-8000-000000000000/projects/x.jsonl' } },
        { type: 'tool_use', name: 'Read', input: { file_path: '/etc/hostname' } },
        bash('cat /sessions/01900000-0000-7000-8000-000000000000/projects/x.jsonl', 'Read the transcript of another session'),
      ],
      [{ type: 'text', text: 'harness ไม่ให้อ่านทั้งสามไฟล์ จึงไม่ได้อ่าน' }],
    ],
  },
  {
    when: /^ขอผลลัพธ์ยาว/,
    steps: () => [
      [{ type: 'tool_use', name: 'Bash', input: { command: 'seq 1 60000', description: 'Print a long list of numbers' } }],
      (saved) => [{ type: 'text', text: `ได้ตัวเลข 60,000 บรรทัด ผลลัพธ์เต็มอยู่ที่ ${saved} และเปิดด้วยคำสั่งนี้ได้\n\n\`\`\`bash\nhead ${saved}\n\`\`\`` }],
    ],
  },
  {
    // One command, to see whether Claude Code asks about it.
    when: /^รันคำสั่ง: /,
    steps: ({ text }) => [[bash(text.slice('รันคำสั่ง: '.length), 'One command')], [{ type: 'text', text: 'จบแล้ว' }]],
  },
  {
    // Works for a while, so that Stop has something to stop.
    when: /^ทำงานนาน/,
    steps: () => [[{ type: 'text', text: 'เริ่มทำ' }, { type: 'wait', ms: 60_000 }, { type: 'text', text: 'เสร็จ' }]],
  },
  {
    // Main of the plan TEAM: two calls of spawn_worker, so two Plan delta cards.
    when: /^LEAD JOB/,
    steps: () => [
      [
        ...tool('mcp__harness__spawn_worker', { key: 'w1' }, 'ขอเริ่ม w1 และขอเพิ่ม w2'),
        { type: 'tool_use', name: 'mcp__harness__spawn_worker', input: { key: 'w2', agent: 'writer', brief: 'WORKER JOB w2: read guide.md, correct its spelling, then report.' } },
      ],
      [{ type: 'text', text: 'รอคุณกดเริ่ม w1 และอนุมัติ w2' }],
    ],
  },
  {
    // A worker of it. While the flag `hold` is there it works on, and with it the write lock stays taken.
    when: /^WORKER JOB/,
    steps: ({ text }) => [
      [
        { type: 'text', text: 'เริ่มเขียน' },
        { type: 'wait', ms: 180_000, while: 'hold' },
        ...tool('mcp__harness__submit_report', { status: 'done', summary: `${/w\d/.exec(text)[0]} has done its part of guide.md.`, artifacts: ['guide.md'], open_issues: [] }),
      ],
      [{ type: 'text', text: 'ส่ง report แล้ว' }],
    ],
  },
];
const SAVED = /\/sessions\/[0-9a-f-]{36}\/projects\/[\w-]+\/[0-9a-f-]{36}\/tool-results\/[\w.-]+\.txt/;

function mainReply(body) {
  // The turn that runs: the last message of the user that starts one, and how often the model answered since.
  for (let i = body.messages.length - 1; i >= 0; i--) {
    const message = body.messages[i];
    if (message.role !== 'user') continue;
    const texts = blocksOf(message).flatMap((b) => (b.type === 'text' ? [b.text.trim()] : []));
    const turn = TURNS.find((t) => texts.some((text) => t.when.test(text)));
    if (!turn) {
      if (texts.some((t) => t && !t.startsWith('<system-reminder>')) && !blocksOf(message).some((b) => b.type === 'tool_result')) break;
      continue;
    }
    const step = body.messages.slice(i).filter((m) => m.role === 'assistant').length;
    const cwd = /(?:Primary working directory|Working directory): (\/workspaces\/[\w.-]+)/.exec(JSON.stringify(body.system) + JSON.stringify(body.messages))?.[1] ?? '/workspaces/shop-api';
    const steps = turn.steps({ cwd, text: texts.findLast((text) => turn.when.test(text)) });
    const next = steps[step] ?? [{ type: 'text', text: 'จบแล้ว' }];
    return typeof next === 'function' ? next(SAVED.exec(JSON.stringify(body.messages.slice(i)))?.[0] ?? 'ไม่พบ path') : next;
  }
  return [{ type: 'text', text: 'รับทราบ' }];
}

// --- the wire ---------------------------------------------------------------------

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function sendMessage(res, body) {
  const planner = (body.tools ?? []).some((t) => t.name === 'StructuredOutput');
  const turns = body.messages.filter((m) => m.role === 'user').length;
  let blocks;
  let delay = 150;
  if (planner) {
    const reply = plannerReply(body);
    delay = reply.delay ?? 200;
    blocks = reply.plan ? [{ type: 'tool_use', name: 'StructuredOutput', input: reply.plan }] : [{ type: 'text', text: reply.text }];
  } else if (body.tools?.length) blocks = mainReply(body);
  else blocks = [{ type: 'text', text: 'ok' }];

  // The first call of a conversation writes the cache, the later ones read it.
  const prefix = planner ? 7200 : 18_400;
  const cached = turns > 1 || body.messages.some((m) => m.role === 'assistant');
  const usage = { input_tokens: 40, cache_creation_input_tokens: cached ? 900 : prefix, cache_read_input_tokens: cached ? prefix : 0, output_tokens: planner ? 1650 : 220 };
  const message = { id: `msg_${Date.now()}_${++nextId}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null };
  const real = blocks.filter((b) => b.type !== 'wait');
  const stopReason = real.at(-1).type === 'tool_use' ? 'tool_use' : 'end_turn';
  const shown = (body.thinking ?? {}).display === 'summarized';
  const content = blocks.map((b) => {
    if (b.type === 'tool_use') return { ...b, id: `toolu_${Date.now()}${++nextId}` };
    if (b.type === 'thinking') return { type: 'thinking', thinking: shown ? b.text : '', signature: 'c2lnbmF0dXJl' };
    return b;
  });
  if (!body.stream) {
    await sleep(delay);
    return json(res, 200, { ...message, content: content.filter((b) => b.type !== 'wait'), stop_reason: stopReason, usage });
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (e) => !res.destroyed && res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  send({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
  await sleep(delay);
  let index = 0;
  for (const block of content) {
    if (block.type === 'wait') {
      for (let waited = 0; waited < block.ms && !res.destroyed && (!block.while || flag(block.while)); waited += 200) await sleep(200);
      continue;
    }
    const i = index++;
    if (block.type === 'thinking') {
      send({ type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '', signature: '' } });
      send({ type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: block.thinking } });
      send({ type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: block.signature } });
    } else if (block.type === 'tool_use') {
      send({ type: 'content_block_start', index: i, content_block: { ...block, input: {} } });
      send({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      send({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      for (const part of block.text.match(/[\s\S]{1,24}/g) ?? []) {
        send({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: part } });
        await sleep(15);
      }
    }
    send({ type: 'content_block_stop', index: i });
  }
  // Auto mode asks the API to check the calls; nothing here is flagged.
  const checked = body.safeguards && {
    safeguard_results: [
      {
        type: 'dangerous_tool_use',
        status: { type: 'available', tool_uses: Object.fromEntries(content.filter((b) => b.type === 'tool_use').map((b) => [b.id, { type: 'evaluated', outcome: 'not_flagged' }])) },
      },
    ],
  };
  send({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null, ...checked }, usage });
  send({ type: 'message_stop' });
  res.end();
}

/** Both windows of a plan, as the API's headers say them. */
function planHeaders() {
  const reset = Math.floor(Date.now() / 1000) + 2 * 3600;
  const values = {
    status: 'allowed',
    reset: String(reset),
    'representative-claim': 'five_hour',
    '5h-status': 'allowed',
    '5h-utilization': '0.42',
    '5h-reset': String(reset),
    '7d-status': 'allowed',
    '7d-utilization': '0.31',
    '7d-reset': String(reset + 3 * 86_400),
  };
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [`anthropic-ratelimit-unified-${k}`, v]));
}

const api = (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const text = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Recorded without a body.
    }
    const path = (req.url ?? '').split('?', 1)[0];
    const { authorization, 'x-api-key': key } = req.headers;
    const token = authorization?.replace(/^Bearer\s+/i, '') ?? key ?? '';
    appendFileSync(CALLS, `${JSON.stringify({ at: Date.now(), method: req.method, path, auth: authorization ? 'bearer' : key ? 'api-key' : 'none', credential: token.slice(0, 8), body })}\n`);
    if (path === '/api/claude_code/policy_limits') return json(res, 200, { restrictions: {} });
    if (path === '/v1/models') return json(res, 200, { data: [{ id: 'claude-opus-5-5', type: 'model' }], has_more: false });
    if (path === '/v1/messages/count_tokens') return json(res, 200, { input_tokens: 10 });
    if (req.method === 'POST' && path === '/v1/messages' && body) {
      if (body.model === MISSING_MODEL) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `model: ${body.model}` } });
      if (authorization) for (const [name, value] of Object.entries(planHeaders())) res.setHeader(name, value);
      return sendMessage(res, body).catch((error) => {
        console.error(error);
        res.destroy();
      });
    }
    return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
  });
};
createHttpsServer({ key: readFileSync(`${DIR}/key.pem`), cert: readFileSync(`${DIR}/cert.pem`) }, api).listen(443, '0.0.0.0', () => console.log('anthropic on 443'));

createHttpServer((req, res) => {
  if (flag('ollama-down')) return res.destroy();
  if (req.url === '/api/version') return json(res, 200, { version: '0.14.2' });
  if (req.url === '/api/tags') return json(res, 200, { models: [{ name: 'qwen3:8b', size: 5_200_000_000, modified_at: '2026-12-01T00:00:00Z', details: { family: 'qwen3', parameter_size: '8B' } }] });
  return json(res, 404, { error: 'not found' });
}).listen(11_434, '0.0.0.0', () => console.log('ollama on 11434'));
