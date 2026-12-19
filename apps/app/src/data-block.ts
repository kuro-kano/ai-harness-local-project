/** Text that somebody else supplied, such as file names, put into a message so that it stays data. */

const DATA_TAGS = ['workspace_files', 'task_request', 'edited_text', 'plan_answer', 'files_restored', 'worker_report', 'worker_question'] as const;
type DataTag = (typeof DATA_TAGS)[number];
const TAG_IN_CONTENT = new RegExp(`<(/?)(${DATA_TAGS.join('|')})`, 'giu');

/** Content between two tags. A tag of any data block inside it is escaped, so it cannot end the block early. */
export function dataBlock(tag: DataTag, content: string, attributes = ''): string {
  return `<${tag}${attributes}>\n${content.replace(TAG_IN_CONTENT, '&lt;$1$2')}\n</${tag}>`;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
/** A file name may hold a newline or other control characters: with this each path stays on its own line. */
export const visible = (text: string) => text.replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
