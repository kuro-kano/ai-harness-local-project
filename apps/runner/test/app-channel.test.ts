import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { JsonRpcPeer, appApi, runnerApi } from '@harness/shared';
import { AppChannel } from '../src/app-channel.ts';
import type { RunnerPeer } from '../src/connection.ts';

const log = pino({ level: 'silent' });
const NO_TURNS = { inTurn: [], unclear: [] };

function peer(options: { failAfter?: number } = {}) {
  const sent: string[] = [];
  const p: RunnerPeer = new JsonRpcPeer({
    local: runnerApi,
    remote: appApi,
    send: (text) => {
      if (sent.length >= (options.failAfter ?? Infinity)) throw new Error('socket closed');
      const { method, params } = JSON.parse(text) as { method: string; params: { id: string; message?: { n?: number }; inTurn?: string[] } };
      sent.push(`${method} ${params.message?.n ?? params.inTurn?.join() ?? params.id}`);
    },
  });
  return { p, sent };
}

const event = (n: number, type = 'assistant', size = 0) =>
  ({ method: 'session.event', params: { id: 's1', message: { type, n, pad: 'x'.repeat(size) } } }) as const;
const ended = (id: string) => ({ method: 'session.ended', params: { id, subtype: null, reason: 'exited', error: null } }) as const;

describe('AppChannel buffer', () => {
  it('keeps notifications while app is away and sends them in order', () => {
    const channel = new AppChannel({ log });
    channel.notify(event(1));
    channel.notify(event(2, 'stream_event'));
    channel.notify({ method: 'session.turnOver', params: { id: 's2' } });
    channel.notify(ended('s1'));
    expect(channel.unreportedEndedIds).toEqual(['s1']);
    const { p, sent } = peer();
    channel.attach(p, { inTurn: ['s3', 's4'], unclear: [] });
    channel.notify(event(3));
    // Who is in a turn now comes behind everything that happened meanwhile.
    expect(sent).toEqual(['session.event 1', 'session.event 2', 'session.turnOver s2', 'session.ended s1', 'runner.turns s3,s4', 'session.event 3']);
    expect(channel.unreportedEndedIds).toEqual([]);
  });

  it('keeps what a closing socket did not take, still in order', () => {
    const channel = new AppChannel({ log });
    [1, 2, 3].forEach((n) => channel.notify(event(n)));
    const first = peer({ failAfter: 1 });
    channel.attach(first.p, NO_TURNS);
    channel.notify(event(4));
    const second = peer();
    channel.attach(second.p, NO_TURNS);
    expect([first.sent, second.sent]).toEqual([['session.event 1'], ['session.event 2', 'session.event 3', 'session.event 4', 'runner.turns ']]);
  });

  it('drops stream_events first when it is full', () => {
    const channel = new AppChannel({ log, maxBufferBytes: 5000 });
    channel.notify(event(1, 'assistant', 1000));
    channel.notify(event(2, 'stream_event', 1500));
    channel.notify(event(3, 'stream_event', 1500));
    channel.notify(event(4, 'assistant', 1500));
    const { p, sent } = peer();
    channel.attach(p, NO_TURNS);
    expect(sent).toEqual(['session.event 1', 'session.event 4', 'runner.turns ']);
  });

  it('then drops the oldest events, and never the end of a session', () => {
    const channel = new AppChannel({ log, maxBufferBytes: 5000 });
    channel.notify(ended('s0'));
    for (let n = 1; n <= 10; n++) channel.notify(event(n, 'assistant', 1400));
    channel.notify(ended('s1'));
    const { p, sent } = peer();
    channel.attach(p, NO_TURNS);
    expect(sent).toEqual(['session.ended s0', 'session.event 8', 'session.event 9', 'session.event 10', 'session.ended s1', 'runner.turns ']);
  });
});
