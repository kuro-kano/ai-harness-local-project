import type { ModelDto, ModelUnavailable, SettingKey } from '@harness/shared';

/** What the pages say about a model of the list (GET /api/models). Its name comes from app. */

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
