import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecFn } from '../src/claude-cli.ts';

// Never start the real claude binary (or anything else): every child_process entry
// point is a mock, and only execFile is given behaviour per test.
vi.mock('node:child_process', () => {
  const refuse = () => {
    throw new Error('tests must not spawn processes');
  };
  return { execFile: vi.fn(), spawn: vi.fn(refuse), exec: vi.fn(refuse), fork: vi.fn(refuse), execFileSync: vi.fn(refuse), spawnSync: vi.fn(refuse) };
});

const childProcess = await import('node:child_process');
const { claudeAuthStatus, execProcess, parseAuthStatus } = await import('../src/claude-cli.ts');

type Callback = (error: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string, stderr: string) => void;
const execFileMock = vi.mocked(childProcess.execFile) as unknown as ReturnType<typeof vi.fn>;

function answer(error: (Error & { code?: unknown; killed?: boolean }) | null, stdout = '', stderr = '') {
  execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: Callback) => {
    queueMicrotask(() => cb(error, stdout, stderr));
    return {} as never;
  });
}

const errorWith = (props: { code?: unknown; killed?: boolean }) => Object.assign(new Error('failed'), props);

beforeEach(() => {
  execFileMock.mockReset();
});

describe('execProcess (child_process mocked)', () => {
  it('passes the file, args, env and timeout to execFile', async () => {
    answer(null, 'out', '');
    const env = { CLAUDE_CONFIG_DIR: '/sessions' };
    await expect(execProcess('/bin/claude', ['auth', 'status'], { env, timeoutMs: 1234 })).resolves.toEqual({
      stdout: 'out',
      stderr: '',
      exitCode: 0,
    });
    const [file, args, opts] = execFileMock.mock.calls[0] as [string, string[], { env: unknown; timeout: number }];
    expect(file).toBe('/bin/claude');
    expect(args).toEqual(['auth', 'status']);
    expect(opts).toMatchObject({ env, timeout: 1234 });
  });

  it('resolves with a non-zero exit code', async () => {
    answer(errorWith({ code: 1 }), '{"loggedIn":false}', '');
    await expect(execProcess('claude', [], { env: {}, timeoutMs: 10 })).resolves.toMatchObject({ exitCode: 1 });
  });

  it('rejects when the binary cannot start or times out', async () => {
    answer(errorWith({ code: 'ENOENT' }));
    await expect(execProcess('claude', [], { env: {}, timeoutMs: 10 })).rejects.toThrow('failed');
    answer(errorWith({ killed: true, code: null }));
    await expect(execProcess('/x/claude', [], { env: {}, timeoutMs: 10 })).rejects.toThrow('claude timed out after 10 ms');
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
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'x' };
    const status = await claudeAuthStatus({ exec, executable: '/opt/claude', env });
    expect(status).toMatchObject({ loggedIn: true, authMethod: 'oauth_token' });
    expect(exec).toHaveBeenCalledWith('/opt/claude', ['auth', 'status', '--json'], { env, timeoutMs: 15_000 });
    expect(execFileMock).not.toHaveBeenCalled();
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
