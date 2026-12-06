import { z } from 'zod';

/** Prefix of local model ids in models.yaml and AGENT.md, e.g. `ollama:qwen3:8b`. */
export const OLLAMA_PREFIX = 'ollama:';

/** USD per 1M tokens. Cache prices are optional (Ollama entries only list input and output). */
export const ModelPrice = z.object({
  input: z.number().nonnegative(),
  cache_write_5m: z.number().nonnegative().default(0),
  cache_write_1h: z.number().nonnegative().default(0),
  cache_read: z.number().nonnegative().default(0),
  output: z.number().nonnegative(),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

export const ModelEntry = z
  .object({
    id: z.string().min(1),
    provider: z.enum(['anthropic', 'ollama']),
    label: z.string().min(1).optional(),
    context: z.number().int().positive(),
    max_output: z.number().int().positive().optional(),
    price: ModelPrice,
    price_over_100k: ModelPrice.optional(),
  })
  .superRefine((m, ctx) => {
    const local = m.id.startsWith(OLLAMA_PREFIX);
    if (m.provider === 'ollama' && !local) {
      ctx.addIssue({ code: 'custom', path: ['id'], message: `ollama model ids start with "${OLLAMA_PREFIX}"` });
    }
    if (m.provider === 'anthropic' && local) {
      ctx.addIssue({ code: 'custom', path: ['provider'], message: `"${OLLAMA_PREFIX}" ids must use provider ollama` });
    }
  });
export type ModelEntry = z.infer<typeof ModelEntry>;

/** config/models.yaml */
export const ModelsFile = z
  .object({
    models: z.array(ModelEntry),
    web_search_per_1000: z.number().nonnegative(),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.models.forEach((m, i) => {
      if (seen.has(m.id)) ctx.addIssue({ code: 'custom', path: ['models', i, 'id'], message: `duplicate id ${m.id}` });
      seen.add(m.id);
    });
  });
export type ModelsFile = z.infer<typeof ModelsFile>;

/** Default context written for an Ollama model added by the first-run wizard (DESIGN.md example). */
export const OLLAMA_DEFAULT_CONTEXT = 65536;

export function ollamaModelId(ollamaName: string): string {
  return `${OLLAMA_PREFIX}${ollamaName}`;
}
