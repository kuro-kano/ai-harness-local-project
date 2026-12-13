import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { sessions } from '../src/db/schema.ts';
import { browser, connectRunner, insertSession, login, startHarness, waitUntil } from './helpers.ts';
import type { FakeRunnerOptions, TestHarness } from './helpers.ts';

/** GET /api/sessions/:id/tool-result: a long tool output that Claude Code saved, as plain text. */

let h: TestHarness;
afterEach(() => h.dispose());

const PATH = '/sessions/x/projects/-workspaces-demo/60697a40-cff7-42b6-b0e5-2862ac9995c8/tool-results/by5yirje9.txt';
const url = (id: string, path = PATH) => `/api/sessions/${id}/tool-result?path=${encodeURIComponent(path)}`;

async function boot(options: FakeRunnerOptions = {}) {
  h = await startHarness();
  const runner = await connectRunner(h, options);
  const cookie = await login(h);
  const { sessionId } = insertSession(h);
  // As a click on the chip sends it: no Origin, because a tab is opened with GET.
  const open = (target = url(sessionId)) => h.publicServer.inject({ method: 'GET', url: target, headers: { host: browser().host, cookie } });
  return { runner, sessionId, open };
}

describe('GET /api/sessions/:id/tool-result', () => {
  it('answers the file as plain text that a browser neither renders nor keeps', async () => {
    const asked: unknown[] = [];
    const text = '<script>alert(1)</script>\nผลลัพธ์\n';
    const { sessionId, open } = await boot({ toolResult: (request) => (asked.push(request), { text, bytes: Buffer.byteLength(text), truncated: false }) });
    const res = await open();
    expect([res.statusCode, res.body]).toEqual([200, text]);
    expect(res.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    expect(asked).toEqual([{ id: sessionId, path: PATH }]);

    // Also after the session is over.
    h.ctx.db.update(sessions).set({ status: 'done' }).where(eq(sessions.id, sessionId)).run();
    expect((await open()).body).toBe(text);
  });

  it('needs the login, like every other route', async () => {
    let asked = 0;
    const { sessionId } = await boot({ toolResult: () => (asked++, { text: 'SECRET', bytes: 6, truncated: false }) });
    for (const cookie of [undefined, 'harness_session=forged.x']) {
      const res = await h.publicServer.inject({ method: 'GET', url: url(sessionId), headers: { host: browser().host, ...(cookie && { cookie }) } });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('SECRET');
    }
    const elsewhere = await h.publicServer.inject({ method: 'GET', url: url(sessionId), headers: { host: 'evil.example', cookie: await login(h) } });
    expect(elsewhere.statusCode).toBe(403);
    expect(asked).toBe(0);
  });

  it('says at the end of a file that was cut where it ends, and nothing in one that was not', async () => {
    // The longest the runner sends, in characters that JSON writes with six.
    const text = '\u0001'.repeat(2 * 1024 * 1024);
    const { open } = await boot({ toolResult: () => ({ text, bytes: 5.75 * 1024 * 1024, truncated: true }) });
    const { body } = await open();
    expect(body.startsWith(text)).toBe(true);
    expect(body.slice(text.length)).toBe('\n\n[ตัดที่ 2.0 MB จาก 5.8 MB ขอดูส่วนที่เหลือได้จาก agent]\n');
  });

  it('says in text why a file does not open', async () => {
    const { runner, sessionId, open } = await boot();
    const said = async (target?: string) => {
      const res = await open(target);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      return [res.statusCode, res.body];
    };
    expect(await said()).toEqual([404, 'ไม่พบไฟล์นี้ในผลลัพธ์ที่เก็บไว้ของ session\n']);
    expect(await said(url('019b0000-0000-7000-8000-000000000009'))).toEqual([404, 'ไม่พบ session นี้\n']);
    runner.socket.terminate();
    await waitUntil(() => h.ctx.runner.hello === null);
    expect(await said()).toEqual([503, 'เปิดไฟล์ไม่ได้ตอนนี้ เพราะ runner ไม่ได้เชื่อมต่อ ลองโหลดหน้านี้ใหม่ในอีกสักครู่\n']);
    // Not a path of anything: the form of the request is wrong, as on every other route.
    const empty = await open(`/api/sessions/${sessionId}/tool-result`);
    expect([empty.statusCode, empty.json().error.code]).toEqual([400, 'invalid_request']);
  });

  it('says so when the runner fails in another way', async () => {
    const { open } = await boot({
      toolResult: () => {
        throw new Error('disk on fire');
      },
    });
    const res = await open();
    expect(res.statusCode).toBe(502);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.body).toMatch(/^เปิดไฟล์ไม่ได้: .*\n$/);
  });
});
