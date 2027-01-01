import { Effort, MODEL_FAMILIES, nearestEffort, providerOf } from '@harness/shared';
import type { ModelDto, ModelUnavailable, ModelsResponse, SettingKey } from '@harness/shared';
import { modelLabelFrom } from './format.ts';

/** What the pages say about a model of the list (GET /api/models), and what the picker offers. Its name comes from app. */

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });

/** USD per 1M tokens, input then output: "$4 / $20". */
export function priceText({ provider, price }: Pick<ModelDto, 'provider' | 'price'>): string {
  if (provider === 'ollama') return 'ฟรี';
  return price ? `$${number.format(price.input)} / $${number.format(price.output)}` : 'ไม่รู้ราคา';
}

export const UNAVAILABLE_TEXT: Record<ModelUnavailable, string> = {
  fable_off: 'ปิดอยู่ เพราะอาจใช้ paid credit',
  not_found: 'login ของคุณไม่มี model นี้',
  ollama_unreachable: 'ต่อ Ollama ไม่ได้',
  not_installed: 'ยังไม่ได้ติดตั้งใน Ollama',
};

export const SOURCE_TEXT: Record<ModelDto['source'], string> = {
  claude: 'Claude Code มีให้',
  user: 'คุณเพิ่มเอง',
  used: 'มี agent หรือ setting ใช้อยู่',
  ollama: 'Ollama ในเครื่อง',
};

const SETTING_TEXT: Partial<Record<SettingKey, string>> = {
  'planner.model': 'Planner ใน Settings',
  'ollama.job_model': 'local job ใน Settings',
  'ollama.worker_model': 'worker บน Ollama ใน Settings',
};

/** "ใช้โดย agent coder, reviewer และ Planner ใน Settings", or null when nothing names it. */
export function usedByText({ agents, settings }: ModelDto['usedBy']): string | null {
  const parts = [...(agents.length > 0 ? [`agent ${agents.join(', ')}`] : []), ...settings.map((key) => SETTING_TEXT[key as SettingKey] ?? key)];
  return parts.length > 0 ? `ใช้โดย ${parts.join(' และ ')}` : null;
}

// --- the picker (DESIGN.md "เลือก model ได้อิสระ", decisions 4, 23, 24 and 31) ---

/** Undefined until it is loaded. */
export type ModelList = Pick<ModelsResponse, 'models' | 'labels' | 'readAt'> | undefined;

const NEWEST = 'ตามรุ่นใหม่สุด';
const PINNED = 'ตรึงรุ่นนี้';
/** Beside a picker that offers both. */
export const KINDS_HINT = `${NEWEST}: ขยับเองเมื่อ Claude Code มีรุ่นใหม่ · ${PINNED}: ไม่ขยับ · ราคาต่อ 1M tokens (input / output)`;
export const PRICE_HINT = 'ราคา USD ต่อ 1M tokens (input / output)';
export const NO_EFFORT = 'model นี้ไม่มีระดับ effort';

/** The row of a stored model: by its own name, or by the version that a full ID names. */
const rowOf = (list: ModelList, id: string) => list?.models.find((m) => m.id === id) ?? list?.models.find((m) => m.model === id);

/** The full ID of the version that the page shows for a stored model, so that exactly this one starts. */
export const versionOf = (list: ModelList, id: string) => rowOf(list, id)?.model ?? id;

/**
 * Why a stored model cannot start, or null. Nobody can say before the list is here and Claude Code has answered
 * once. `unlisted`: an AGENT.md may name any Claude ID, which app checks when it is saved (decision 11).
 */
export function modelProblem(list: ModelList, id: string, { unlisted = false } = {}): string | null {
  if (!list || id === '') return null;
  const row = rowOf(list, id);
  if (row) return row.unavailable && UNAVAILABLE_TEXT[row.unavailable];
  const local = providerOf(id) === 'ollama';
  if (!local && (list.readAt === null || (unlisted && id.startsWith('claude-')))) return null;
  return 'ไม่มีในรายการ model';
}

/** Whether the switch that lets the Planner pick a stored model by itself is off. One that is not in the list has none. */
export const plannerSwitchOff = (list: ModelList, id: string) => rowOf(list, id)?.plannerPicks === false;

export type ModelOption = { value: string; text: string; disabled: boolean };

/**
 * The options of one picker, in the order of the list. `kinds`: a family that follows the newest version and the
 * exact version are two choices. Without it there is one row per version, which stores the full ID of that version.
 * `value` and `original` (what was stored before the user touched it) keep their own name for their version, so
 * that showing is not editing and going back is no edit. Both can always be chosen, any other only while it can be
 * used. A `value` that no row stands for stays, as the last option.
 */
export function modelOptions(list: ModelList, { value, original = value, kinds = false, planner = false }: { value: string; original?: string; kinds?: boolean; planner?: boolean }): ModelOption[] {
  const rows = (list?.models ?? []).filter((m) => !planner || m.provider === 'anthropic');
  const versions = rows.filter((m, i) => rows.findIndex((other) => other.model === m.model) === i);
  const option = (m: ModelDto, id: string, kind: string | null = null): ModelOption => {
    // Why the chosen one cannot be used stands below the picker.
    const why = id === value ? null : m.unavailable && UNAVAILABLE_TEXT[m.unavailable];
    return { value: id, text: [m.label, kind, priceText(m), why].filter(Boolean).join(' · '), disabled: m.unavailable !== null && id !== value && id !== original };
  };
  const stored = (m: ModelDto) => [value, original].find((id) => rowOf(list, id)?.model === m.model);
  const options = kinds
    ? [
        ...rows.filter((m) => m.source === 'claude' && m.id !== m.model).map((m) => option(m, m.id, NEWEST)),
        ...versions.map((m) => option(m, m.model, m.provider === 'anthropic' ? PINNED : null)),
      ]
    : versions.map((m) => option(m, stored(m) ?? m.model));
  if (options.some((o) => o.value === value)) return options;
  const kind = !kinds ? null : value.startsWith('claude-') ? PINNED : (MODEL_FAMILIES as readonly string[]).includes(value) ? NEWEST : null;
  return [...options, value === '' ? { value, text: 'เลือก model', disabled: true } : { value, text: [modelLabelFrom(list?.labels)(value), kind].filter(Boolean).join(' · '), disabled: false }];
}

/**
 * The effort that a model runs with while `wanted` is stored (decision 24), and the levels to choose from: none for
 * a model without effort, every one while nobody knows. A model that has none of `levels` offers just what it runs
 * with. `wanted` null: nothing that can be read is stored.
 */
export function effortChoice(list: ModelList, model: string, wanted: Effort | null, levels: readonly Effort[] = Effort.options): { shown: Effort | null; options: readonly Effort[] } {
  const efforts = providerOf(model) === 'ollama' ? [] : (rowOf(list, model)?.efforts ?? null);
  const shown = wanted && nearestEffort(efforts, wanted);
  const options = levels.filter((level) => efforts === null || efforts.includes(level));
  return { shown, options: options.length === 0 && shown ? [shown] : options };
}
