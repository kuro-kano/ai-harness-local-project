import semver from 'semver';
import { OLLAMA_MIN_VERSION, RpcError } from '@harness/shared';
import type { AuthMode, HealthResponse } from '@harness/shared';
import type { AppConfig } from '../config.ts';
import type { RunnerHub } from './runner-hub.ts';
import type { SettingsService } from './settings.ts';
import { OllamaBadResponseError, OllamaUnreachableError, errorMessage } from './ollama.ts';
import type { OllamaClient } from './ollama.ts';

type ClaudeHealth = HealthResponse['claude'];
type OllamaHealth = HealthResponse['ollama'];

export const HEALTH_CACHE_MS = 30_000;

type Deps = {
  config: Pick<AppConfig, 'anthropicApiKey' | 'anthropicApiUrl'>;
  settings: Pick<SettingsService, 'get'>;
  runner: Pick<RunnerHub, 'status' | 'request' | 'onChange'>;
  ollama: OllamaClient;
  fetch?: typeof fetch;
  now?: () => number;
};

/**
 * GET /api/health (DESIGN.md "Health ของ Claude"). `claude auth status` only proves a
 * token is present, so a green subscription check reads "token found; validity is
 * confirmed at the first session".
 */
export class HealthService {
  readonly #deps: Deps;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #cache: { at: number; mode: AuthMode; value: HealthResponse } | null = null;
  #inflight: Promise<HealthResponse> | null = null;
  /** Modes whose last real session was refused, with the reason. */
  readonly #refused = new Map<AuthMode, string>();
  /** By agent: tools its last turn had although they are not on its list. */
  readonly #unexpectedTools = new Map<string, readonly string[]>();

  constructor(deps: Deps) {
    this.#deps = deps;
    this.#fetch = deps.fetch ?? globalThis.fetch;
    this.#now = deps.now ?? Date.now;
    deps.runner.onChange(() => {
      this.#cache = null;
    });
  }

  /** A real Claude session could log in, or could not (`refusal` says why). */
  reportSession(mode: AuthMode, refusal: string | null): void {
    if (refusal === null) this.#refused.delete(mode);
    else this.#refused.set(mode, refusal);
  }

  /** The tools a turn of this agent started with that it should not have; usually none. */
  reportTools(agent: string, unexpected: readonly string[]): void {
    if (unexpected.length === 0) this.#unexpectedTools.delete(agent);
    else this.#unexpectedTools.set(agent, unexpected);
  }

  async check(options: { force?: boolean } = {}): Promise<HealthResponse> {
    const value = await this.#probe(options);
    // A problem the checks can see themselves is the more useful one to show.
    if (value.claude.state === 'error') return value;
    const refusal = this.#refused.get(value.claude.mode);
    if (refusal !== undefined) return { ...value, claude: { ...value.claude, state: 'error', code: 'session_auth_failed', detail: refusal } };
    if (this.#unexpectedTools.size === 0) return value;
    const detail = [...this.#unexpectedTools].map(([agent, tools]) => `${agent}: ${tools.join(', ')}`).join('; ');
    return { ...value, claude: { ...value.claude, state: 'warn', code: 'unexpected_tools', detail } };
  }

  async #probe(options: { force?: boolean }): Promise<HealthResponse> {
    const mode = this.#deps.settings.get('claude.auth_mode');
    const cached = this.#cache;
    if (!options.force && cached && cached.mode === mode && this.#now() - cached.at < HEALTH_CACHE_MS) {
      return cached.value;
    }
    if (this.#inflight) return this.#inflight;
    this.#inflight = (async () => {
      const [claude, ollama] = await Promise.all([this.checkClaude(mode), this.checkOllama()]);
      const value: HealthResponse = { checkedAt: this.#now(), runner: this.#deps.runner.status, claude, ollama };
      this.#cache = { at: value.checkedAt, mode, value };
      return value;
    })().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  async checkClaude(mode: AuthMode): Promise<ClaudeHealth> {
    const base = { mode, authMethod: null };
    if (!this.#deps.runner.status.connected) {
      return { ...base, state: 'error', code: 'runner_offline', detail: 'The runner is not connected to app.' };
    }
    let authMethod: string;
    try {
      const status = await this.#deps.runner.request('auth.status', {}, { timeoutMs: 20_000 });
      authMethod = status.authMethod;
      if (mode === 'subscription') {
        if (status.authMethod === 'oauth_token') {
          return {
            mode,
            authMethod,
            state: 'ok',
            code: 'token_found',
            detail: 'Token found; validity is confirmed at the first session.',
          };
        }
        if (!status.loggedIn || status.authMethod === 'none') {
          return {
            mode,
            authMethod,
            state: 'error',
            code: 'not_logged_in',
            detail: 'The runner has no CLAUDE_CODE_OAUTH_TOKEN. Run `claude setup-token` and put it in .env.',
          };
        }
        return {
          mode,
          authMethod,
          state: status.authMethod === 'api_key' ? 'error' : 'warn',
          code: 'unexpected_auth_method',
          detail: `claude auth status reports "${status.authMethod}"; subscription mode expects "oauth_token".`,
        };
      }
    } catch (error) {
      return {
        ...base,
        state: 'error',
        code: 'cli_failed',
        detail: `claude auth status failed: ${error instanceof RpcError ? error.message : errorMessage(error)}`,
      };
    }
    return { ...(await this.#checkApiKey()), mode, authMethod };
  }

  async #checkApiKey(): Promise<Omit<ClaudeHealth, 'mode' | 'authMethod'>> {
    const key = this.#deps.config.anthropicApiKey;
    if (!key) {
      return { state: 'error', code: 'api_key_missing', detail: 'API key mode needs ANTHROPIC_API_KEY in .env.' };
    }
    let res: Response;
    try {
      res = await this.#fetch(`${this.#deps.config.anthropicApiUrl}/v1/models?limit=1`, {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      return { state: 'error', code: 'api_unreachable', detail: `GET /v1/models failed: ${errorMessage(error)}` };
    }
    if (res.ok) return { state: 'ok', code: 'api_key_ok', detail: 'GET /v1/models accepted the API key.' };
    if (res.status === 401 || res.status === 403) {
      return { state: 'error', code: 'api_key_rejected', detail: `GET /v1/models answered HTTP ${res.status}.` };
    }
    return { state: 'error', code: 'api_unreachable', detail: `GET /v1/models answered HTTP ${res.status}.` };
  }

  /** Whether the API key has a model. The runner cannot ask in API-key mode, because it holds no key. */
  async hasModel(id: string): Promise<{ exists: boolean | null; reason: string | null }> {
    const key = this.#deps.config.anthropicApiKey;
    if (!key) return { exists: null, reason: 'ANTHROPIC_API_KEY is not set in .env.' };
    try {
      const { ok, status } = await this.#fetch(`${this.#deps.config.anthropicApiUrl}/v1/models/${encodeURIComponent(id)}`, {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(10_000),
      });
      if (ok || status === 404) return { exists: ok, reason: null };
      return { exists: null, reason: `GET /v1/models/${id} answered HTTP ${status}.` };
    } catch (error) {
      return { exists: null, reason: `GET /v1/models/${id} failed: ${errorMessage(error)}` };
    }
  }

  async checkOllama(): Promise<OllamaHealth> {
    const ollama = this.#deps.ollama;
    const base = { url: ollama.baseUrl, minVersion: OLLAMA_MIN_VERSION };
    let version: string;
    try {
      version = await ollama.version();
    } catch (error) {
      if (error instanceof OllamaUnreachableError) {
        return { ...base, version: null, state: 'error', code: 'unreachable', detail: error.message };
      }
      const detail = error instanceof OllamaBadResponseError ? error.message : errorMessage(error);
      return { ...base, version: null, state: 'error', code: 'bad_response', detail };
    }
    const parsed = semver.coerce(version, { includePrerelease: true });
    if (parsed && semver.lt(parsed, OLLAMA_MIN_VERSION)) {
      return {
        ...base,
        version,
        state: 'warn',
        code: 'too_old',
        detail: `Ollama ${version} is older than ${OLLAMA_MIN_VERSION}, the first release with the Anthropic-compatible API.`,
      };
    }
    return { ...base, version, state: 'ok', code: 'ok', detail: `Ollama ${version}` };
  }
}
