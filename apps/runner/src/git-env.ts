/**
 * What every git that the runner starts by itself on a workspace gets (DESIGN.md "runner ↔ app" and
 * "ย้อนไฟล์ (undo)"). Agents write the workspace, also its `.git`, so nothing in there may name a
 * program for this git to run, or lead it elsewhere. `git init` of a new folder is the one exception:
 * there is no repository yet.
 */
export const GIT_SETTINGS = [
  'core.fsmonitor=false',
  'core.hooksPath=/dev/null',
  'diff.ignoreSubmodules=all',
  'submodule.recurse=false',
  // Old snapshots are pruned by the runner, one thing at a time.
  'gc.auto=0',
  'maintenance.auto=false',
].flatMap((setting) => ['-c', setting]);

export type GitPlace = {
  gitDir: string;
  workTree: string;
  /** PATH of the runner, where git is found. */
  searchPath: string | undefined;
  home: string | undefined;
};

/**
 * Built from nothing, so no GIT_* variable of the runner gets through: the repository and the files
 * are the ones named here, no system or global config or attributes, and no transport and no fetch of
 * a missing object, for which a partial clone names the program (`remote.<name>.uploadpack`,
 * `core.sshCommand`, an `ext::` address).
 */
export function gitEnv({ gitDir, workTree, searchPath, home }: GitPlace): Record<string, string> {
  return {
    ...(searchPath !== undefined && { PATH: searchPath }),
    ...(home !== undefined && { HOME: home }),
    LANG: 'C.UTF-8',
    GIT_DIR: gitDir,
    GIT_WORK_TREE: workTree,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  };
}
