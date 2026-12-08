import { closeSync, readFileSync } from 'node:fs';

const NAMES = ['RUNNER_SECRET', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

export type Secrets = Partial<Record<(typeof NAMES)[number], string>>;

/**
 * Takes the secrets out of the environment, so that no child process inherits them. start.sh passes
 * them on a descriptor, as NAME=value lines. Without it (development) they are plain variables, which
 * stay readable in /proc/<pid>/environ: deleting a variable does not change what the kernel shows.
 */
export function takeSecrets(env: NodeJS.ProcessEnv): Secrets {
  const values: NodeJS.ProcessEnv = {};
  for (const name of NAMES) {
    values[name] = env[name];
    delete env[name];
  }
  const fd = env.RUNNER_SECRETS_FD;
  delete env.RUNNER_SECRETS_FD;
  if (fd) {
    for (const line of readAndClose(Number(fd)).split('\n')) {
      const at = line.indexOf('=');
      if (at > 0) values[line.slice(0, at)] = line.slice(at + 1);
    }
  }
  const secrets: Secrets = {};
  for (const name of NAMES) {
    const value = values[name]?.trim();
    if (value) secrets[name] = value;
  }
  return secrets;
}

function readAndClose(fd: number): string {
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
