import { z } from 'zod';
import { Effort } from './enums.ts';

/** Prefix of local model ids in models.yaml and AGENT.md, e.g. `ollama:qwen3:8b`. */
export const OLLAMA_PREFIX = 'ollama:';

export const providerOf = (model: string) => (model.startsWith(OLLAMA_PREFIX) ? 'ollama' : 'anthropic');

/**
 * The families of Claude models, in the order the page lists them. A family stands for the newest version
 * that the installed SDK knows (DESIGN.md "เลือก model ได้อิสระ", decision 3). One that Claude Code offers
 * and this list does not name works too, and comes after these.
 */
export const MODEL_FAMILIES = ['opus', 'sonnet', 'fable', 'haiku'] as const;

/** The family that a Claude model belongs to, whatever version it is. Null when its name has none of ours. */
export const familyOf = (model: string) => MODEL_FAMILIES.find((family) => new RegExp(`(^|-)${family}\\b`, 'i').test(model)) ?? null;

/** Every version of Fable, also an ID that the user added (DESIGN.md "เลือก model ได้อิสระ", decision 25). */
export const isFable = (model: string) => familyOf(model) === 'fable';

/**
 * The effort that a model runs with when another one was chosen: the nearest lower level that it supports, or
 * its lowest when there is none. Null for a model without effort. `efforts` null: nobody knows, so it stays.
 */
export function nearestEffort(efforts: readonly Effort[] | null, wanted: Effort): Effort | null {
  if (efforts === null) return wanted;
  const levels = Effort.options.filter((level) => efforts.includes(level));
  const upTo = Effort.options.indexOf(wanted);
  return levels.findLast((level) => Effort.options.indexOf(level) <= upTo) ?? levels[0] ?? null;
}

/** One row of the SDK's `supportedModels()`, as the runner reads it. */
export const ModelRow = z.strictObject({
  /** A family (`opus`), `default`, or the ID that the query was started on. */
  value: z.string().min(1),
  /** The full ID behind it. */
  resolvedModel: z.string().min(1),
  displayName: z.string(),
  /** Empty for a model without effort. */
  efforts: z.array(Effort),
  autoMode: z.boolean(),
});
export type ModelRow = z.infer<typeof ModelRow>;

/** Why a model of the list cannot be used now. */
export const ModelUnavailable = z.enum(['fable_off', 'not_found', 'ollama_unreachable', 'not_installed']);
export type ModelUnavailable = z.infer<typeof ModelUnavailable>;

/** One entry of the list of models (GET /api/models). */
export const ModelDto = z.object({
  /** What is stored when it is chosen: a family, a full ID or `ollama:<name>`. */
  id: z.string(),
  /** The full ID that a session started now would get. */
  model: z.string(),
  label: z.string(),
  provider: z.enum(['anthropic', 'ollama']),
  /** `claude`: Claude Code offers it. `user`: an ID the user added. `used`: an ID that an agent or a setting names. */
  source: z.enum(['claude', 'user', 'used', 'ollama']),
  /** Null while nobody could check it: then every level is offered. */
  efforts: z.array(Effort).nullable(),
  autoMode: z.boolean().nullable(),
  /** False while an ID could not be checked (offline, limit reached). It can be used meanwhile. */
  checked: z.boolean(),
  unavailable: ModelUnavailable.nullable(),
  /** Its switch: whether the Planner may pick it by itself. For its own agent a model is always allowed, and the user picks any. */
  plannerPicks: z.boolean(),
  /** From models.yaml; null when it has no entry. */
  price: z.object({ input: z.number(), output: z.number() }).nullable(),
  context: z.number().nullable(),
  maxOutput: z.number().nullable(),
  /** What names it, by exactly this ID. An ID that the user added can be removed only while nothing does. */
  usedBy: z.object({ agents: z.array(z.string()), settings: z.array(z.string()) }),
});
export type ModelDto = z.infer<typeof ModelDto>;

export const ModelsResponse = z.object({
  models: z.array(ModelDto),
  /** What the page calls a model, also one that is not in the list, such as the model of an old session. */
  labels: z.record(z.string(), z.string()),
  /** When Claude Code answered last; null before the first time. */
  readAt: z.number().nullable(),
  /** Why the newest attempt to read the list failed. */
  error: z.string().nullable(),
});
export type ModelsResponse = z.infer<typeof ModelsResponse>;

/** PUT /api/models/planner. The ID is not in the path: a name of Ollama can have slashes. */
export const PlannerPicksRequest = z.strictObject({ id: z.string().min(1), on: z.boolean() });
export type PlannerPicksRequest = z.infer<typeof PlannerPicksRequest>;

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
