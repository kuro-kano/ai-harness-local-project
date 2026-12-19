import type { CanUseTool, Options, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'pino';
import { HARNESS_SERVER, RPC_ERROR, RpcError } from '@harness/shared';
import type { SessionConfig, SessionEndReason, SessionPermissionMode } from '@harness/shared';
import type { AppChannel } from './app-channel.ts';
import { AsyncQueue } from './async-queue.ts';
import { harnessTools } from './harness-tools.ts';
import { assertModeFits, buildQueryOptions } from './query-options.ts';
import { assertWorkspaceDir } from './workspace.ts';

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

export type SessionServiceDeps = {
  query: QueryFn;
  channel: AppChannel;
  workspacesDir: string;
  /** Holds one folder per session. */
  sessionsDir: string;
  /** Resolved lazily so a missing binary fails the start, not the runner. */
  claudeExecutable: () => string;
  env: NodeJS.ProcessEnv;
  /** The plan token, for plan sessions only. */
  oauthToken?: string;
  log: Logger;
  /** How long Claude Code may take to exit after its input closed. */
  exitGraceMs?: number;
};

type LiveSession = {
  id: string;
  model: string;
  idleTimeoutMs: number;
  input: AsyncQueue<SDKUserMessage>;
  query: Query;
  /** Aborted when the session ends, so no approval outlives its process. */
  ended: AbortController;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  killTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set once the runner closes the session; it takes no more messages. */
  closing: SessionEndReason | null;
  resultSubtype: string | null;
  /** The end of what Claude Code wrote to stderr. */
  stderrTail: () => string;
  done: Promise<void>;
};

const STDERR_TAIL = 2000;

/** One query() per session in streaming-input mode (DESIGN.md "runner ↔ app"). */
export class SessionService {
  readonly #deps: SessionServiceDeps;
  readonly #sessions = new Map<string, LiveSession>();

  constructor(deps: SessionServiceDeps) {
    this.#deps = deps;
  }

  get liveIds(): string[] {
    return [...this.#sessions.keys()];
  }

  /** Opens a session. It waits for its first message, which app sends with session.send. */
  async start(config: SessionConfig): Promise<void> {
    const { channel, env, log, oauthToken, sessionsDir, workspacesDir } = this.#deps;
    const id = config.sessionId;
    await assertWorkspaceDir(workspacesDir, config.cwd);
    // A process that is still closing would share the transcript with the new one.
    for (let previous = this.#sessions.get(id); previous; previous = this.#sessions.get(id)) {
      if (!previous.closing) throw new RpcError(RPC_ERROR.INVALID_PARAMS, `Session ${id} is already open`);
      await previous.done;
    }

    const input = new AsyncQueue<SDKUserMessage>();
    const ended = new AbortController();
    const harness = config.harness && harnessTools(config.harness, (call, signal) => channel.harnessCall({ id, ...call }, AbortSignal.any([signal, ended.signal])));
    const canUseTool: CanUseTool = async (toolName, toolInput, o) => {
      const verdict = harness?.verdict(toolName, o.mcpServer);
      if (verdict === 'allow') return { behavior: 'allow', updatedInput: toolInput };
      const answer = await channel.requestPermission(
        {
          id,
          toolName,
          input: toolInput,
          toolUseId: o.toolUseID,
          suggestions: o.suggestions,
          title: o.title,
          description: o.description,
          decisionReason: o.decisionReason,
          blockedPath: o.blockedPath,
          // The rule is there already and changes nothing in plan mode, so "always" would be an empty promise.
          suppressAlwaysAllowRule: verdict === 'card' || o.suppressAlwaysAllowRule,
          defaultToNo: o.defaultToNo,
        },
        AbortSignal.any([o.signal, ended.signal]),
      );
      return toSdkResult(answer, toolInput);
    };
    let stderrTail = '';
    const stderr = (data: string) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL);
      log.debug({ session: id, stderr: data.trimEnd() }, 'claude stderr');
    };
    const options = buildQueryOptions(config, { env, sessionsDir, executable: this.#deps.claudeExecutable(), oauthToken, stderr });
    const query = this.#deps.query({
      prompt: input,
      options: {
        ...options,
        ...(harness && {
          mcpServers: { ...options.mcpServers, [HARNESS_SERVER]: harness.server },
          hooks: { ...options.hooks, PreToolUse: [...(options.hooks?.PreToolUse ?? []), { hooks: [harness.noteMode] }] },
        }),
        canUseTool,
      },
    });
    const session: LiveSession = {
      id,
      model: config.model,
      idleTimeoutMs: config.idleTimeoutMs,
      input,
      query,
      ended,
      idleTimer: undefined,
      killTimer: undefined,
      closing: null,
      resultSubtype: null,
      stderrTail: () => stderrTail.trim(),
      done: Promise.resolve(),
    };
    this.#sessions.set(id, session);
    this.#armIdleTimer(session);
    session.done = this.#run(session);
    log.info({ session: id, auth: config.auth, model: config.model, resumed: config.resume !== undefined }, 'session started');
  }

  /** `synthetic`: Claude Code tells the model that the text does not come from the user. */
  send(id: string, text: string, synthetic = false): void {
    const session = this.#live(id);
    clearTimeout(session.idleTimer);
    session.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, ...(synthetic && { isSynthetic: true }) });
  }

  async interrupt(id: string): Promise<void> {
    await this.#live(id).query.interrupt();
  }

  /**
   * Changes how the session asks, also in the middle of a turn; the next call already follows it. A
   * call that waits for an answer keeps waiting. Resolves with the mode now in effect, which the SDK
   * says is not always the one asked for.
   */
  async setPermissionMode(id: string, mode: SessionPermissionMode): Promise<string | null> {
    const session = this.#live(id);
    assertModeFits(mode, session.model);
    try {
      return (await session.query.setPermissionMode(mode))?.mode ?? null;
    } catch (error) {
      // The process may have ended meanwhile: then the next start takes the mode.
      this.#live(id);
      throw new RpcError(RPC_ERROR.MODE_REFUSED, error instanceof Error ? error.message : String(error));
    }
  }

  /** Stops the session now, whatever it is doing. Its transcript stays for a resume. */
  async close(id: string): Promise<void> {
    const session = this.#live(id);
    this.#kill(session, 'closed');
    await session.done;
  }

  /** For shutdown: ends every process. */
  async closeAll(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    for (const session of sessions) this.#kill(session, 'closed');
    await Promise.all(sessions.map((s) => s.done));
  }

  #live(id: string): LiveSession {
    const session = this.#sessions.get(id);
    if (!session || session.closing) throw new RpcError(RPC_ERROR.SESSION_NOT_LIVE, `Session ${id} is not open`);
    return session;
  }

  async #run(session: LiveSession): Promise<void> {
    const { channel, log } = this.#deps;
    let failure: string | null = null;
    try {
      for await (const message of session.query) {
        channel.notify({ method: 'session.event', params: { id: session.id, message } });
        if (message.type === 'result') {
          session.resultSubtype = message.subtype;
          if (!session.closing) this.#armIdleTimer(session);
        } else if (isTurnActivity(message)) {
          // A queued message started another turn, which ends with its own result.
          clearTimeout(session.idleTimer);
        }
      }
    } catch (error) {
      // Killing the process can surface as an error; that is what the runner asked for.
      if (!session.closing) failure = withStderr(error instanceof Error ? error.message : String(error), session.stderrTail());
    }
    clearTimeout(session.idleTimer);
    clearTimeout(session.killTimer);
    session.input.end();
    session.ended.abort();
    // Let cancelled approvals reach app before session.ended.
    await new Promise((resolve) => setImmediate(resolve));
    this.#sessions.delete(session.id);
    const reason = failure === null ? (session.closing ?? 'exited') : 'error';
    channel.notify({ method: 'session.ended', params: { id: session.id, subtype: session.resultSubtype, reason, error: failure } });
    log[failure === null ? 'info' : 'warn']({ session: session.id, reason, error: failure }, 'session ended');
  }

  #armIdleTimer(session: LiveSession): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      session.closing = 'idle_timeout';
      session.input.end();
      session.killTimer = setTimeout(() => session.query.close(), this.#deps.exitGraceMs ?? 10_000);
    }, session.idleTimeoutMs);
  }

  #kill(session: LiveSession, reason: SessionEndReason): void {
    session.closing ??= reason;
    clearTimeout(session.idleTimer);
    session.input.end();
    session.query.close();
  }
}

/** The SDK adds this itself, but only for a process that it started (see claudeSpawner). */
function withStderr(message: string, tail: string): string {
  const exited = /^Claude Code process (exited|terminated)/.test(message) && !message.includes('stderr: ');
  return exited && tail ? `${message}. stderr: ${tail}` : message;
}

function isTurnActivity(message: SDKMessage): boolean {
  return (
    message.type === 'assistant' ||
    message.type === 'user' ||
    message.type === 'stream_event' ||
    (message.type === 'system' && message.subtype === 'init')
  );
}

type AppAnswer = Awaited<ReturnType<AppChannel['requestPermission']>>;

/** Rules apply to the running session only, whatever destination the SDK suggested: no settings file is written. */
function toSdkResult(answer: AppAnswer, input: Record<string, unknown>): PermissionResult {
  if (answer.behavior === 'deny') return answer;
  return {
    behavior: 'allow',
    updatedInput: answer.updatedInput ?? input,
    ...(answer.updatedPermissions && {
      updatedPermissions: answer.updatedPermissions.map((update) => ({ ...(update as PermissionUpdate), destination: 'session' as const })),
    }),
  };
}
