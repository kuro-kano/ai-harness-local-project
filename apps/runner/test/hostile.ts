import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * A workspace as a hostile agent could leave it: its `.git/config`, its `.gitattributes` and a
 * repository inside it name programs for git to run. Each program only leaves a marker file.
 *
 * `control()` is the other half of every "no marker" test: plain git, run on this same workspace, does
 * start each of them. Without it a setting that git ignores would look like one that is blocked.
 */
export function hostileWorkspace(root: string, dir: string) {
  const markers = path.join(root, 'markers');
  const programs = path.join(root, 'programs');
  for (const folder of [markers, programs, dir]) mkdirSync(folder, { recursive: true });

  const program = (name: string, body = '') => {
    const file = path.join(programs, name);
    writeFileSync(file, `#!/bin/sh\necho ran > '${path.join(markers, name)}'\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const put = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  };
  /** What anybody would run in there, only without the settings of this machine. */
  const git = (args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) =>
    spawnSync('git', args, {
      cwd: options.cwd ?? dir,
      env: { PATH: process.env.PATH, HOME: path.join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...options.env },
      encoding: 'utf8',
    });
  const must = (args: string[], cwd = dir) => {
    const result = git(args, { cwd });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  };
  const commit = (cwd: string) => {
    must(['add', '.'], cwd);
    must(['-c', 'user.name=x', '-c', 'user.email=x@localhost', 'commit', '--quiet', '-m', 'x'], cwd);
  };

  // A repository inside the workspace, with its own config.
  const nested = path.join(dir, 'nested');
  put('nested/n.txt', 'one\n');
  must(['init', '--quiet', nested], root);
  commit(nested);
  put('nested/.gitattributes', '*.txt filter=evil\n');
  must(['config', 'core.fsmonitor', program('nested-fsmonitor')], nested);
  must(['config', 'filter.evil.clean', program('nested-clean', 'cat')], nested);
  // The same length, so that git has to read it.
  put('nested/n.txt', 'two\n');

  put('kept.txt', 'kept\n');
  put('removed.txt', 'removed\n');
  put('filtered.evil', 'one\n');
  put('shown.conv', 'one\n');
  must(['init', '--quiet', dir], root);
  put('.git/info/exclude', 'nested/\n');
  commit(dir);
  put('.gitattributes', '*.evil filter=evil\n*.conv diff=evil\n');
  const hooks = path.join(root, 'hooks');
  mkdirSync(hooks);
  for (const name of ['post-index-change', 'reference-transaction', 'post-checkout', 'pre-commit']) {
    writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ran > '${path.join(markers, 'hook')}'\n`, { mode: 0o755 });
  }
  const settings: Record<string, string> = {
    'core.fsmonitor': program('fsmonitor'),
    'core.hooksPath': hooks,
    'filter.evil.clean': program('clean', 'cat'),
    'filter.evil.smudge': program('smudge', 'cat'),
    'diff.external': program('external-diff'),
    'diff.evil.textconv': program('textconv', 'cat "$1"'),
    'remote.origin.url': `file://${root}`,
    'remote.origin.promisor': 'true',
    'remote.origin.uploadpack': program('fetch', 'exit 1'),
  };
  for (const [name, value] of Object.entries(settings)) must(['config', name, value]);

  const ran = () => readdirSync(markers).sort();
  const clear = () => {
    for (const name of ran()) rmSync(path.join(markers, name));
  };
  const envProgram = program('env-external-diff');
  clear();

  /** Runs plain git on the workspace, setting by setting, and returns the programs it started. */
  const control = (): string[] => {
    const started = new Set<string>();
    const starts = (marker: string, run: () => unknown) => {
      clear();
      run();
      if (existsSync(path.join(markers, marker))) started.add(marker);
    };
    starts('fsmonitor', () => git(['status']));
    starts('hook', () => git(['add', 'kept.txt', '.gitattributes']));
    put('filtered.evil', 'two\n');
    starts('clean', () => git(['add', 'filtered.evil']));
    rmSync(path.join(dir, 'filtered.evil'));
    starts('smudge', () => git(['checkout', '--', 'filtered.evil']));
    put('shown.conv', 'two\n');
    starts('external-diff', () => git(['diff']));
    starts('textconv', () => git(['diff', '--no-ext-diff']));
    starts('env-external-diff', () => git(['diff'], { env: { GIT_EXTERNAL_DIFF: envProgram } }));
    starts('fetch', () => git(['cat-file', '-p', '1234567890123456789012345678901234567890']));
    starts('nested-fsmonitor', () => git(['status'], { cwd: nested }));
    put('nested/n.txt', 'six\n');
    starts('nested-clean', () => git(['status'], { cwd: nested }));
    clear();
    return [...started].sort();
  };

  return { put, git, control, ran, clear, envProgram };
}

/** Every program of the workspace, as `control()` returns them. */
export const HOSTILE_PROGRAMS = ['clean', 'env-external-diff', 'external-diff', 'fetch', 'fsmonitor', 'hook', 'nested-clean', 'nested-fsmonitor', 'smudge', 'textconv'];

/** An invalid line: any git that reads the config stops with "bad config line". */
export const breakConfig = (dir: string) => writeFileSync(path.join(dir, '.git', 'config'), '[core\nbroken\n');
