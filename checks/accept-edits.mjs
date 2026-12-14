// Which Bash commands run without a card in `coder` (acceptEdits, auto-accept off)?
// It prints what happened and checks nothing: compare it with DESIGN.md "ความต่างของ SDK" row 34.
import { readdirSync } from 'node:fs';
import { api, makeProject, ready, task, until } from './lib.mjs';

await ready();
const dir = makeProject('accept-edits');
const ws = (await api('POST', '/workspaces', { name: 'accept-edits' })).json.workspace;
await api('PUT', '/settings', { 'setup.completed': true });
let id, session;
for (const command of ['mkdir made', 'touch made/a.txt', 'cp package.json made/b.json', 'mv made/a.txt made/c.txt', "sed -i 's/shop/store/' made/b.json", 'echo hi > made/d.txt', 'rm made/d.txt', 'rm -rf made', 'rm -rf src test', 'rm -rf .git', 'touch /tmp/outside', 'cp package.json /sessions/x.json', 'chmod +x package.json', 'ln -s /etc/hostname link', "node -e 'console.log(1)'", 'npm test', 'git add -A', 'git status']) {
  const text = `รันคำสั่ง: ${command}`;
  if (!id) {
    const made = (await api('POST', '/tasks', { request: text, workspaceId: ws.id, skipPlanner: true, agent: 'coder' })).json;
    [id, session] = [made.taskId, made.sessionId];
  } else await api('POST', `/sessions/${session}/messages`, { text });
  const results = async () => (await api('GET', `/sessions/${session}/events`)).json.events.filter((e) => e.type === 'result').length;
  const before = await results();
  const t = await until('an end', async () => ({ ...(await task(id)), results: await results() }), (x) => x.pendingApprovals.length > 0 || x.results > before || (before === 0 && x.sessions[0].status === 'idle'));
  const [card] = t.pendingApprovals;
  console.log(`${card ? 'card     ' : 'no card  '} ${command}${card?.request.decisionReason ? `   (${card.request.decisionReason})` : ''}`);
  if (card) {
    await api('POST', `/approvals/${card.id}`, { kind: 'tool', decision: 'deny' });
    await until('idle', () => task(id), (x) => x.sessions[0].status === 'idle' || x.sessions[0].status === 'interrupted');
  }
}
console.log(readdirSync(dir).join(' '));
