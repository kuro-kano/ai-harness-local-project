/**
 * Tool output that is too long for the model: Claude Code saves it in the session's folder, under
 * the folder of the workspace and of the SDK session, as `<id>.txt` or `<id>.json`. The id is that
 * of the call or of the command, and Claude Code escapes every other character in it. The runner
 * opens no file that does not look like this, and the web shows no other path as a saved output
 * (DESIGN.md "ผลลัพธ์ที่ยาวเกิน").
 *
 * The source of a regular expression for the path from the session's folder on, without anchors.
 */
export const SAVED_OUTPUT_PATH = '\\/projects\\/[\\w-]+\\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\/tool-results\\/[\\w-][\\w.-]*\\.(?:txt|json)';
