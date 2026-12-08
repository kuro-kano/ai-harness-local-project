import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Writable } from 'node:stream';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

type Spawner = NonNullable<Options['spawnClaudeCodeProcess']>;

/** How long `exit` waits for the rest of stderr, which a process that is still running can hold open. */
const STDERR_GRACE_MS = 200;

/**
 * Starts Claude Code with the plan token on descriptor 3 instead of in its environment, where every
 * program of the same user could read it from /proc. Node makes the descriptor a socket, which cannot
 * be opened through /proc/<pid>/fd either. Claude Code reads one line from it and closes it.
 */
export function spawnWithToken(
  token: string,
  file: string,
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number },
): ChildProcessWithoutNullStreams {
  const child = spawn(file, [...args], {
    ...options,
    env: { ...options.env, CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  const channel = child.stdio[3] as Writable;
  // A process that could not start or ended early reports that itself.
  channel.on('error', () => {});
  channel.end(`${token}\n`);
  return child;
}

/**
 * The same for query(). The SDK reads stderr only from a process it started itself, so this does it,
 * and like the SDK it reports the exit after the last of stderr.
 */
export function claudeSpawner(token: string, onStderr: (data: string) => void): Spawner {
  return ({ command, args, cwd, env, signal }) => {
    const child = spawnWithToken(token, command, args, { cwd, env, signal });
    const events = new EventEmitter();
    child.stderr.setEncoding('utf8').on('data', onStderr);
    child.on('error', (error) => events.emit('error', error));
    child.once('exit', (code, exitSignal) => {
      const report = () => {
        clearTimeout(timer);
        child.stderr.off('close', report);
        events.emit('exit', code, exitSignal);
      };
      const timer = setTimeout(report, STDERR_GRACE_MS);
      if (child.stderr.closed) report();
      else child.stderr.once('close', report);
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() {
        return child.killed;
      },
      get exitCode() {
        return child.exitCode;
      },
      get signalCode() {
        return child.signalCode;
      },
      kill: (s) => child.kill(s),
      on: (event: string, listener: (...a: never[]) => void) => void events.on(event, listener as () => void),
      once: (event: string, listener: (...a: never[]) => void) => void events.once(event, listener as () => void),
      off: (event: string, listener: (...a: never[]) => void) => void events.off(event, listener as () => void),
    };
  };
}
