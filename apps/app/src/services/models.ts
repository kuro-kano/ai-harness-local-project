import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isSeq, parseDocument } from 'yaml';
import { ModelsFile, OLLAMA_DEFAULT_CONTEXT, ollamaModelId } from '@harness/shared';
import type { ModelEntry } from '@harness/shared';

/** The models.yaml from DESIGN.md, copied to config/ when it is missing. */
export const DEFAULT_MODELS_FILE = fileURLToPath(new URL('../../assets/models.yaml', import.meta.url));

export class ModelsService {
  readonly file: string;
  #cache: { mtimeMs: number; value: ModelsFile } | null = null;

  constructor(file: string) {
    this.file = file;
  }

  /** Writes the default file if there is none. Returns true when it was created. */
  ensureSeeded(): boolean {
    if (existsSync(this.file)) return false;
    mkdirSync(path.dirname(this.file), { recursive: true });
    copyFileSync(DEFAULT_MODELS_FILE, this.file);
    return true;
  }

  /** Parsed and validated; re-read when the file changes on disk. */
  load(): ModelsFile {
    const mtimeMs = statSync(this.file).mtimeMs;
    if (this.#cache?.mtimeMs === mtimeMs) return this.#cache.value;
    const doc = parseDocument(readFileSync(this.file, 'utf8'));
    if (doc.errors.length > 0) throw new Error(`${this.file}: ${doc.errors[0]?.message}`);
    const value = ModelsFile.parse(doc.toJS());
    this.#cache = { mtimeMs, value };
    return value;
  }

  byProvider(provider: ModelEntry['provider']): ModelEntry[] {
    return this.load().models.filter((m) => m.provider === provider);
  }

  has(id: string, provider?: ModelEntry['provider']): boolean {
    return this.load().models.some((m) => m.id === id && (provider === undefined || m.provider === provider));
  }

  /**
   * What the page calls a model (DESIGN.md "Plan delta card", decision 10): its label in models.yaml, else
   * its ID, also when the file cannot be read. The one function for it, so no model ID is written in code.
   */
  label(id: string): string {
    try {
      return this.load().models.find((m) => m.id === id)?.label ?? id;
    } catch {
      return id;
    }
  }

  /**
   * Adds `ollama:<name>` entries (DESIGN.md: the first-run wizard adds the chosen Ollama
   * models). Keeps the file's comments and layout; existing entries are left alone.
   * Returns the ids that were added.
   */
  addOllamaModels(names: string[]): string[] {
    const doc = parseDocument(readFileSync(this.file, 'utf8'));
    const list = doc.get('models');
    if (!isSeq(list)) throw new Error(`${this.file}: "models" is not a list`);
    const existing = new Set(list.items.map((item) => (isMap(item) ? String(item.get('id')) : '')));
    const added: string[] = [];
    for (const name of names) {
      const id = ollamaModelId(name);
      if (existing.has(id)) continue;
      const node = doc.createNode({
        id,
        provider: 'ollama',
        label: name,
        context: OLLAMA_DEFAULT_CONTEXT,
        price: { input: 0, output: 0 },
      });
      if (isMap(node)) {
        const price = node.get('price');
        if (isMap(price)) price.flow = true;
      }
      list.items.push(node);
      existing.add(id);
      added.push(id);
    }
    if (added.length === 0) return [];
    const next = doc.toString();
    ModelsFile.parse(parseDocument(next).toJS());
    writeFileSync(this.file, next, 'utf8');
    this.#cache = null;
    return added;
  }
}
