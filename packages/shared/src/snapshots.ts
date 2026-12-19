import { z } from 'zod';

/** Undo (DESIGN.md "ย้อนไฟล์ (undo)"): what the runner keeps of a workspace, and what changed since. */

/** When it was taken, in milliseconds. One workspace never has two of the same time. */
export const SnapshotId = z.string().regex(/^\d{13}$/);

/**
 * Why a file is not in a snapshot: it is too large (`size`), cannot be read, has a name that git or
 * JSON cannot hold, or is a folder with a git repository of its own.
 */
export const SkippedReason = z.enum(['size', 'unreadable', 'name', 'repository']);
export const SkippedFile = z.strictObject({ path: z.string(), reason: SkippedReason, bytes: z.number().int().nonnegative().optional() });
export type SkippedFile = z.infer<typeof SkippedFile>;

/** Larger files are not saved, and named in `skipped`. */
export const SNAPSHOT_MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Snapshots of one workspace. Past that the oldest are deleted. */
export const SNAPSHOTS_KEPT = 50;
/** Files that one answer lists. */
export const SNAPSHOT_MAX_CHANGES = 2000;
const MAX_SKIPPED = 100;

export const SnapshotInfo = z.strictObject({
  id: SnapshotId,
  takenAt: z.number().int(),
  /** The session whose turn came after it; null for one that a restore took. */
  sessionId: z.string().nullable(),
  /** Files in it. */
  files: z.number().int().nonnegative(),
  /** The first of the files that are not in it. */
  skipped: z.array(SkippedFile).max(MAX_SKIPPED),
  skippedCount: z.number().int().nonnegative(),
});
export type SnapshotInfo = z.infer<typeof SnapshotInfo>;
/** For the runner, which makes the list. */
export const firstSkipped = (skipped: readonly SkippedFile[]) => skipped.slice(0, MAX_SKIPPED);

/** Since the snapshot. Restoring a file that is `added` deletes it. */
export const FileChange = z.enum(['deleted', 'changed', 'added']);
export type FileChange = z.infer<typeof FileChange>;

export const SnapshotChanges = z.strictObject({
  /** Deleted files first, then changed, then added ones, by path. */
  changes: z.array(z.strictObject({ path: z.string(), change: FileChange })).max(SNAPSHOT_MAX_CHANGES),
  /** Of every kind, also those beyond the limit. */
  total: z.strictObject({ deleted: z.number().int(), changed: z.number().int(), added: z.number().int() }),
});
export type SnapshotChanges = z.infer<typeof SnapshotChanges>;

/**
 * Why a file was not restored: what stands there now is in no snapshot, so it would be lost
 * (`unsaved`); a folder with other files stands there (`folder`); or writing it did not work.
 */
export const RestoreProblem = z.enum(['unsaved', 'folder', 'failed']);
export type RestoreProblem = z.infer<typeof RestoreProblem>;

export const RestorePaths = z.array(z.string().min(1)).min(1).max(SNAPSHOT_MAX_CHANGES);
export const RestoreResult = z.strictObject({
  /** Files that are now as they were. */
  restored: z.number().int().nonnegative(),
  failed: z.array(z.strictObject({ path: z.string(), reason: RestoreProblem })),
  /** The snapshot of how the files were before. */
  savedAs: SnapshotId,
});
export type RestoreResult = z.infer<typeof RestoreResult>;
