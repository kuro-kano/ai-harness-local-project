import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { takeSecrets } from '../src/secrets.ts';

let dir: string;
beforeAll(() => void (dir = mkdtempSync(path.join(tmpdir(), 'harness-secrets-'))));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('takeSecrets', () => {
  it('reads the descriptor, closes it and leaves nothing in the environment', () => {
    const file = path.join(dir, 'secrets');
    writeFileSync(file, 'RUNNER_SECRET=a=b\nCLAUDE_CODE_OAUTH_TOKEN=token \nOTHER=x\n');
    const fd = openSync(file, 'r');
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', RUNNER_SECRETS_FD: String(fd), RUNNER_SECRET: 'old' };
    expect(takeSecrets(env)).toEqual({ RUNNER_SECRET: 'a=b', CLAUDE_CODE_OAUTH_TOKEN: 'token' });
    expect(env).toEqual({ PATH: '/usr/bin' });
    expect(() => fstatSync(fd)).toThrow('EBADF');
    expect(() => closeSync(fd)).toThrow('EBADF');
  });

  it('takes plain variables without start.sh, and treats an empty value as missing', () => {
    const env: NodeJS.ProcessEnv = { RUNNER_SECRET: 'secret', CLAUDE_CODE_OAUTH_TOKEN: '' };
    expect(takeSecrets(env)).toEqual({ RUNNER_SECRET: 'secret' });
    expect(env).toEqual({});
  });
});

describe('start.sh', () => {
  const start = (env: NodeJS.ProcessEnv) => {
    const script = path.join(dir, 'print.cjs');
    writeFileSync(
      script,
      `const fs = require('fs');
       const environ = fs.readFileSync('/proc/self/environ', 'utf8').split('\\0').filter(Boolean).map((v) => v.split('=')[0]);
       const core = /^Max core file size +(\\S+) +(\\S+)/m.exec(fs.readFileSync('/proc/self/limits', 'utf8')).slice(1);
       console.log(JSON.stringify({ environ, core, flags: process.execArgv, secrets: fs.readFileSync(Number(process.env.RUNNER_SECRETS_FD), 'utf8') }));`,
    );
    const startSh = fileURLToPath(new URL('../start.sh', import.meta.url));
    return JSON.parse(execFileSync('sh', [startSh, script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' })) as Record<string, unknown>;
  };

  it('moves the secrets to the descriptor as they are, and turns off core dumps and the debugger signal', () => {
    const odd = 'a$HOME`id`\\n"\'=b';
    const result = start({ RUNNER_SECRET: odd, CLAUDE_CODE_OAUTH_TOKEN: 'token', KEPT: '1' });
    expect(result).toMatchObject({
      core: ['0', '0'],
      flags: ['--disable-sigusr1'],
      secrets: `RUNNER_SECRET=${odd}\nCLAUDE_CODE_OAUTH_TOKEN=token\n`,
    });
    expect(result.environ).toEqual(expect.arrayContaining(['KEPT', 'RUNNER_SECRETS_FD']));
    expect(result.environ).not.toEqual(expect.arrayContaining(['RUNNER_SECRET']));
    expect(result.environ).not.toEqual(expect.arrayContaining(['CLAUDE_CODE_OAUTH_TOKEN']));
  });

  it('starts without the plan token (api_key mode)', () => {
    expect(start({ RUNNER_SECRET: 'secret' }).secrets).toBe('RUNNER_SECRET=secret\nCLAUDE_CODE_OAUTH_TOKEN=\n');
  });
});
