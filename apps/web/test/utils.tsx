import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { vi } from 'vitest';
import { SETTINGS_DEFAULTS } from '@harness/shared';
import type { HealthResponse, ModelDto, ModelsResponse, Settings, SettingsResponse, UsageSummary } from '@harness/shared';
import { routes } from '@/App.tsx';
import { CLICK_COOLDOWN_MS } from '@/lib/cooldown.ts';

export type FakeRequest = { method: string; path: string; body: unknown };
type Route = unknown | ((req: FakeRequest) => unknown);

/**
 * Replaces fetch with fakes keyed by "METHOD /path" (without the /api prefix, query
 * string optional). Unknown routes answer 404. Returns the list of requests made.
 */
export function mockApi(routes: Record<string, Route>): FakeRequest[] {
  const calls: FakeRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, 'http://localhost:3000');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      const pathname = url.pathname.replace(/^\/api/, '');
      const req = { method, path: pathname + url.search, body };
      calls.push(req);
      const route = routes[`${method} ${req.path}`] ?? routes[`${method} ${pathname}`];
      if (route === undefined) return Response.json({ error: { code: 'not_found', message: 'no fake' } }, { status: 404 });
      const out = typeof route === 'function' ? await (route as (r: FakeRequest) => unknown)(req) : route;
      return out instanceof Response ? out : Response.json(out);
    }),
  );
  return calls;
}

export const errorResponse = (status: number, code = 'error', message = 'error', details?: unknown) =>
  Response.json({ error: { code, message, ...(details === undefined ? {} : { details }) } }, { status });

export const me = { authenticated: true as const, expiresAt: Date.now() + 86_400_000 };

export function settingsResponse(values: Partial<Settings> = {}, meta: Partial<SettingsResponse['meta']> = {}): SettingsResponse {
  return {
    values: { ...SETTINGS_DEFAULTS, 'setup.completed': true, ...values },
    meta: {
      anthropicApiKeySet: false,
      passwordSource: 'env',
      writersPerWorkspace: 1,
      ollamaModels: [],
      ...meta,
    },
  };
}

/** A model of the list, Claude's unless it says otherwise. */
export const modelDto = (m: Partial<ModelDto> = {}): ModelDto => {
  const id = m.id ?? 'sonnet';
  return { id, model: id, label: id, provider: 'anthropic', source: 'claude', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], autoMode: true, checked: true, unavailable: null, plannerPicks: true, price: { input: 2, output: 10 }, context: 1_000_000, maxOutput: 128_000, usedBy: { agents: [], settings: [] }, ...m };
};

/** Three families at version 5.5, under the names that app gives them. */
export function modelsResponse(labels: Record<string, string> = {}): ModelsResponse {
  return {
    models: [
      modelDto({ id: 'opus', model: 'claude-opus-5-5', label: 'Opus 5.5', price: { input: 4, output: 20 } }),
      modelDto({ id: 'sonnet', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }),
      modelDto({ id: 'haiku', model: 'claude-haiku-5-5', label: 'Haiku 5.5', price: { input: 0.1, output: 0.5 } }),
    ],
    labels: { opus: 'Opus 5.5', sonnet: 'Sonnet 5.5', haiku: 'Haiku 5.5', 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-haiku-5-5': 'Haiku 5.5', ...labels },
    readAt: 1,
    error: null,
  };
}

export function healthResponse(
  claude: Partial<HealthResponse['claude']> = {},
  ollama: Partial<HealthResponse['ollama']> = {},
): HealthResponse {
  return {
    checkedAt: Date.now(),
    runner: { connected: true, connectedAt: Date.now(), runnerVersion: '0.0.0', sdkVersion: '0.3.0' },
    claude: { mode: 'subscription', state: 'ok', code: 'token_found', authMethod: 'oauth_token', detail: 'token found', ...claude },
    ollama: {
      state: 'ok',
      code: 'ok',
      url: 'http://host.docker.internal:11434',
      version: '0.14.2',
      minVersion: '0.14.0',
      detail: 'ok',
      ...ollama,
    },
  };
}

export function usageResponse(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    authMode: 'subscription',
    today: { date: '2026-12-06', costUsd: 0, capUsd: 5 },
    planLimits: [],
    ...overrides,
  };
}

/** The fakes every signed-in screen needs; pass more to add or override. */
export function signedInApi(extra: Record<string, Route> = {}): FakeRequest[] {
  return mockApi({
    'GET /auth/me': me,
    'GET /tasks': { tasks: [] },
    'GET /health': healthResponse(),
    'GET /usage': usageResponse(),
    'GET /settings': settingsResponse(),
    'GET /workspaces': { workspaces: [] },
    'GET /ollama/models': { models: [] },
    'GET /agents': { agents: [] },
    'GET /models': modelsResponse(),
    ...extra,
  });
}

export function testQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
}

/** Renders the real routes in a memory router at `path`. */
export function renderApp(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const user = userEvent.setup();
  const client = testQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  /** Reads everything again, like an event from app does. */
  const refresh = () => act(() => client.invalidateQueries());
  return { ...view, router, user, refresh };
}

/**
 * From here on time stands still and moves only by `pass`, which also lets requests answer. The
 * user acts without taking time. For after the first render; give real timers back after the test.
 */
export function stopTheClock() {
  vi.useFakeTimers();
  // Testing Library waits for a timer after each action, and moves the clock itself only for Jest.
  vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => void vi.advanceTimersByTime(ms) });
  const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  return { user, pass };
}

/** Waits until a button that has just appeared takes clicks (DESIGN.md "คลิกที่นับเป็นสอง"). With real timers. */
export const untilItTakesClicks = () => act(() => new Promise<void>((resolve) => void setTimeout(resolve, CLICK_COOLDOWN_MS)));

export function renderWithClient(ui: ReactElement) {
  return render(<QueryClientProvider client={testQueryClient()}>{ui}</QueryClientProvider>);
}
