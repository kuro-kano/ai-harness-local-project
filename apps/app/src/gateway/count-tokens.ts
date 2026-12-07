/**
 * Token estimate for models that cannot count (DESIGN.md "Model Gateway" item 8):
 * characters ÷ 4, rounded up, over the system prompt, the messages and the tools.
 */
export function estimateInputTokens(body: Record<string, unknown>): number {
  const tools = body.tools === undefined ? 0 : JSON.stringify(body.tools).length;
  return Math.ceil((characters(body.system) + characters(body.messages) + tools) / 4);
}

function characters(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + characters(v), 0);
  if (typeof value !== 'object' || value === null) return 0;
  // Images and files are not text: their base64 would dwarf everything else.
  if ('type' in value && value.type === 'base64') return 0;
  return Object.entries(value).reduce((n, [key, v]) => (key === 'type' || key === 'role' ? n : n + characters(v)), 0);
}
