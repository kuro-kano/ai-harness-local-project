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

const ChangeCounts = z.strictObject({ deleted: z.number().int(), changed: z.number().int(), added: z.number().int() });

export const SnapshotChanges = z.strictObject({
  /** Deleted files first, then changed, then added ones, by path. */
  changes: z.array(z.strictObject({ path: z.string(), change: FileChange })).max(SNAPSHOT_MAX_CHANGES),
  /** Of every kind, also those beyond the limit. */
  total: ChangeCounts,
});
export type SnapshotChanges = z.infer<typeof SnapshotChanges>;

/** The first file in the order of SnapshotChanges, and how many there are. No file: null and zeros. */
export const ChangeSummary = ChangeCounts.extend({ first: z.string().nullable() });
export type ChangeSummary = z.infer<typeof ChangeSummary>;

/** A snapshot on the list, with what it is good for. */
export const ListedSnapshot = SnapshotInfo.extend({
  /** What choosing it undoes: the changes from it to the next snapshot, and from the newest one to the files now. */
  next: ChangeSummary,
  /** Files that are not as they are now: as many as a comparison finds. */
  differs: z.number().int().nonnegative(),
});
export type ListedSnapshot = z.infer<typeof ListedSnapshot>;

/**
 * Why a file was not restored: what stands there now is in no snapshot, so it would be lost
 * (`unsaved`); a folder with other files stands there (`folder`); or writing it did not work.
 */
export const RestoreProblem = z.enum(['unsaved', 'folder', 'failed']);
export type RestoreProblem = z.infer<typeof RestoreProblem>;

/** What a restore wrote: the content of a file before and after, as git's mode and blob id. Null: no such file. */
export const WrittenFile = z.strictObject({ path: z.string(), before: z.string().nullable(), after: z.string().nullable() });
export type WrittenFile = z.infer<typeof WrittenFile>;

export const RestorePaths = z.array(z.string().min(1)).min(1).max(SNAPSHOT_MAX_CHANGES);
export const RestoreResult = z.strictObject({
  /** Files that are now as they were. */
  restored: z.number().int().nonnegative(),
  failed: z.array(z.strictObject({ path: z.string(), reason: RestoreProblem })),
  /** The snapshot of how the files were before. */
  savedAs: SnapshotId,
  /** Of the snapshot that was restored, as in SnapshotInfo. */
  sessionId: z.string().nullable(),
  takenAt: z.number().int(),
  /** Every file that is not as it was before, by path; also one that only stood in the way of another. */
  written: z.array(WrittenFile),
});
export type RestoreResult = z.infer<typeof RestoreResult>;

/** Paths that a session gets to read. The rest is a number. */
export const RESTORE_NOTICE_MAX_PATHS = 50;

/** What a session is told that the user restored since its last message, and what the transcript shows of it. */
export const RestoreNotice = z.object({
  /** To how the files were when, as the session reads it: "before turn 4". More than one after several restores. */
  from: z.array(z.string()).min(1),
  files: z.array(z.object({ path: z.string(), change: z.enum(['brought_back', 'changed_back', 'deleted']) })).min(1).max(RESTORE_NOTICE_MAX_PATHS),
  /** Also those that are not in `files`. */
  total: z.number().int().positive(),
});
export type RestoreNotice = z.infer<typeof RestoreNotice>;
