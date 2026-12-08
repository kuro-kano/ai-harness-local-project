import { describe, expect, it, vi } from 'vitest';
import { claudeAuthStatus, execProcess, parseAuthStatus } from '../src/claude-cli.ts';
import type { ExecFn } from '../src/claude-cli.ts';

/** Node stands in for Claude Code, so no test here starts the real one. */
const run = (code: string, options: Partial<Parameters<ExecFn>[2]> = {}) =>
  execProcess(process.execPath, ['-e', code], { env: {}, timeoutMs: 10_000, ...options });

describe('execProcess', () => {
  it('gives the program only the env it got, and returns both outputs', async () => {
    await expect(run('console.log(process.env.A, process.env.PATH); console.error("err")', { env: { A: '1' } })).resolves.toEqual({
      stdout: '1 undefined\n',
      stderr: 'err\n',
      exitCode: 0,
    });
  });

  it('resolves with a non-zero exit code', async () => {
    await expect(run('process.exitCode = 3')).resolves.toMatchObject({ exitCode: 3 });
  });

  it('rejects when the binary cannot start or times out', async () => {
    for (const oauthToken of [undefined, 'plan-token']) {
      await expect(execProcess('/nonexistent/claude', [], { env: {}, timeoutMs: 1000, oauthToken })).rejects.toThrow('ENOENT');
    }
    await expect(run('setInterval(() => {}, 1000)', { timeoutMs: 100 })).rejects.toThrow('node timed out after 100 ms');
  });

  it('passes the token on a descriptor that is a socket, and not in the environment', async () => {
    const code = `const fs = require('fs');
      const fd = Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR);
      console.log(fs.fstatSync(fd).isSocket(), fs.readFileSync('/proc/self/environ', 'utf8').includes('plan-token'), JSON.stringify(fs.readFileSync(fd, 'utf8')));`;
    await expect(run(code, { oauthToken: 'plan-token' })).resolves.toMatchObject({ stdout: 'true false "plan-token\\n"\n' });
    await expect(run('console.log(Object.keys(process.env).length)')).resolves.toMatchObject({ stdout: '0\n' });
  });
});

describe('parseAuthStatus', () => {
  it('reads the JSON object, tolerating lines around it', () => {
    expect(parseAuthStatus('warning: something\n{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}\n')).toEqual({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
      apiKeySource: null,
    });
  });

  it('returns null for anything else', () => {
    for (const out of ['', 'not json', '{"loggedIn":"yes"}', '{broken}', '}{']) expect(parseAuthStatus(out)).toBeNull();
  });
});

describe('claudeAuthStatus (injected exec)', () => {
  const fakeExec = (result: Awaited<ReturnType<ExecFn>>) => vi.fn<ExecFn>(async () => result);

  it('runs `auth status --json` on the given binary with the given env', async () => {
    const exec = fakeExec({ stdout: '{"loggedIn":true,"authMethod":"oauth_token"}', stderr: '', exitCode: 0 });
    const env = { PATH: '/usr/bin' };
    const status = await claudeAuthStatus({ exec, executable: '/opt/claude', env, oauthToken: 'plan-token' });
    expect(status).toMatchObject({ loggedIn: true, authMethod: 'oauth_token' });
    expect(exec).toHaveBeenCalledWith('/opt/claude', ['auth', 'status', '--json'], { env, timeoutMs: 15_000, oauthToken: 'plan-token' });
  });

  it('accepts exit 1 with JSON (nobody logged in)', async () => {
    const exec = fakeExec({ stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '', exitCode: 1 });
    await expect(claudeAuthStatus({ exec, executable: 'claude', env: {} })).resolves.toMatchObject({ loggedIn: false, authMethod: 'none' });
  });

  it('fails with the CLI output when it is not JSON', async () => {
    const exec = fakeExec({ stdout: '', stderr: 'error: unknown command "auth"', exitCode: 2 });
    await expect(claudeAuthStatus({ exec, executable: 'claude', env: {} })).rejects.toThrow('(exit 2): error: unknown command "auth"');
  });
});
