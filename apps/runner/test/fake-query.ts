import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionConfig } from '@harness/shared';
import { AsyncQueue } from '../src/async-queue.ts';
import type { QueryFn } from '../src/sessions.ts';

export const sessionConfig = (overrides: Partial<SessionConfig> = {}): SessionConfig => ({
  sessionId: 's1',
  auth: 'plan',
  model: 'claude-sonnet-5-5',
  tools: [],
  allowedTools: [],
  disallowedTools: [],
  permissionMode: 'default',
  cwd: '/workspaces/demo',
  systemPrompt: 'You are a test.',
  mcpServers: {},
  env: {},
  idleTimeoutMs: 60_000,
  ...overrides,
});

export type FakeQuery = {
  options: Options;
  /** Texts the "CLI" read from its input. */
  received: string[];
  /** Those of them that came with `isSynthetic`. */
  synthetic: string[];
  /** The ids of all of them. */
  ids: string[];
  emit: (message: Record<string, unknown>) => void;
  /** Ends the process: cleanly, or with an error. */
  exit: (error?: Error) => void;
  interrupts: number;
  /** Asked for with setPermissionMode. */
  modes: string[];
  /** Asked for with setModel. */
  models: (string | undefined)[];
  closed: boolean;
  inputEnded: boolean;
};

export const lifecycle = (id: string, state: string) => ({ type: 'command_lifecycle', command_uuid: id, state });
export const sessionState = (state: 'running' | 'idle') => ({ type: 'system', subtype: 'session_state_changed', state });

/** A query() whose messages the test writes. Like the CLI, it exits when its input ends. */
export function fakeQuery(
  behaviour: {
    ignoreInputEnd?: boolean;
    setMode?: (mode: string, fake: FakeQuery) => { mode: string } | undefined;
    /** Throw to refuse. */
    setModel?: (model: string | undefined, fake: FakeQuery) => void | Promise<void>;
  } = {},
) {
  const queries: FakeQuery[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const out = new AsyncQueue<SDKMessage>();
    let failure: Error | undefined;
    const fake: FakeQuery = {
      options,
      received: [],
      synthetic: [],
      ids: [],
      emit: (message) => void out.push(message as unknown as SDKMessage),
      exit: (error) => {
        failure = error;
        out.end();
      },
      interrupts: 0,
      modes: [],
      models: [],
      closed: false,
      inputEnded: false,
    };
    queries.push(fake);
    void (async () => {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        fake.received.push(m.message.content as string);
        fake.ids.push(m.uuid!);
        if (m.isSynthetic) fake.synthetic.push(m.message.content as string);
      }
      fake.inputEnded = true;
      if (!behaviour.ignoreInputEnd) out.end();
    })();
    const messages = (async function* () {
      yield* out;
      if (failure) throw failure;
    })();
    return Object.assign(messages, {
      interrupt: async () => void fake.interrupts++,
      setPermissionMode: async (mode: string) => {
        fake.modes.push(mode);
        return behaviour.setMode ? behaviour.setMode(mode, fake) : { mode };
      },
      setModel: async (model?: string) => {
        fake.models.push(model);
        await behaviour.setModel?.(model, fake);
      },
      close: () => {
        fake.closed = true;
        out.end();
      },
    }) as unknown as Query;
  };
  return { query, queries };
}
