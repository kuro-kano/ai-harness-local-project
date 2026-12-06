import { createHash } from 'node:crypto';
import { v7 } from 'uuid';

/** Time-ordered ids for entity rows. */
export function newId(): string {
  return v7();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
