import { afterEach, describe, expect, it } from 'vitest';
import { HealthResponse, RPC_ERROR, RpcError } from '@harness/shared';
import { ANTHROPIC_MODELS_URL_FOR_TEST, OAUTH_STATUS, browser, connectRunner, fakeFetch, login, startHarness } from './helpers.ts';
import type { FakeOllama, TestHarness } from './helpers.ts';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

async function getHealth(harness: TestHarness, refresh = false): Promise<HealthResponse> {
  const cookie = await login(harness);
  const res = await harness.publicServer.inject({
    method: 'GET',
    url: refresh ? '/api/health?refresh=1' : '/api/health',
    headers: { ...browser(), cookie },
  });
  expect(res.statusCode).toBe(200);
  return HealthResponse.parse(res.json());
}

describe('GET /api/health: Claude, subscription mode', () => {
  it('is red while the runner is offline', async () => {
    h = await startHarness();
    const health = await getHealth(h);
    expect(health.runner.connected).toBe(false);
    expect(health.claude).toMatchObject({ mode: 'subscription', state: 'error', code: 'runner_offline' });
  });

  it('reports "token found" through the runner, never as fully verified', async () => {
    h = await startHarness();
    const runner = await connectRunner(h);
    const health = await getHealth(h);
    expect(health.claude).toMatchObject({ state: 'ok', code: 'token_found', authMethod: 'oauth_token' });
    expect(health.claude.detail).toBe('Token found; validity is confirmed at the first session.');
    expect(health.runner).toMatchObject({ connected: true, runnerVersion: '0.0.0-test' });
    expect(runner.authStatusCalls).toBe(1);
    // Subscription mode never calls the Anthropic API from app.
    expect(h.ollama.calls.every((url) => url.startsWith('http://127.0.0.1:11434/'))).toBe(true);
  });

  it('is red when the runner has no token', async () => {
    h = await startHarness();
    await connectRunner(h, { authStatus: () => ({ ...OAUTH_STATUS, loggedIn: false, authMethod: 'none' }) });
    expect((await getHealth(h)).claude).toMatchObject({ state: 'error', code: 'not_logged_in' });
  });

  it('is red when the runner logged in with an API key instead of the OAuth token', async () => {
    h = await startHarness();
    await connectRunner(h, { authStatus: () => ({ ...OAUTH_STATUS, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }) });
    expect((await getHealth(h)).claude).toMatchObject({ state: 'error', code: 'unexpected_auth_method', authMethod: 'api_key' });
  });

  it('is red when claude auth status fails', async () => {
    h = await startHarness();
    await connectRunner(h, {
      authStatus: () => {
        throw new RpcError(RPC_ERROR.INTERNAL_ERROR, 'claude exited with code 1');
      },
    });
    const health = await getHealth(h);
    expect(health.claude).toMatchObject({ state: 'error', code: 'cli_failed' });
    expect(health.claude.detail).toContain('claude exited with code 1');
  });

  it('caches for 30 seconds; ?refresh=1 checks again', async () => {
    h = await startHarness();
    const runner = await connectRunner(h);
    await getHealth(h);
    await getHealth(h);
    expect(runner.authStatusCalls).toBe(1);
    await getHealth(h, true);
    expect(runner.authStatusCalls).toBe(2);
  });
});

describe('GET /api/health: Claude, API key mode', () => {
  const ollama = (): FakeOllama => ({ version: '0.14.2', models: [], calls: [] });

  async function apiKeyHarness(key: string | undefined, models: (() => Response) | undefined) {
    const fake = ollama();
    const others: Record<string, () => Response> = models ? { [ANTHROPIC_MODELS_URL_FOR_TEST]: models } : {};
    const harness = await startHarness({ config: { anthropicApiKey: key }, ollama: fake, fetch: fakeFetch(fake, others) });
    await harness.ctx.settings.update({ 'claude.auth_mode': 'api_key' });
    await connectRunner(harness);
    return { harness, calls: fake.calls };
  }

  it('is red without ANTHROPIC_API_KEY, and calls nothing', async () => {
    const { harness, calls } = await apiKeyHarness(undefined, undefined);
    h = harness;
    expect((await getHealth(h)).claude).toMatchObject({ mode: 'api_key', state: 'error', code: 'api_key_missing' });
    expect(calls).not.toContain(ANTHROPIC_MODELS_URL_FOR_TEST);
  });

  it('is green when GET /v1/models (faked) accepts the key', async () => {
    const { harness, calls } = await apiKeyHarness('sk-ant-test', () => Response.json({ data: [] }));
    h = harness;
    expect((await getHealth(h)).claude).toMatchObject({ state: 'ok', code: 'api_key_ok' });
    expect(calls).toContain(ANTHROPIC_MODELS_URL_FOR_TEST);
  });

  it('is red when the key is rejected', async () => {
    const { harness } = await apiKeyHarness('sk-ant-bad', () => new Response('{}', { status: 401 }));
    h = harness;
    expect((await getHealth(h)).claude).toMatchObject({ state: 'error', code: 'api_key_rejected' });
  });

  it('is red when Anthropic cannot be reached', async () => {
    const { harness } = await apiKeyHarness('sk-ant-test', undefined);
    h = harness;
    expect((await getHealth(h)).claude).toMatchObject({ state: 'error', code: 'api_unreachable' });
  });
});

describe('GET /api/health: Ollama', () => {
  it('is green from 0.14.0 on', async () => {
    h = await startHarness({ ollama: { version: '0.14.0' } });
    expect((await getHealth(h)).ollama).toMatchObject({ state: 'ok', code: 'ok', version: '0.14.0', minVersion: '0.14.0' });
    expect(h.ollama.calls).toContain('http://127.0.0.1:11434/api/version');
  });

  it('warns below 0.14.0', async () => {
    h = await startHarness({ ollama: { version: '0.13.5' } });
    expect((await getHealth(h)).ollama).toMatchObject({ state: 'warn', code: 'too_old', version: '0.13.5' });
  });

  it('is red when Ollama is not running', async () => {
    h = await startHarness({ ollama: { version: null } });
    expect((await getHealth(h)).ollama).toMatchObject({ state: 'error', code: 'unreachable', version: null });
  });

  it('is red on a body that is not Ollama', async () => {
    const fake: FakeOllama = { version: '0.14.2', models: [], calls: [] };
    const fetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
      fake.calls.push(String(input));
      return new Response('<html>', { status: 200 });
    }) as typeof globalThis.fetch;
    h = await startHarness({ ollama: fake, fetch });
    expect((await getHealth(h)).ollama).toMatchObject({ state: 'error', code: 'bad_response' });
  });
});
