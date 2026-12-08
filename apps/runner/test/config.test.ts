import { describe, expect, it } from 'vitest';
import { ConfigError, FORBIDDEN_ENV, loadConfig, scrubEnv } from '../src/config.ts';

const SECRET = 'r'.repeat(64);

describe('runner config', () => {
  it('removes API credentials the runner must not hold', () => {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: 'sk-ant-x',
      ANTHROPIC_AUTH_TOKEN: 't',
      ANTHROPIC_BASE_URL: 'http://x',
      CLAUDE_CODE_OAUTH_TOKEN: 'keep',
      PATH: '/usr/bin',
    };
    expect(scrubEnv(env).sort()).toEqual([...FORBIDDEN_ENV].sort());
    expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'keep', PATH: '/usr/bin' });
    expect(scrubEnv(env)).toEqual([]);
  });

  it('needs a long RUNNER_SECRET', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ RUNNER_SECRET: 'short' })).toThrow('at least 32 characters');
  });

  it('reads the environment with defaults', () => {
    const config = loadConfig({
      RUNNER_SECRET: SECRET,
      APP_INTERNAL_URL: 'ws://app:3001/internal',
      WORKSPACES_DIR: '/workspaces',
      CLAUDE_CONFIG_DIR: '/sessions',
      CLAUDE_CODE_OAUTH_TOKEN: 'plan-token',
    });
    expect(config).toMatchObject({
      env: 'production',
      appUrl: 'ws://app:3001/internal',
      secret: SECRET,
      oauthToken: 'plan-token',
      workspacesDir: '/workspaces',
      claudeConfigDir: '/sessions',
      claudeExecutable: undefined,
      logLevel: 'info',
    });
    expect(() => loadConfig({ RUNNER_SECRET: SECRET, APP_INTERNAL_URL: 'not a url' })).toThrow(ConfigError);
  });
});
