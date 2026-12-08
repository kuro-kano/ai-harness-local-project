import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isAllowedHost, isAllowedOrigin, parseHostHeader } from '../src/security/guards.ts';
import { safeEqual } from '../src/security/auth.ts';
import { LOGIN_RATE_LIMIT } from '../src/routes/auth.ts';
import { TEST_PASSWORD, browser, login, startHarness, tempDir } from './helpers.ts';
import type { TestHarness } from './helpers.ts';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const start = async (...args: Parameters<typeof startHarness>) => (h = await startHarness(...args));

describe('guards (unit)', () => {
  it('accepts only localhost names, on any port', () => {
    for (const host of ['localhost', 'localhost:3000', '127.0.0.1:8080', '[::1]:3000', 'LOCALHOST:3000']) {
      expect(isAllowedHost(host), host).toBe(true);
    }
    for (const host of [undefined, '', 'evil.example', 'localhost.evil.example', 'user@localhost', 'localhost/x', '0.0.0.0:3000', '192.168.1.5:3000']) {
      expect(isAllowedHost(host), String(host)).toBe(false);
    }
    expect(parseHostHeader('localhost:3000?x')).toBeNull();
  });

  it('wants the Origin to be exactly http://<Host>', () => {
    expect(isAllowedOrigin('http://localhost:3000', 'localhost:3000')).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173', 'localhost:5173')).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173', 'localhost:3000')).toBe(false);
    expect(isAllowedOrigin('https://localhost:3000', 'localhost:3000')).toBe(false);
    expect(isAllowedOrigin('null', 'localhost:3000')).toBe(false);
    expect(isAllowedOrigin(undefined, 'localhost:3000')).toBe(false);
    expect(isAllowedOrigin('http://evil.example', 'evil.example')).toBe(false);
  });

  it('compares secrets of any length', () => {
    expect(safeEqual('a', 'a')).toBe(true);
    expect(safeEqual('a', 'ab')).toBe(false);
    expect(safeEqual('', 'x')).toBe(false);
  });
});

describe('login and the session cookie', () => {
  it('sets a signed HttpOnly SameSite=Strict cookie and accepts it on /api', async () => {
    const harness = await start();
    const res = await harness.publicServer.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: browser(),
      payload: { password: TEST_PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    const header = String(res.headers['set-cookie']);
    expect(header).toMatch(/^harness_session=/);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Strict');
    expect(header).toContain('Path=/');
    expect(header).not.toContain('Secure');
    expect(res.json()).toMatchObject({ authenticated: true });

    const cookie = await login(harness);
    const me = await harness.publicServer.inject({ method: 'GET', url: '/api/auth/me', headers: { ...browser(), cookie } });
    expect(me.statusCode).toBe(200);
  });

  it('refuses a wrong password, a missing body and no cookie', async () => {
    const harness = await start();
    const wrong = await harness.publicServer.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: browser(),
      payload: { password: 'nope' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    const empty = await harness.publicServer.inject({ method: 'POST', url: '/api/auth/login', headers: browser(), payload: {} });
    expect(empty.statusCode).toBe(400);
    for (const url of ['/api/auth/me', '/api/settings', '/api/health', '/api/tasks']) {
      const res = await harness.publicServer.inject({ method: 'GET', url, headers: browser() });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('refuses a tampered or unsigned cookie', async () => {
    const harness = await start();
    const cookie = await login(harness);
    const value = cookie.slice('harness_session='.length);
    const [payload, signature] = [value.slice(0, value.lastIndexOf('.')), value.slice(value.lastIndexOf('.') + 1)];
    const longer = payload.replace(/^\d+/, (ms) => String(Number(ms) + 86_400_000));
    for (const bad of [`${longer}.${signature}`, payload, `${payload}.AAAA`]) {
      const res = await harness.publicServer.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { ...browser(), cookie: `harness_session=${bad}` },
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it('logs every browser out when the password changes', async () => {
    const first = await startHarness();
    const cookie = await login(first);
    await first.dispose();
    const harness = await start({ config: { password: 'a different password' } });
    // Same SESSION_SECRET, so only the password tag tells the cookies apart.
    const res = await harness.publicServer.inject({ method: 'GET', url: '/api/auth/me', headers: { ...browser(), cookie } });
    expect(res.statusCode).toBe(401);
  });

  it('clears the cookie on logout', async () => {
    const harness = await start();
    const cookie = await login(harness);
    const res = await harness.publicServer.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...browser(), cookie } });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toMatch(/harness_session=;.*Expires=Thu, 01 Jan 1970/);
  });

  it(`rate-limits login to ${LOGIN_RATE_LIMIT.max} attempts a minute`, async () => {
    const harness = await start();
    const attempt = () =>
      harness.publicServer.inject({ method: 'POST', url: '/api/auth/login', headers: browser(), payload: { password: 'guess' } });
    for (let i = 0; i < LOGIN_RATE_LIMIT.max; i++) expect((await attempt()).statusCode).toBe(401);
    const limited = await attempt();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'rate_limited' } });
    // The right password is refused too while the limit holds.
    const right = await harness.publicServer.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: browser(),
      payload: { password: TEST_PASSWORD },
    });
    expect(right.statusCode).toBe(429);
  });
});

describe('Host and Origin checks on the public port', () => {
  it('refuses a foreign Host on every request, reads included', async () => {
    const harness = await start();
    const cookie = await login(harness);
    for (const host of ['evil.example', 'evil.example:3000', '192.168.1.5:3000']) {
      const res = await harness.publicServer.inject({ method: 'GET', url: '/api/health', headers: { host, cookie } });
      expect(res.statusCode, host).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'host_not_allowed' } });
    }
  });

  it('refuses writes without the page Origin', async () => {
    const harness = await start();
    const cookie = await login(harness);
    const cases: Record<string, string | undefined> = {
      missing: undefined,
      foreign: 'http://evil.example',
      'other localhost port': 'http://localhost:8080',
      https: 'https://localhost:3000',
      null: 'null',
    };
    for (const [name, origin] of Object.entries(cases)) {
      const headers: Record<string, string> = { host: 'localhost:3000', cookie };
      if (origin) headers.origin = origin;
      const res = await harness.publicServer.inject({ method: 'PUT', url: '/api/settings', headers, payload: { 'budget.task_usd': 3 } });
      expect(res.statusCode, name).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'origin_not_allowed' } });
    }
    expect(harness.ctx.settings.get('budget.task_usd')).toBe(5);
  });

  it('lets reads through without an Origin', async () => {
    const harness = await start();
    const cookie = await login(harness);
    const res = await harness.publicServer.inject({ method: 'GET', url: '/api/settings', headers: { host: 'localhost:3000', cookie } });
    expect(res.statusCode).toBe(200);
  });

  it('passes a dev-style request through the Vite proxy (Host and Origin localhost:5173)', async () => {
    // vite.config.ts has no changeOrigin, so app sees the browser's own Host.
    const harness = await start();
    const dev = browser('localhost:5173');
    const res = await harness.publicServer.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: dev,
      payload: { password: TEST_PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    const cookie = await login(harness, 'localhost:5173');
    const put = await harness.publicServer.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { ...dev, cookie },
      payload: { 'budget.task_usd': 3 },
    });
    expect(put.statusCode).toBe(200);
    // With changeOrigin the proxy would rewrite Host to 127.0.0.1:3000 and the check would fail:
    const rewritten = await harness.publicServer.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { host: '127.0.0.1:3000', origin: 'http://localhost:5173', cookie },
      payload: { 'budget.task_usd': 4 },
    });
    expect(rewritten.statusCode).toBe(403);
  });
});

describe('headers and static files', () => {
  it('sends a strict CSP and the usual hardening headers', async () => {
    const harness = await start();
    const res = await harness.publicServer.inject({ method: 'GET', url: '/api/auth/me', headers: browser() });
    const csp = String(res.headers['content-security-policy']).split(';');
    // Whole directives: anything added to script-src fails here.
    for (const directive of ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "frame-ancestors 'none'", "object-src 'none'"]) {
      expect(csp).toContain(directive);
    }
    expect(csp.filter((d) => d.includes('unsafe') || d.startsWith('script-src'))).toEqual(["script-src 'self'", "style-src 'self' 'unsafe-inline'"]);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });

  it('answers JSON 404s under /api and explains a missing UI build', async () => {
    const harness = await start();
    const api = await harness.publicServer.inject({ method: 'GET', url: '/api/nope', headers: browser() });
    expect(api.statusCode).toBe(404);
    const ui = await harness.publicServer.inject({ method: 'GET', url: '/settings', headers: browser() });
    expect(ui.statusCode).toBe(404);
    expect(ui.json()).toMatchObject({ error: { code: 'ui_not_built' } });
  });

  it('serves the built UI: hashed assets cached forever, the SPA shell for client routes', async () => {
    const { dir, cleanup } = tempDir('harness-web-');
    try {
      mkdirSync(path.join(dir, 'assets'));
      writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Harness</title>');
      writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
      const harness = await start({ config: { webDistDir: dir } });
      const asset = await harness.publicServer.inject({ method: 'GET', url: '/assets/index-abc123.js', headers: browser() });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      const route = await harness.publicServer.inject({ method: 'GET', url: '/tasks/123', headers: browser() });
      expect(route.statusCode).toBe(200);
      expect(route.body).toContain('<title>Harness</title>');
      expect(route.headers['cache-control']).toBe('no-cache');
    } finally {
      cleanup();
    }
  });
});
