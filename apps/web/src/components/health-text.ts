import type { HealthResponse, HealthState, Lamp } from '@harness/shared';

export const healthLamp = (state: HealthState | undefined): Lamp =>
  state === 'ok' ? 'run' : state === 'warn' ? 'hold' : state === 'error' ? 'err' : 'queue';

/** Short line for the rail and a longer sentence for the wizard and Settings. */
export function claudeHealthText(claude: HealthResponse['claude']): { short: string; long: string } {
  switch (claude.code) {
    case 'token_found':
      return { short: 'Claude พบ token ใช้ limit ของ plan', long: 'พบ token จะรู้ว่าใช้ได้จริงเมื่อเริ่ม session แรก' };
    case 'api_key_ok':
      return { short: 'Claude พร้อม ใช้ API key', long: 'Anthropic รับ API key นี้แล้ว (GET /v1/models ผ่าน)' };
    case 'runner_offline':
      return { short: 'Claude: runner ไม่ได้เชื่อมต่อ', long: 'runner ยังไม่ต่อกับ app ดู log ด้วย docker compose logs runner' };
    case 'not_logged_in':
      return {
        short: 'Claude ไม่มี token',
        long: 'runner ไม่มี CLAUDE_CODE_OAUTH_TOKEN รัน claude setup-token แล้วใส่ค่าใน .env จากนั้น restart',
      };
    case 'unexpected_auth_method':
      return {
        short: 'Claude ใช้วิธี login อื่น',
        long: `claude auth status ตอบ ${claude.authMethod ?? 'ค่าอื่น'} แต่โหมด subscription ต้องเป็น oauth_token`,
      };
    case 'cli_failed':
      return { short: 'Claude เช็คไม่ได้', long: `รัน claude auth status ไม่สำเร็จ: ${claude.detail}` };
    case 'api_key_missing':
      return { short: 'Claude ไม่มี API key', long: 'โหมด API key ต้องมี ANTHROPIC_API_KEY ใน .env จากนั้น restart' };
    case 'api_key_rejected':
      return { short: 'API key ใช้ไม่ได้', long: `Anthropic ปฏิเสธ key นี้ (${claude.detail})` };
    case 'api_unreachable':
      return { short: 'ต่อ Anthropic ไม่ได้', long: claude.detail };
    case 'session_auth_failed':
      return {
        short: 'Claude login ไม่ผ่าน',
        long:
          claude.mode === 'subscription'
            ? 'session ล่าสุด login ไม่ผ่าน token อาจหมดอายุ รัน claude setup-token แล้วใส่ค่าใหม่ใน .env จากนั้น restart'
            : 'session ล่าสุดถูก Anthropic ปฏิเสธ ตรวจ ANTHROPIC_API_KEY ใน .env จากนั้น restart',
      };
    case 'unexpected_tools':
      return { short: 'Claude Code มี tool นอกรายการ', long: `Claude Code ให้ tool ที่ไม่อยู่ในรายการของ agent (${claude.detail})` };
  }
}

export function ollamaHealthText(ollama: HealthResponse['ollama']): { short: string; long: string } {
  switch (ollama.code) {
    case 'ok':
      return { short: 'Ollama พร้อม', long: `Ollama ${ollama.version ?? ''} ที่ ${ollama.url}` };
    case 'too_old':
      return {
        short: 'Ollama เก่าเกินไป',
        long: `Ollama ${ollama.version ?? ''} ต่ำกว่า ${ollama.minVersion} ซึ่งเป็นรุ่นแรกที่มี Anthropic-compatible API อัปเดต Ollama ก่อนใช้ local model`,
      };
    case 'unreachable':
      return { short: 'ต่อ Ollama ไม่ได้', long: `ต่อ ${ollama.url} ไม่ได้ เปิด Ollama บน Windows แล้วกดเช็คอีกครั้ง` };
    case 'bad_response':
      return { short: 'Ollama ตอบผิดรูปแบบ', long: ollama.detail };
  }
}
