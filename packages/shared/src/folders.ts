import { constants } from 'node:fs';
import { access, mkdir, readFile, stat } from 'node:fs/promises';

/**
 * The start-up check of the bind-mounted folders (DESIGN.md "Security & Docker บน Windows").
 * Node only: imported as `@harness/shared/folders`, never from the package's main entry, which the
 * browser loads too.
 */

/** One line of /proc/self/mountinfo, for the mount at a folder. */
export type MountEntry = { root: string; mountPoint: string; fsType: string; source: string };

/** Docker Desktop's folder for bind mounts from a WSL distro, inside its VM. */
const DOCKER_DESKTOP_BIND = '/docker-desktop-bind-mounts/';

/** mountinfo writes a space, tab, newline and backslash as an octal escape. */
const unescape = (field: string) => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));

/**
 * The mount at `dir` from the text of /proc/self/mountinfo: the last one, which hides any below it.
 * Null when `dir` is not a mount point (a plain folder, as in development).
 */
export function mountAt(mountinfo: string, dir: string): MountEntry | null {
  let found: MountEntry | null = null;
  for (const line of mountinfo.split('\n')) {
    // ID parent major:minor root mount-point options [optional fields...] - fstype source super-options
    const [left, right] = line.split(' - ');
    if (left === undefined || right === undefined) continue;
    const fields = left.split(' ');
    const [fsType, source] = right.split(' ');
    if (fields.length < 6 || fsType === undefined || source === undefined) continue;
    const mountPoint = unescape(fields[4]!);
    if (mountPoint === dir) found = { root: unescape(fields[3]!), mountPoint, fsType, source: unescape(source) };
  }
  return found;
}

/** What is known about a folder this process cannot write. */
export type FolderState = {
  dir: string;
  /** Null when the folder does not exist. */
  owner: { uid: number; gid: number; mode: number } | null;
  mount: MountEntry | null;
  uid: number;
  gid: number;
};

/**
 * Why the folder cannot be used, and what helps, for the log. Docker Desktop's empty placeholder
 * (a root-owned tmpfs where the bind mount should be) has its own text: it means Docker started the
 * container before WSL shared the folder, and a later start finds it.
 */
export function folderProblem({ dir, owner, mount, uid, gid }: FolderState): string {
  const mode = owner ? (owner.mode & 0o7777).toString(8) : '';
  const facts = [
    owner ? `owner ${owner.uid}:${owner.gid}, mode ${mode}` : 'it does not exist',
    mount ? `mounted from ${mount.root === '/' ? mount.source : mount.root} (${mount.fsType})` : null,
  ].filter((f) => f !== null);
  const head = `${dir} cannot be written by uid ${uid}:${gid} (${facts.join('; ')}).`;
  if (mount && mount.fsType === 'tmpfs' && mount.root.startsWith(DOCKER_DESKTOP_BIND)) {
    return (
      `${head} Docker Desktop mounted an empty placeholder: it started this container before WSL shared the folder ` +
      '(after Windows starts or Docker Desktop restarts). Exiting, so that Docker starts the container again once the folder is there. ' +
      'If it keeps restarting, run "docker compose up -d --force-recreate" in ~/harness.'
    );
  }
  if (owner && owner.uid !== uid) {
    return `${head} The folder belongs to another user: on the host, make it yours (it must be uid ${uid}), or create it before "docker compose up" so that Docker does not create it as root.`;
  }
  return `${head} Make it writable for uid ${uid} on the host.`;
}

type Probe = {
  /** Creates a missing folder, as app and runner would anyway; never fails. */
  create: (dir: string) => Promise<void>;
  /** Resolves when the folder can be written and entered. */
  access: (dir: string) => Promise<void>;
  stat: (dir: string) => Promise<{ uid: number; gid: number; mode: number }>;
  mountinfo: () => Promise<string>;
  uid: number;
  gid: number;
};

const realProbe = (): Probe => ({
  create: (dir) => mkdir(dir, { recursive: true }).then(
    () => {},
    () => {},
  ),
  access: (dir) => access(dir, constants.W_OK | constants.X_OK),
  stat: (dir) => stat(dir),
  mountinfo: () => readFile('/proc/self/mountinfo', 'utf8').catch(() => ''),
  uid: process.getuid?.() ?? -1,
  gid: process.getgid?.() ?? -1,
});

/**
 * The folders of `dirs` that this process cannot write, each with the reason (`folderProblem`).
 * Empty when all of them can be written. A missing folder is created first (in development app
 * creates `data/` and `agents/` itself); a mount point always exists, also as a placeholder.
 * app and runner exit at start when the list is not empty.
 */
export async function unwritableFolders(dirs: readonly string[], probe: Probe = realProbe()): Promise<string[]> {
  const problems: string[] = [];
  let mountinfo: string | null = null;
  for (const dir of dirs) {
    await probe.create(dir);
    try {
      await probe.access(dir);
      continue;
    } catch {
      // Below: what the folder is.
    }
    const owner = await probe.stat(dir).then(
      ({ uid, gid, mode }) => ({ uid, gid, mode }),
      () => null,
    );
    mountinfo ??= await probe.mountinfo();
    problems.push(folderProblem({ dir, owner, mount: mountAt(mountinfo, dir), uid: probe.uid, gid: probe.gid }));
  }
  return problems;
}
