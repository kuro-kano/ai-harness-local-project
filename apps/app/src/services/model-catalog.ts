import { isDeepStrictEqual } from 'node:util';
import { asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { MODEL_FAMILIES, OLLAMA_PREFIX, RPC_ERROR, RpcError, isFable, nearestEffort, ollamaModelId, providerOf } from '@harness/shared';
import type { Effort, ModelDto, ModelEntry, ModelUnavailable, ModelsResponse, SettingKey } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { models as modelsTable, plannerModels } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { EventsHub } from './events-hub.ts';
import type { ModelsService } from './models.ts';
import type { OllamaClient } from './ollama.ts';
import type { RunnerHub } from './runner-hub.ts';

/** Longer than the runner waits for Claude Code, so its own error arrives. */
const RUNNER_TIMEOUT_MS = 45_000;
/** How long the list waits for Ollama before it says that Ollama does not answer. */
const OLLAMA_WAIT_MS = 1_000;

/** The families that the Planner may pick until the user turns their switch (decision 6). One that comes later starts as off (decision 29). */
const PICKED_BY_DEFAULT: readonly string[] = ['opus', 'sonnet', 'haiku'];

/** Why a model cannot run now, as it goes on after its name. */
const CANNOT_RUN: Record<ModelUnavailable, string> = {
  fable_off: 'is off, because it can use paid credits',
  not_found: 'does not exist for this login',
  ollama_unreachable: 'runs on Ollama, which does not answer',
  not_installed: 'is not installed in Ollama',
};
/** What the user can do about `fable_off`. */
const TURN_ON_FABLE = 'Turn on "plan ของฉันรวม Fable" in Settings if your plan includes it.';

type Row = typeof modelsTable.$inferSelect;

/** What the Planner reads about a model: one that it may pick, or an agent's own. */
export type PlannerModel = Pick<ModelEntry, 'provider'> & { id: string; label: string | null; price: { input: number; output: number } | null; context: number | null };

export type ModelCatalogDeps = {
  db: Db;
  /** config/models.yaml: labels, prices, context and max output. */
  file: ModelsService;
  ollama: Pick<OllamaClient, 'models'>;
  /** The switch "plan ของฉันรวม Fable". Fable can use paid credits, so without it nothing starts one (decision 7). */
  fableIncluded: () => boolean;
  log: Logger;
  now?: () => Date;
};

/** What is there only once the rest of app is built. */
export type ModelSources = {
  runner: Pick<RunnerHub, 'request' | 'hello' | 'onChange'>;
  events: Pick<EventsHub, 'broadcast'>;
  /** Models that an agent or a setting names. */
  used: () => ModelUse[];
  /** In API-key mode the runner has no key: app asks the API itself. Null in subscription mode. */
  apiCheck: () => ((model: string) => Promise<Existence>) | null;
};

export type ModelUse = { model: string } & ({ agent: string } | { setting: SettingKey });

export type Existence = { exists: boolean | null; reason: string | null };

/**
 * The one list of models (DESIGN.md "เลือก model ได้อิสระ", decision 2): what Claude Code offers the login, the
 * IDs that the user added or uses, and the Ollama models. Everything that looks up or checks a model asks here.
 * Prices come from config/models.yaml only.
 */
export class ModelCatalog {
  readonly #deps: ModelCatalogDeps;
  #sources: ModelSources | null = null;
  #rows: Row[] | null = null;
  #error: string | null = null;
  #refreshing: Promise<void> | null = null;
  #checking: Promise<void> = Promise.resolve();
  #hello: unknown = null;
  /** The models pulled in Ollama when it last answered. */
  #pulled: readonly string[] = [];
  #ollamaAnswers = false;

  constructor(deps: ModelCatalogDeps) {
    this.#deps = deps;
  }

  /** Reads the list after every connect of the runner. Nothing waits for it. */
  bind(sources: ModelSources): void {
    this.#sources = sources;
    sources.runner.onChange(() => {
      const { hello } = sources.runner;
      if (hello === this.#hello) return;
      this.#hello = hello;
      if (hello) this.refresh().catch(() => {}); // The error is in the list.
    });
  }

  // --- looking up -------------------------------------------------------------

  /** What the page calls a model. The version always shows: a family has the name of the model behind it. */
  label(id: string): string {
    return this.#deps.file.label(this.#fullId(id) ?? id);
  }

  /**
   * Why a model cannot be used, in a sentence that starts with its name, or null when it can. An ID that nobody
   * has checked is no problem. One that the page does not list is one, except with `unlisted`: an agent may
   * name any Claude ID, which is then checked (decision 11). `fableIncluded`: with the switch so, for a change of it.
   */
  problem(id: string, options: { unlisted?: boolean; fableIncluded?: boolean } = {}): string | null {
    if (providerOf(id) === 'ollama') {
      // Also while Ollama is away: an agent that runs on it stays as it is (decision 16).
      if (this.#deps.file.has(id, 'ollama') || this.#pulled.some((name) => ollamaModelId(name) === id)) return null;
      return `${id} is not in the list of models.`;
    }
    if (this.isOff(id, options.fableIncluded)) return this.#why(id, 'fable_off');
    const row = this.#row(id);
    if (row?.state === 'missing') return this.#why(id, 'not_found');
    if (this.#claude().some((r) => r.id === id || r.model === id) || row?.source === 'user') return null;
    // Only an agent or a setting named it. The agents ask here themselves, and always with `unlisted`.
    if (row && (options.unlisted || this.#uses().some((use) => use.model === id))) return null;
    if (isFamily(id)) return this.#claude().length === 0 ? null : `${id} is not offered to this login.`;
    if (!id.startsWith('claude-')) return `${id} is not in the list of models.`;
    // Before Claude Code's first answer the file is all there is.
    if (options.unlisted || (this.#claude().length === 0 && this.#deps.file.has(id, 'anthropic'))) return null;
    return `${id} is not in the list of models.`;
  }

  /**
   * Why a model cannot run now, in a sentence that starts with its name, or null. Unlike problem() it counts Ollama
   * being away, as of the last time that app asked Ollama: only what the Planner chooses from goes by that (decision 38).
   */
  cannotRun(id: string): string | null {
    const code = this.#unavailable(id);
    return code && this.#why(id, code);
  }

  #why = (id: string, code: ModelUnavailable) => (code === 'fable_off' ? `${this.label(id)} ${CANNOT_RUN[code]}. ${TURN_ON_FABLE}` : `${id} ${CANNOT_RUN[code]}.`);

  #unavailable(id: string): ModelUnavailable | null {
    if (providerOf(id) === 'ollama') {
      const name = tagged(id.slice(OLLAMA_PREFIX.length));
      return !this.#ollamaAnswers ? 'ollama_unreachable' : this.#pulled.some((pulled) => tagged(pulled) === name) ? null : 'not_installed';
    }
    return this.isOff(id) ? 'fable_off' : this.#row(id)?.state === 'missing' ? 'not_found' : null;
  }

  /** A Fable model while its switch is off, whatever version it is (decision 25). */
  isOff(id: string, included = this.#deps.fableIncluded()): boolean {
    return !included && isFable(this.#fullId(id) ?? id);
  }

  /** What a model runs with when this effort was chosen, so that none that it does not support reaches the SDK (decision 24). */
  effort(id: string, wanted: Effort): Effort | null {
    if (providerOf(id) === 'ollama') return null;
    return nearestEffort(this.#known(id)?.effortsJson ?? null, wanted);
  }

  /**
   * Whether auto-accept can run on it, which needs the auto mode of Claude Code (decision 9). One that nobody could
   * check counts as having it: Claude Code then refuses it if need be (decision 15).
   */
  autoMode(id: string): boolean {
    return providerOf(id) === 'anthropic' && (this.#known(id)?.autoMode ?? true);
  }

  /** Every ID a plan may name, families first. */
  ids(): string[] {
    const known = [
      ...this.#families().map((f) => f.id),
      ...this.#rowsOf('user', 'used').map((r) => r.id),
      ...this.#families().flatMap((f) => f.model ?? []),
      ...this.#deps.file.load().models.map((m) => m.id),
      ...this.#pulled.map(ollamaModelId),
    ];
    return [...new Set(known)].filter((id) => this.problem(id) === null);
  }

  /**
   * The Claude models of the page that a plan may not name, each with the reason that the picker gives too, as it
   * goes on after the ID (decision 49). Ollama being away is none (decision 38).
   */
  problems(): { id: string; reason: string }[] {
    const listed = new Set(this.#listed().flatMap((r) => [r.id, r.model]));
    return [...listed].flatMap((id) => {
      const code = this.#unavailable(id);
      return code ? [{ id, reason: CANNOT_RUN[code] }] : [];
    });
  }

  /**
   * Refuses a model that the user may not pick for one task (decision 33): it is off, unknown or removed from the
   * list, or not Claude for the Planner. `own`: what AGENT.md or the setting names by itself. That may be any
   * Claude ID, because it is checked where it is saved (decision 11).
   */
  requirePick(id: string, { own, planner = false }: { own: string; planner?: boolean }): void {
    if (planner && providerOf(id) !== 'anthropic') throw new HttpError(400, 'model_unavailable', 'The Planner needs a Claude model.');
    const problem = this.problem(id, { unlisted: id === own });
    if (problem) throw this.#refusal(id, problem);
  }

  #refusal = (id: string, problem: string) => new HttpError(400, this.isOff(id) ? 'fable_off' : 'model_unavailable', problem);

  /**
   * The full ID that a session or a Planner starting now runs on (decision 3). It is stored, so a resume or a
   * newer SDK does not change it.
   */
  async forStart(id: string): Promise<string> {
    if (isFamily(id) && !this.#row(id)) await this.refresh().catch(() => {});
    const problem = this.problem(id, { unlisted: true });
    if (problem) throw this.#refusal(id, problem);
    const full = this.#fullId(id);
    if (!full) throw new HttpError(503, 'models_unknown', `Claude Code has not said yet which version ${id} is. ${this.#error ?? 'Try again.'}`);
    return full;
  }

  /** The same for a call of the harness itself: Claude Code knows the family names too, so it never waits. */
  resolve(id: string): string {
    return this.#fullId(id) ?? id;
  }

  // --- the Planner ------------------------------------------------------------

  /**
   * What the Planner may pick by itself (decision 6): every model of the list whose switch is on and that can run
   * now. Asks Ollama. A family's newest version is in it once, under the name of the family.
   */
  async forPlanner(): Promise<PlannerModel[]> {
    if (this.#claude().length === 0) await this.refresh().catch(() => {});
    await this.#lookAtOllama();
    const others = this.#listed().filter((r) => r.source !== 'claude' && this.#switchOf(r.id) === r.id);
    return [...this.#families(), ...others]
      .map((r) => r.id)
      .concat(this.#local())
      .filter((id) => this.#plannerPicks(id) && this.#unavailable(id) === null)
      .map((id) => this.describe(id));
  }

  /** What the Planner reads about one model. A family is the version behind it, once Claude Code has named that. */
  describe(id: string): PlannerModel {
    const full = this.#fullId(id);
    const entry = this.#deps.file.load().models.find((m) => m.id === full);
    return { id, provider: providerOf(id), label: full && this.label(full), price: entry?.price ?? null, context: entry?.context ?? null };
  }

  /** Turns the switch of one model of the list. Fable's stays as it is while Fable is off (decision 35). */
  async setPlannerPicks(id: string, on: boolean): Promise<void> {
    if (providerOf(id) === 'ollama') await this.#lookAtOllama();
    if (!this.#listed().some((r) => r.id === id) && !this.#local().includes(id)) throw new HttpError(404, 'model_not_listed', `"${id}" is not in the list of models.`);
    if (this.isOff(id)) throw this.#refusal(id, this.#why(id, 'fable_off'));
    this.#deps.db.insert(plannerModels).values({ id: this.#switchOf(id), allowed: on }).onConflictDoUpdate({ target: plannerModels.id, set: { allowed: on } }).run();
    this.#changed();
  }

  /** As the user turned it, else on for three families and for the model that Settings gives to workers on Ollama (decisions 6 and 29). */
  #plannerPicks(id: string): boolean {
    const key = this.#switchOf(id);
    const turned = this.#deps.db.select().from(plannerModels).where(eq(plannerModels.id, key)).get();
    return turned?.allowed ?? (PICKED_BY_DEFAULT.includes(key) || this.#uses().some((use) => use.model === key && 'setting' in use && use.setting === 'ollama.worker_model'));
  }

  /** A family's switch covers its newest version by full ID too. An older exact version has one of its own (decision 34). */
  #switchOf = (id: string) => this.#claude().find((r) => r.model === id)?.id ?? id;

  // --- the page ---------------------------------------------------------------

  /** The whole list, for the page. Ollama gets a second to answer. */
  async list(): Promise<ModelsResponse> {
    await this.#lookAtOllama();
    const entries = this.#deps.file.load().models;
    const uses = this.#uses();
    const usedBy = (id: string): ModelDto['usedBy'] => {
      const by = uses.filter((use) => use.model === id);
      return { agents: by.flatMap((use) => ('agent' in use ? [use.agent] : [])), settings: by.flatMap((use) => ('setting' in use ? [use.setting] : [])) };
    };
    const claude = this.#listed().map((r): ModelDto => ({
      id: r.id,
      model: r.model,
      label: this.label(r.model),
      provider: 'anthropic',
      source: r.source,
      efforts: r.effortsJson,
      autoMode: r.autoMode,
      checked: r.state !== 'unchecked',
      unavailable: this.#unavailable(r.id),
      plannerPicks: this.#plannerPicks(r.id),
      ...figures(entries.find((m) => m.id === r.model)),
      usedBy: usedBy(r.id),
    }));
    const local = this.#local().map((id): ModelDto => {
      const entry = entries.find((m) => m.id === id);
      return {
        id,
        model: id,
        label: entry?.label ?? id.slice(OLLAMA_PREFIX.length),
        provider: 'ollama',
        source: 'ollama',
        efforts: [],
        autoMode: false,
        checked: true,
        unavailable: this.#unavailable(id),
        plannerPicks: this.#plannerPicks(id),
        ...figures(entry),
        usedBy: usedBy(id),
      };
    });
    const list = [...claude, ...local];
    const labels = Object.fromEntries([...entries.map((m) => m.id), ...list.flatMap((m) => [m.id, m.model])].map((id) => [id, list.find((m) => m.id === id)?.label ?? this.label(id)]));
    return { models: list, labels, readAt: this.#claude()[0]?.checkedAt ?? null, error: this.#error };
  }

  // --- keeping it up to date --------------------------------------------------

  /** Asks Claude Code again, then checks the IDs in use that nobody has checked. A second call while one runs shares it. */
  refresh(): Promise<void> {
    return (this.#refreshing ??= this.#read().finally(() => {
      this.#refreshing = null;
    }));
  }

  /**
   * IDs that an agent or a setting names and Claude Code does not list count as added by the user, and are
   * checked once (decision 11). What cannot be checked now stays as it is. It is tried again after the next
   * refresh, and so is one that the login did not have.
   */
  checkUsed({ again = false } = {}): Promise<void> {
    if (!this.#sources?.runner.hello || this.#claude().length === 0) return Promise.resolve();
    const { used } = this.#sources;
    // One after the other: each one that nobody has checked is a request to the API.
    return (this.#checking = this.#checking
      .then(async () => {
        const wanted = new Set(used().map((use) => use.model).filter((id) => id.startsWith('claude-') && !this.#row(id) && !this.isOff(id) && !this.#claude().some((r) => r.model === id)));
        for (const id of wanted) this.#store({ id, source: 'used', state: 'unchecked' });
        // Listed at once: the check takes a while.
        if (wanted.size > 0) this.#changed();
        for (const { id, source } of this.#rowsOf('user', 'used').filter((r) => wanted.has(r.id) || (again && r.state !== 'ok' && !this.isOff(r.id)))) {
          const { exists, ...known } = await this.#check(id);
          if (exists === false) this.#deps.log.warn({ model: id }, 'this login does not have the model');
          this.#store({ id, source, state: exists === null ? 'unchecked' : exists ? 'ok' : 'missing', ...known });
          this.#changed();
        }
      })
      .catch((error: unknown) => this.#deps.log.warn({ err: error }, 'could not check the models in use')));
  }

  /** An ID that the user typed. It is saved only when the login has it. */
  async add(input: string): Promise<void> {
    const id = input.trim();
    if (!/^claude-[a-z0-9][a-z0-9.-]*$/.test(id)) throw new HttpError(400, 'invalid_model', 'A Claude model ID starts with "claude-", such as the ones on the pricing page of Anthropic.');
    // The check itself is a request to the model.
    if (this.isOff(id)) throw new HttpError(400, 'fable_off', this.problem(id)!);
    if (this.#row(id)?.state !== 'ok') {
      const { exists, reason, ...known } = await this.#check(id);
      if (exists === false) throw new HttpError(400, 'model_not_found', `This login has no model "${id}".`);
      if (exists === null) throw new HttpError(502, 'model_check_failed', `Could not check "${id}": ${reason ?? 'no answer'}`);
      this.#store({ id, source: 'user', state: 'ok', ...known });
    } else this.#store({ ...this.#row(id)!, source: 'user' });
    this.#changed();
  }

  /**
   * Only one that the user added, and not while an agent or a setting names it (decision 26). A session that runs on
   * it keeps it. Its switch goes with it, so added again it starts as off (decision 34).
   */
  remove(id: string): void {
    if (this.#row(id)?.source !== 'user') throw new HttpError(404, 'model_not_added', `"${id}" is not an ID that you added.`);
    const by = this.#uses().filter((use) => use.model === id).map((use) => ('agent' in use ? use.agent : use.setting));
    if (by.length > 0) throw new HttpError(409, 'model_in_use', `"${id}" is in use by ${by.join(', ')}.`);
    this.#deps.db.transaction((tx) => {
      tx.delete(modelsTable).where(eq(modelsTable.id, id)).run();
      tx.delete(plannerModels).where(eq(plannerModels.id, id)).run();
    });
    this.#rows = null;
    this.#changed();
  }

  /** An agent or a setting may name another model now: the list says what names each, and has an ID that only they name just as long. */
  usesChanged(): void {
    this.#changed();
    void this.checkUsed();
  }

  /** The switch for Fable was turned: what is offered has changed, and an ID that nobody could check may be checked now. */
  fableChanged(): void {
    this.#changed();
    void this.checkUsed({ again: true });
  }

  async #read(): Promise<void> {
    const { db, log } = this.#deps;
    try {
      if (!this.#sources) throw new Error('the runner is not connected');
      const answer = (await this.#sources.runner.request('models.list', {}, { timeoutMs: RUNNER_TIMEOUT_MS })).models;
      // `default` is one of the families that are in the answer too (decision 14).
      const rows = answer.filter((r) => r.value !== 'default');
      if (rows.length === 0) throw new Error('Claude Code offered no models');
      const checkedAt = this.#now();
      db.transaction((tx) => {
        tx.delete(modelsTable).where(eq(modelsTable.source, 'claude')).run();
        rows.forEach((r, position) => {
          const values = { source: 'claude' as const, model: r.resolvedModel, effortsJson: r.efforts, autoMode: r.autoMode, state: 'ok' as const, position, checkedAt };
          tx.insert(modelsTable).values({ id: r.value, ...values }).onConflictDoUpdate({ target: modelsTable.id, set: values }).run();
        });
      });
      this.#rows = null;
      this.#error = null;
      log.info({ models: rows.map((r) => r.resolvedModel) }, 'read the list of models');
    } catch (error) {
      this.#error = error instanceof Error ? error.message : String(error);
      log.warn({ reason: this.#error }, 'could not read the list of models, so the last one stays');
      throw error instanceof RpcError && error.code === RPC_ERROR.NOT_CONNECTED
        ? new HttpError(503, 'runner_offline', error.message)
        : new HttpError(502, 'models_unavailable', this.#error);
    } finally {
      this.#changed();
    }
    void this.checkUsed({ again: true });
  }

  async #check(id: string): Promise<Existence & Pick<Row, 'effortsJson' | 'autoMode'>> {
    const { runner, apiCheck } = this.#sources ?? {};
    const asApi = apiCheck?.() ?? null;
    try {
      if (!runner) throw new Error('the runner is not connected');
      const { row, exists, reason } = await runner.request('models.check', { model: id, exists: asApi === null }, { timeoutMs: RUNNER_TIMEOUT_MS });
      const found = asApi ? await asApi(id) : { exists, reason };
      // A made-up ID has a row too, with everything in it.
      return { ...found, effortsJson: found.exists ? (row?.efforts ?? null) : null, autoMode: found.exists ? (row?.autoMode ?? null) : null };
    } catch (error) {
      return { exists: null, reason: error instanceof Error ? error.message : String(error), effortsJson: null, autoMode: null };
    }
  }

  async #lookAtOllama(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const asked = this.#deps.ollama.models().then(
      (found) => found.map((m) => m.name),
      () => null,
    );
    const found = await Promise.race([asked, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), OLLAMA_WAIT_MS)))]);
    clearTimeout(timer);
    this.#ollamaAnswers = found !== null;
    if (!found || isDeepStrictEqual(found, this.#pulled)) return;
    this.#pulled = found;
    // Agents and plans may name the new ones.
    this.#changed();
  }

  // --- rows -------------------------------------------------------------------

  #all(): Row[] {
    return (this.#rows ??= this.#deps.db.select().from(modelsTable).orderBy(asc(modelsTable.position), asc(modelsTable.id)).all());
  }

  #uses = () => this.#sources?.used() ?? [];
  #row = (id: string) => this.#all().find((r) => r.id === id);
  /** Also by the full ID of a family's newest version, which is what a session has. */
  #known = (id: string) => this.#row(id) ?? this.#claude().find((r) => r.model === id);
  #rowsOf = (...sources: Row['source'][]) => this.#all().filter((r) => sources.includes(r.source));
  #claude = () => this.#rowsOf('claude');

  /** The Claude models of the page. An ID in use that a family stands for by now is that family's row, and one that nothing uses any more is gone. */
  #listed(): Row[] {
    const covered = new Set(this.#claude().map((r) => r.model));
    const uses = this.#uses();
    return [...this.#families().flatMap(({ row }) => row ?? []), ...this.#rowsOf('user', 'used').filter((r) => r.source === 'user' || (!covered.has(r.id) && uses.some((use) => use.model === r.id)))];
  }

  /** The Ollama models of the page: those of models.yaml, then what else is installed. */
  #local = () => [...new Set([...this.#deps.file.byProvider('ollama').map((m) => m.id), ...this.#pulled.map(ollamaModelId)])];

  /** In the order of the page. Before Claude Code's first answer: the names alone. */
  #families(): { id: string; model: string | null; row: Row | null }[] {
    const rows = this.#claude();
    if (rows.length === 0) return MODEL_FAMILIES.map((id) => ({ id, model: null, row: null }));
    const place = (id: string) => (isFamily(id) ? (MODEL_FAMILIES as readonly string[]).indexOf(id) : MODEL_FAMILIES.length);
    return [...rows].sort((a, b) => place(a.id) - place(b.id)).map((row) => ({ id: row.id, model: row.model, row }));
  }

  /** Null for a family that Claude Code has not named the version of. */
  #fullId(id: string): string | null {
    const row = this.#row(id);
    return row ? row.model : isFamily(id) ? null : id;
  }

  #store({ id, source, state, effortsJson = null, autoMode = null }: Pick<Row, 'id' | 'source' | 'state'> & Partial<Pick<Row, 'effortsJson' | 'autoMode'>>): void {
    const values = { source, model: id, state, effortsJson, autoMode, checkedAt: state === 'unchecked' ? null : this.#now() };
    this.#deps.db.insert(modelsTable).values({ id, ...values }).onConflictDoUpdate({ target: modelsTable.id, set: values }).run();
    this.#rows = null;
  }

  #changed(): void {
    this.#sources?.events.broadcast({ type: 'models.updated' });
  }

  #now = () => (this.#deps.now?.() ?? new Date()).getTime();
}

const isFamily = (id: string) => (MODEL_FAMILIES as readonly string[]).includes(id);
/** Ollama reads a name without a tag as its `latest`. */
const tagged = (name: string) => (/:[^/]*$/.test(name) ? name : `${name}:latest`);
const figures = (entry: ModelEntry | undefined): Pick<ModelDto, 'price' | 'context' | 'maxOutput'> => ({
  price: entry ? { input: entry.price.input, output: entry.price.output } : null,
  context: entry?.context ?? null,
  maxOutput: entry?.max_output ?? null,
});
