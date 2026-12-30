import { describe, expect, it } from 'vitest';
import { nextTurns } from '../src/sessions/queue.ts';
import type { Hold, QueueState, Waiting } from '../src/sessions/queue.ts';

/** The rules of the queue (DESIGN.md "Worker, คิว และ write lock") as a table. */

const worker = (id: string, more: Partial<Waiting> = {}): Waiting => ({ id, role: 'worker', workspaceId: 'demo', writes: false, model: null, local: false, isNew: true, waitsFor: [], since: 0, ...more });
const main = (id: string, more: Partial<Waiting> = {}): Waiting => worker(id, { role: 'main', isNew: false, ...more });
const FREE: QueueState = { ready: true, inTurn: new Set(), slots: 3, locked: new Set(), holdNewWorkers: false, ollamaAnswers: true };
const writes = { writes: true };

type Case = [what: string, waiting: Waiting[], state: Partial<QueueState>, expected: Record<string, Hold | null>];
const CASES: Case[] = [
  ['nothing waits', [], {}, {}],
  ['nothing is in the way', [worker('a'), worker('b', writes)], {}, { a: null, b: null }],

  ['the runner is away, or has not said who is in a turn', [main('m'), worker('a')], { ready: false }, { m: 'runner', a: 'runner' }],

  ['its model may not run: main too, and nobody behind it waits for it', [main('m', { model: 'fable_off' }), worker('a', { model: 'fable_share', waitsFor: ['w1'] }), worker('b')], {}, { m: 'fable_off', a: 'fable_share', b: null }],

  ['a report that it depends on is missing', [worker('a', { waitsFor: ['w1'] }), worker('b')], {}, { a: 'depends_on', b: null }],

  ['every slot is taken', [worker('a')], { inTurn: new Set(['x', 'y', 'z']) }, { a: 'slot' }],
  ['one slot is left', [worker('a', { since: 1 }), worker('b', { since: 2 })], { inTurn: new Set(['x', 'y']) }, { a: null, b: 'slot' }],
  ['main waits for no slot', [main('m')], { inTurn: new Set(['x', 'y', 'z']) }, { m: null }],
  ['main takes one all the same', [main('m'), worker('a')], { inTurn: new Set(['x', 'y']) }, { m: null, a: 'slot' }],
  ['a worker with a follow-up waits for a slot too', [worker('a', { isNew: false })], { slots: 1, inTurn: new Set(['x']) }, { a: 'slot' }],

  ['somebody writes in the workspace', [worker('a', writes), main('m', writes)], { locked: new Set(['demo']) }, { a: 'lock', m: 'lock' }],
  ['reading needs no lock', [worker('a'), main('m')], { locked: new Set(['demo']) }, { a: null, m: null }],
  ['another workspace has its own lock', [worker('a', { ...writes, workspaceId: 'other' })], { locked: new Set(['demo']) }, { a: null }],
  ['one writer at a time', [worker('a', { ...writes, since: 1 }), worker('b', { ...writes, since: 2 })], {}, { a: null, b: 'lock' }],
  ['a worker that cannot have the lock leaves its slot to the next', [worker('a', { ...writes, since: 1 }), worker('b', { since: 2 })], { slots: 1, locked: new Set(['demo']) }, { a: 'lock', b: null }],
  ['a worker without a slot leaves the lock to main', [worker('a', { ...writes, since: 1 }), main('m', { ...writes, since: 2 })], { slots: 0 }, { a: 'slot', m: null }],

  ['main goes first, then whoever waits longest', [worker('b', { ...writes, since: 2 }), worker('a', { ...writes, since: 1 }), main('m', { ...writes, since: 3 })], {}, { m: null, a: 'lock', b: 'lock' }],
  ['the same time: the older session', [worker('b', writes), worker('a', writes)], {}, { a: null, b: 'lock' }],

  ['the 5-hour window is nearly full: only new workers wait', [worker('a'), worker('b', { isNew: false }), main('m')], { holdNewWorkers: true }, { a: 'limit', b: null, m: null }],
  ['a worker on Ollama does not use that window', [worker('a', { local: true })], { holdNewWorkers: true }, { a: null }],
  ['but it counts toward the slots', [worker('a', { local: true, since: 1 }), worker('b', { local: true, since: 2 })], { holdNewWorkers: true, slots: 1 }, { a: null, b: 'slot' }],
  ['and it takes the write lock', [worker('a', { ...writes, local: true, since: 1 }), worker('b', { ...writes, local: true, since: 2 })], { holdNewWorkers: true }, { a: null, b: 'lock' }],
  ['Ollama is down: only workers on it wait', [worker('a', { local: true }), worker('b'), main('m', { local: true })], { ollamaAnswers: false }, { a: 'ollama', b: null, m: null }],
  ['its own last turn is not over', [main('m'), worker('a', { isNew: false })], { inTurn: new Set(['m', 'a']) }, { m: 'own_turn', a: 'own_turn' }],
];

describe('nextTurns', () => {
  it.each(CASES)('%s', (_, waiting, state, expected) => {
    const result = nextTurns(waiting, { ...FREE, ...state });
    expect(Object.fromEntries(result)).toEqual(expected);
  });

  it('changes nothing that it was given', () => {
    const state: QueueState = { ...FREE, inTurn: new Set(), locked: new Set() };
    nextTurns([worker('a', writes)], state);
    expect([state.inTurn.size, state.locked.size]).toEqual([0, 0]);
  });
});
