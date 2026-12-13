import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/**
 * The first bytes of a regular file as text, or null when there is none at that path: a symlink
 * could lead anywhere, and a pipe would block.
 */
export async function readStart(file: string, maxBytes: number): Promise<{ text: string; bytes: number; truncated: boolean } | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    // One byte more, which says that there is more.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
      length += bytesRead;
      if (bytesRead === 0 || length === buffer.length) break;
    }
    const truncated = length > maxBytes;
    // `stream` leaves out a character that the limit cut in half.
    const text = new TextDecoder().decode(buffer.subarray(0, Math.min(length, maxBytes)), { stream: truncated });
    return { text, bytes: Math.max(info.size, length), truncated };
  } finally {
    await handle.close();
  }
}
