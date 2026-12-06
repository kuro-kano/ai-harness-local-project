import { z } from 'zod';

/**
 * Workspace folder names: one path segment, lowercase, so a name can never climb out
 * of the workspaces root and means the same folder on Linux and Windows mounts.
 */
export const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const WorkspaceName = z
  .string()
  .regex(WORKSPACE_NAME_RE, 'use 1-64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit');
export type WorkspaceName = z.infer<typeof WorkspaceName>;
