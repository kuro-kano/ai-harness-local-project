import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isMap, isNode, isSeq, parseDocument } from 'yaml';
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

  /**
   * Adds the entries of the default file that this one has not (DESIGN.md "เลือก model ได้อิสระ", decision 10),
   * each under a comment that says when. Everything else stays as it is, byte for byte. Returns the ids added.
   */
  addMissing(now: Date): string[] {
    const seed = ModelsFile.parse(parseDocument(readFileSync(DEFAULT_MODELS_FILE, 'utf8')).toJS());
    const before = this.load();
    const missing = seed.models.filter((m) => !before.models.some((known) => known.id === m.id));
    if (missing.length === 0) return [];
    const text = readFileSync(this.file, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const list = parseDocument(text).get('models');
    const last = isSeq(list) && !list.flow ? list.items.at(-1) : undefined;
    if (!isNode(last) || !last.range) throw new Error(`${this.file}: "models" is not a list with one entry per line`);
    // The column of the dash of the last entry, which is what comes before its first key.
    const start = last.range[0];
    const indent = /^( *)- *$/.exec(text.slice(text.lastIndexOf('\n', start - 1) + 1, start))?.[1];
    if (indent === undefined) throw new Error(`${this.file}: the entries of "models" are not written as "- id: …"`);
    const added = `# เพิ่มโดย app เมื่อ ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const lines = missing.flatMap((m) => [added, ...entryLines(m)]).map((line) => indent + line);
    // Behind the line that the last entry ends on, so a comment there stays with it.
    const end = text.indexOf('\n', Math.max(start, last.range[1] - 1));
    const [head, tail] = end === -1 ? [text + eol, ''] : [text.slice(0, end + 1), text.slice(end + 1)];
    const next = head + lines.join(eol) + eol + tail;
    const after = ModelsFile.parse(parseDocument(next).toJS());
    if (!isDeepStrictEqual(after, { ...before, models: [...before.models, ...missing] })) throw new Error(`${this.file}: could not add ${missing.map((m) => m.id).join(', ')}`);
    writeFileSync(this.file, next, 'utf8');
    this.#cache = null;
    return missing.map((m) => m.id);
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

/** An entry as the default file writes it. */
function entryLines({ id, provider, label, context, max_output, price, price_over_100k }: ModelEntry): string[] {
  const flow = (p: ModelEntry['price']) => `{ ${Object.entries(p).map(([key, value]) => `${key}: ${value}`).join(', ')} }`;
  return [
    `- id: ${JSON.stringify(id)}`,
    `  provider: ${provider}`,
    ...(label ? [`  label: ${JSON.stringify(label)}`] : []),
    `  context: ${context}`,
    ...(max_output ? [`  max_output: ${max_output}`] : []),
    `  price: ${flow(price)}`,
    ...(price_over_100k ? [`  price_over_100k: ${flow(price_over_100k)}`] : []),
  ];
}
