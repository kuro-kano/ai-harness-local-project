import { eq } from 'drizzle-orm';
import { OLLAMA_PREFIX, SETTINGS_DEFAULTS, SETTING_KEYS, SettingsPatch, SettingsSchema, providerOf } from '@harness/shared';
import type { SettingKey, Settings } from '@harness/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.ts';
import { settings as settingsTable } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import type { ModelCatalog } from './model-catalog.ts';
import type { ModelsService } from './models.ts';
import type { OllamaClient } from './ollama.ts';

const OLLAMA_KEYS = ['ollama.job_model', 'ollama.worker_model'] as const;

export class SettingsService {
  readonly #db: Db;
  readonly #models: ModelsService;
  readonly #catalog: Pick<ModelCatalog, 'problem'>;
  readonly #ollama: Pick<OllamaClient, 'models'>;
  readonly #log: Logger;
  readonly #listeners = new Set<(patch: SettingsPatch) => void>();

  constructor(db: Db, models: ModelsService, catalog: Pick<ModelCatalog, 'problem'>, ollama: Pick<OllamaClient, 'models'>, log: Logger) {
    this.#db = db;
    this.#models = models;
    this.#catalog = catalog;
    this.#ollama = ollama;
    this.#log = log;
  }

  /** After every change that was stored, with what was sent. */
  onChange(listener: (patch: SettingsPatch) => void): void {
    this.#listeners.add(listener);
  }

  /** Every setting; a missing or invalid row falls back to its default. */
  getAll(): Settings {
    const rows = this.#db.select().from(settingsTable).all();
    const stored = new Map(rows.map((r) => [r.key, r.valueJson]));
    const out: Record<string, unknown> = {};
    for (const key of SETTING_KEYS) out[key] = this.#read(key, stored.get(key));
    return SettingsSchema.parse(out);
  }

  get<K extends SettingKey>(key: K): Settings[K] {
    const row = this.#db.select().from(settingsTable).where(eq(settingsTable.key, key)).get();
    return this.#read(key, row?.valueJson) as Settings[K];
  }

  /**
   * Validates every key, then writes them in one transaction. An Ollama model that is
   * pulled but not yet in models.yaml is added there first (the first-run wizard's
   * "choose an Ollama model" step).
   */
  async update(input: unknown): Promise<Settings> {
    const parsed = SettingsPatch.strict().safeParse(input);
    if (!parsed.success) {
      const message = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      throw new HttpError(400, 'invalid_settings', message);
    }
    const patch = parsed.data;
    await this.#registerOllamaModels(patch);
    this.#checkModels(patch);
    this.#db.transaction((tx) => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        const valueJson = JSON.stringify(value);
        tx.insert(settingsTable)
          .values({ key, valueJson })
          .onConflictDoUpdate({ target: settingsTable.key, set: { valueJson } })
          .run();
      }
    });
    for (const listener of this.#listeners) listener(patch);
    return this.getAll();
  }

  async #registerOllamaModels(patch: SettingsPatch): Promise<void> {
    const ids = OLLAMA_KEYS.map((k) => patch[k]).filter(
      (id): id is string => typeof id === 'string' && !this.#models.has(id, 'ollama'),
    );
    if (ids.length === 0) return;
    const bad = ids.find((id) => !id.startsWith(OLLAMA_PREFIX));
    if (bad) throw new HttpError(400, 'invalid_settings', `${bad}: Ollama model ids start with "${OLLAMA_PREFIX}"`);

    let pulled: Set<string>;
    try {
      pulled = new Set((await this.#ollama.models()).map((m) => m.name));
    } catch (error) {
      throw new HttpError(502, 'ollama_unreachable', `Cannot list Ollama models: ${error instanceof Error ? error.message : String(error)}`);
    }
    const names = ids.map((id) => id.slice(OLLAMA_PREFIX.length));
    const missing = names.filter((n) => !pulled.has(n));
    if (missing.length > 0) {
      throw new HttpError(400, 'invalid_settings', `Not pulled in Ollama: ${missing.join(', ')}`);
    }
    const added = this.#models.addOllamaModels(names);
    if (added.length > 0) this.#log.info({ added }, 'added Ollama models to models.yaml');
  }

  #checkModels(patch: SettingsPatch): void {
    const plannerModel = patch['planner.model'];
    // The value that is stored already may stay, whatever the list says.
    if (plannerModel !== undefined && plannerModel !== this.get('planner.model')) {
      // The Planner needs structured output, which only Claude models have.
      const problem = providerOf(plannerModel) === 'ollama' ? `${plannerModel} is not a Claude model.` : this.#catalog.problem(plannerModel, { fableIncluded: patch['models.fable_included'] });
      if (problem) throw new HttpError(400, 'invalid_settings', `planner.model: ${problem}`);
    }
    for (const key of OLLAMA_KEYS) {
      const id = patch[key];
      if (id != null && !this.#models.has(id, 'ollama')) {
        throw new HttpError(400, 'invalid_settings', `${key}: ${id} is not an Ollama model in models.yaml`);
      }
    }
  }

  #read(key: SettingKey, json: string | undefined): unknown {
    if (json === undefined) return SETTINGS_DEFAULTS[key];
    try {
      const result = SettingsSchema.shape[key].safeParse(JSON.parse(json));
      if (result.success) return result.data;
    } catch {
      // fall through to the default
    }
    this.#log.warn({ key }, 'invalid stored setting, using the default');
    return SETTINGS_DEFAULTS[key];
  }
}
