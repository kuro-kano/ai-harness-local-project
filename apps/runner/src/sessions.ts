import type { CanUseTool, Options, PermissionResult, PermissionUpdate, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from 'pino';
import { HARNESS_SERVER, RPC_ERROR, RpcError, commandRefusal, refusedCommand } from '@harness/shared';
import type { SessionConfig, SessionEndReason, SessionPermissionMode } from '@harness/shared';
import type { AppChannel } from './app-channel.ts';
import { AsyncQueue } from './async-queue.ts';
import { harnessTools } from './harness-tools.ts';
import { assertModeFits, buildQueryOptions } from './query-options.ts';
import { TurnTracker, isLifecycle } from './turn-tracker.ts';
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
  /** How long Claude Code may be idle without saying how a message ended. */
  endDueMs?: number;
};

type LiveSession = {
  id: string;
  /** The one that it runs on now (`setModel`). */
  model: string;
  idleTimeoutMs: number;
  input: AsyncQueue<SDKUserMessage>;
  query: Query;
  turn: TurnTracker;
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
  /**
   * The `ids` of the last message that each session took, also after its process has ended. App sends a
   * session one message at a time, so only the last one can be one that app does not know about.
   */
  readonly #taken = new Map<string, readonly string[]>();

  constructor(deps: SessionServiceDeps) {
    this.#deps = deps;
  }

  get liveIds(): string[] {
    return [...this.#sessions.keys()];
  }

  /** For app, which gives the write lock and the slots by it (DESIGN.md "Worker, คิว และ write lock"). */
  get turns(): { inTurn: string[]; unclear: string[] } {
    const sessions = [...this.#sessions.values()];
    return { inTurn: sessions.filter((s) => s.turn.inTurn).map((s) => s.id), unclear: sessions.filter((s) => s.turn.unclear).map((s) => s.id) };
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

    // It starts from the beginning, so nothing of what it took before is left.
    if (config.resume === undefined) this.#taken.delete(id);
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
      turn: new TurnTracker(
        {
          over: () => {
            channel.notify({ method: 'session.turnOver', params: { id } });
            if (!session.closing) this.#armIdleTimer(session);
          },
          unclear: (unfinished) => {
            log.warn({ session: id, unfinished }, 'Claude Code has not said that the turn is over');
            channel.notify({ method: 'session.turnUnclear', params: { id } });
          },
        },
        this.#deps.endDueMs,
      ),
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

  /**
   * `synthetic`: Claude Code tells the model that the text does not come from the user. `again`: the
   * session has taken a message with these `ids` already, so it does not get this one.
   */
  send(id: string, text: string, synthetic = false, ids: readonly string[] = []): { again?: { inTurn: boolean } } {
    const session = this.#live(id);
    // App has refused these where they were written. This is the second lock, for every text that gets here.
    const command = refusedCommand(text);
    if (command) throw new RpcError(RPC_ERROR.INVALID_PARAMS, commandRefusal('The message', command));
    const taken = this.#taken.get(id) ?? [];
    if (ids.length > 0 && ids.every((one) => taken.includes(one))) return { again: { inTurn: session.turn.inTurn } };
    this.#taken.set(id, ids);
    clearTimeout(session.idleTimer);
    session.input.push({ type: 'user', uuid: session.turn.sent(), message: { role: 'user', content: text }, parent_tool_use_id: null, ...(synthetic && { isSynthetic: true }) });
    return {};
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

  /**
   * Another model for an open session, between two turns. Claude Code asks the API for it first, and gives up by
   * itself when that does not answer (after 15 seconds). When this throws MODEL_REFUSED, the session is still on
   * the model it had.
   */
  async setModel(id: string, model: string): Promise<void> {
    const session = this.#live(id);
    try {
      await session.query.setModel(model);
    } catch (error) {
      // The process may have ended meanwhile: then the next start takes the model.
      this.#live(id);
      throw new RpcError(RPC_ERROR.MODEL_REFUSED, error instanceof Error ? error.message : String(error));
    }
    session.model = model;
    this.#deps.log.info({ session: id, model }, 'session has another model');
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
        if (!isLifecycle(message)) channel.notify({ method: 'session.event', params: { id: session.id, message } });
        if (message.type === 'result') session.resultSubtype = message.subtype;
        // After the event, so that app has read the whole turn when it hears that it is over.
        session.turn.read(message);
        if (session.turn.inTurn) clearTimeout(session.idleTimer);
      }
    } catch (error) {
      // Killing the process can surface as an error; that is what the runner asked for.
      if (!session.closing) failure = withStderr(error instanceof Error ? error.message : String(error), session.stderrTail());
    }
    clearTimeout(session.idleTimer);
    clearTimeout(session.killTimer);
    session.turn.end();
    session.input.end();
    session.ended.abort();
    // Let cancelled approvals reach app before session.ended.
    await new Promise((resolve) => setImmediate(resolve));
    this.#sessions.delete(session.id);
    const reason = failure === null ? (session.closing ?? 'exited') : 'error';
    channel.notify({ method: 'session.ended', params: { id: session.id, subtype: session.resultSubtype, reason, error: failure } });
    log[failure === null ? 'info' : 'warn']({ session: session.id, reason, error: failure }, 'session ended');
  }

  /** Between turns only. A turn without an end is the user's to stop (session.turnUnclear). */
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
