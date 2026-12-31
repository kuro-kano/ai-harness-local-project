import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import { agentState, canRunAs } from '@harness/shared';
import type { AgentDefinition, AgentDetail, AgentDto, AgentFrontmatter, AgentIssue, SessionRole, ValidateAgentResponse } from '@harness/shared';
import { HttpError } from '../http-error.ts';
import type { McpService } from '../services/mcp.ts';
import type { ModelCatalog } from '../services/model-catalog.ts';
import { parseAgent } from './parse.ts';
import type { ParsedAgent } from './parse.ts';
import { FolderWatcher } from './watcher.ts';

const FILE = 'AGENT.md';

type LoadedAgent = { content: string; parsed: ParsedAgent };

export type AgentsServiceDeps = {
  dir: string;
  models: Pick<ModelCatalog, 'problem'>;
  mcp: Pick<McpService, 'load'>;
  log: Logger;
  /** After every read of the folder. */
  onReload?: () => void;
};

/**
 * The agents in agents/<name>/AGENT.md, kept in memory and read again when the folder changes.
 * Only new sessions look here: running and resumed ones use their snapshot (sessions.config_json).
 */
export class AgentsService {
  readonly #deps: AgentsServiceDeps;
  #agents = new Map<string, LoadedAgent>();
  #watcher: FolderWatcher | null = null;

  constructor(deps: AgentsServiceDeps) {
    this.#deps = deps;
    this.reload();
  }

  watch(): void {
    this.#watcher ??= new FolderWatcher(this.#deps.dir, () => this.reload(), { log: this.#deps.log });
  }

  close(): void {
    this.#watcher?.close();
  }

  /** Reads the whole folder. A broken file only affects its own agent. */
  reload(): void {
    const agents = new Map<string, LoadedAgent>();
    for (const name of this.#folders()) {
      try {
        const content = readFileSync(path.join(this.#deps.dir, name, FILE), 'utf8');
        agents.set(name, { content, parsed: parseAgent(name, content) });
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // Not an agent: a plain file, or a folder without AGENT.md.
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        const errors: AgentIssue[] = [{ severity: 'error', message: `Cannot read ${FILE}: ${code ?? String(error)}`, line: null }];
        agents.set(name, { content: '', parsed: { readable: false, frontmatter: null, body: '', errors, lineOf: () => null } });
      }
    }
    this.#agents = agents;
    const broken = [...agents].filter(([, a]) => a.parsed.errors.length > 0).map(([name]) => name);
    this.#deps.log.info({ agents: agents.size, ...(broken.length > 0 && { broken }) }, 'loaded agents');
    this.#deps.onReload?.();
  }

  list(): AgentDto[] {
    return [...this.#agents].map(([name, agent]) => this.#toDto(name, agent.parsed));
  }

  /**
   * The agents that can start a session now, by the rule forSession() applies (the role aside),
   * sorted by name: the Planner's catalog and, with `anyModel`, what its plans are checked against. A plan names
   * the model of each session, so an agent whose own model cannot run now can still be in one.
   */
  ready({ anyModel = false } = {}): { name: string; frontmatter: AgentFrontmatter }[] {
    return [...this.#agents]
      .flatMap(([name, { parsed }]) => (parsed.frontmatter && this.#refusal(name, parsed, undefined, anyModel) === null ? [{ name, frontmatter: parsed.frontmatter }] : []))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  get(name: string): AgentDetail | null {
    const agent = this.#agents.get(name);
    return agent ? { ...this.#toDto(name, agent.parsed), content: agent.content } : null;
  }

  validate(name: string, content: string): ValidateAgentResponse {
    const parsed = parseAgent(name, content);
    const { state, issues } = this.#toDto(name, parsed);
    return { state, issues, readable: parsed.readable };
  }

  /** Creates or replaces an agent. `name` must be a checked AgentName: it becomes a folder. */
  save(name: string, content: string): AgentDetail {
    const { errors } = parseAgent(name, content);
    if (errors.length > 0) throw new HttpError(400, 'invalid_agent', describe(errors));
    const folder = path.join(this.#deps.dir, name);
    mkdirSync(folder, { recursive: true });
    // Written next to the file and renamed, so no reader ever sees half of it.
    const temporary = path.join(folder, `.${FILE}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, content, 'utf8');
      renameSync(temporary, path.join(folder, FILE));
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    this.reload();
    return this.get(name)!;
  }

  /**
   * The agent for a new session, or an error that says why it cannot start one. `model`: the one that a plan or
   * the user chose for this session, so when it is not the agent's own, the agent's need not be able to run.
   */
  forSession(name: string, role: SessionRole, { model }: { model?: string } = {}): AgentDefinition {
    const agent = this.#agents.get(name);
    if (!agent) throw new HttpError(404, 'agent_not_found', `There is no agent "${name}".`);
    const refusal = this.#refusal(name, agent.parsed, role, model !== undefined && model !== agent.parsed.frontmatter?.model);
    if (refusal) throw refusal;
    // #refusal() refuses an AGENT.md without front matter.
    return { ...agent.parsed.frontmatter!, body: agent.parsed.body };
  }

  /**
   * Why the agent cannot start a session, or null when it can: the one rule for sessions and the
   * Planner. Without `role` it is not checked; validatePlan() checks it with canRunAs().
   */
  #refusal(name: string, parsed: ParsedAgent, role?: SessionRole, otherModel = false): HttpError | null {
    const { frontmatter, errors } = parsed;
    if (!frontmatter || errors.length > 0) {
      return new HttpError(400, 'invalid_agent', `The AGENT.md of "${name}" has errors. ${describe(errors)}`);
    }
    if (role && !canRunAs(frontmatter.role, role)) {
      return new HttpError(400, 'agent_role_mismatch', `"${name}" is a ${frontmatter.role} agent and cannot run as ${role}.`);
    }
    // What is a warning on the Agents page stops a session.
    const warnings = this.#warnings(parsed, otherModel);
    if (warnings.length > 0) return new HttpError(400, 'agent_not_ready', `"${name}" cannot start. ${describe(warnings)}`);
    return null;
  }

  #folders(): string[] {
    try {
      return readdirSync(this.#deps.dir).sort();
    } catch (error) {
      this.#deps.log.error({ err: error, dir: this.#deps.dir }, 'cannot read the agents folder');
      return [];
    }
  }

  #toDto(name: string, parsed: ParsedAgent): AgentDto {
    const issues = [...parsed.errors, ...this.#warnings(parsed)];
    return { name, state: agentState(issues), issues, frontmatter: parsed.frontmatter };
  }

  /** Worked out on every read, because the list of models and mcp.json change on their own. */
  #warnings({ frontmatter, lineOf }: ParsedAgent, otherModel = false): AgentIssue[] {
    if (!frontmatter) return [];
    const warnings: AgentIssue[] = [];
    const warn = (message: string, at: PropertyKey[]) => warnings.push({ severity: 'warning', message, line: lineOf(at) });
    try {
      const problem = otherModel ? null : this.#deps.models.problem(frontmatter.model, { unlisted: true });
      if (problem) warn(`model: ${problem}`, ['model']);
    } catch {
      warn('model: config/models.yaml cannot be read.', ['model']);
    }
    if (frontmatter.mcp.length === 0) return warnings;
    try {
      const servers = this.#deps.mcp.load();
      frontmatter.mcp.forEach((name, i) => {
        if (!Object.hasOwn(servers, name)) warn(`mcp: ${name} is not in config/mcp.json.`, ['mcp', i]);
      });
    } catch (error) {
      warn(`mcp: ${error instanceof Error ? error.message : String(error)}`, ['mcp']);
    }
    return warnings;
  }
}

const describe = (issues: AgentIssue[]) =>
  issues.map((i) => (i.line === null ? i.message : `Line ${i.line}: ${i.message}`)).join(' ');
