import { describe, expect, it } from 'vitest';
import { commandRefusal, refusedCommand } from '../src/index.ts';

describe('refusedCommand', () => {
  it.each([
    ['/model', '/model'],
    ['/model haiku', '/model'],
    ['/model\nhaiku', '/model'],
    [' \n/model haiku', '/model'],
    ['/MODEL haiku', '/model'],
    ['/effort low', '/effort'],
    ['/fast on', '/fast'],
    ['/config model=haiku', '/config'],
    ['/settings model=haiku', '/settings'],
    ['/team-onboarding', '/team-onboarding'],
    ['/heapdump', '/heapdump'],
    ['\n/HeapDump now', '/heapdump'],
    ['/code-review high', '/code-review'],
    ['/code-review\thigh src/', '/code-review'],
    ['/review HIGH src/', '/review'],
    ['/review\nultra', '/review'],
    ['/code-review --comment max', '/code-review'],
    ['/code-review --max-findings 5 max', '/code-review'],
    ['/code-review --max-findings high', '/code-review'],
  ])('%j begins with %s', (text, command) => {
    expect(refusedCommand(text)).toBe(command);
  });

  it.each([
    // Other commands stay as they are.
    '/compact',
    '/compact keep the plan',
    '/clear',
    '/goal the model works',
    '/code-review',
    '/review --fix',
    // Claude Code takes these for what to review.
    '/code-review src/ high',
    '/code-review 12 max',
    '/review high,',
    '/code-review --max-findings 5 src/ max',
    // Only a mention.
    'Please use /model haiku',
    'What does /effort do?',
    'Never run /heapdump here',
    'First line\n/model haiku',
    // No command.
    '/modelx',
    '/models',
    '/model/x',
    '/model.',
    '/ model',
    '// model',
    '/usr/bin/model',
    'model haiku',
    '/',
    '',
  ])('%j may go out', (text) => {
    expect(refusedCommand(text)).toBeNull();
  });

  it('takes no time for a long message', () => {
    const from = performance.now();
    for (const text of [`/x${' a'.repeat(50_000)}`, `${' '.repeat(100_000)}x`, `/code-review ${'--x '.repeat(25_000)}`]) expect(refusedCommand(text)).toBeNull();
    expect(performance.now() - from).toBeLessThan(1000);
  });

  it('says which command it is, and what to do', () => {
    expect(commandRefusal('The brief', '/model')).toBe(
      'The brief begins with /model, a command of Claude Code that can change the model, the effort, the speed or what a session costs, so it is not sent. Begin with other words.',
    );
    expect(commandRefusal('The message', '/heapdump')).toBe(
      'The message begins with /heapdump, a command of Claude Code that writes its memory to a file, with the whole conversation and the credentials, so it is not sent. Begin with other words.',
    );
  });
});
