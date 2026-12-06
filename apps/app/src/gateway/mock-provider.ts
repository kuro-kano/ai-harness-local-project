/**
 * The `mock` provider: a fixed Anthropic Messages response, streamed or not, with usage
 * in message_start and message_delta like the real API. Tests use it so they never
 * spend money or reach the network.
 */

export const MOCK_MESSAGE_ID = 'msg_mock_0001';
export const MOCK_TEXT_CHUNKS = ['Hello', ' from', ' the Harness', ' mock provider.'] as const;
export const MOCK_TEXT = MOCK_TEXT_CHUNKS.join('');
export const MOCK_USAGE = {
  input_tokens: 25,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  output_tokens: 12,
} as const;

export type SseEvent = { event: string; data: Record<string, unknown> };

export function mockMessage(model: string) {
  return {
    id: MOCK_MESSAGE_ID,
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: MOCK_TEXT }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { ...MOCK_USAGE },
  };
}

export function mockStreamEvents(model: string): SseEvent[] {
  return [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: MOCK_MESSAGE_ID,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { ...MOCK_USAGE, output_tokens: 1 },
        },
      },
    },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'ping', data: { type: 'ping' } },
    ...MOCK_TEXT_CHUNKS.map((text) => ({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    })),
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: {
          input_tokens: MOCK_USAGE.input_tokens,
          cache_creation_input_tokens: MOCK_USAGE.cache_creation_input_tokens,
          cache_read_input_tokens: MOCK_USAGE.cache_read_input_tokens,
          output_tokens: MOCK_USAGE.output_tokens,
        },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ];
}

export function formatSse(e: SseEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}
