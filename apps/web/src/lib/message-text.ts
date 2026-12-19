/** What the messages that the user did not type are called, in the transcript and on the undo screen. */

/** A message that app sent by itself. The agent reads it in English. */
export function harnessText(text: string): string {
  if (text.startsWith('Budget raised')) return 'เพิ่ม budget แล้ว ให้ทำต่อ';
  if (text.startsWith('The plan usage limit has reset')) return 'limit ของ plan reset แล้ว ให้ทำต่อ';
  if (text.endsWith('was waiting for approval and did not run.')) return 'ให้ทำต่อจากที่ค้างไว้ คำสั่งที่รออนุมัติไม่ได้รัน';
  if (text.startsWith('The session was interrupted')) return 'ให้ทำต่อจากที่ค้างไว้';
  return text;
}

/** The prompt of an approved plan, main's first message. */
export const planPromptText = (version: number | undefined) => `prompt จากแผน v${version}`;
