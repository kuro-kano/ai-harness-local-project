import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { folderProblem, mountAt, unwritableFolders } from '@harness/shared/folders';

/** The start-up check of the bind-mounted folders (DESIGN.md "Security & Docker บน Windows"). */

// Read from the runner and app containers on 2026-12-11, after Docker Desktop started them before
// WSL shared the folders: the runner kept the placeholders; app crashed, restarted and got the real ones.
const RUNNER_MOUNTINFO = [
  '1173 1172 0:120 / / rw,relatime master:396 - overlay overlay rw,lowerdir=/x,upperdir=/y,workdir=/z',
  '1197 1173 0:34 /docker-desktop-bind-mounts/Ubuntu/1782ea696e55fc5d3fd314f98fa7aae522d4fb1fa4c1d04d1e4a82c7df94dd62 /sessions rw,relatime - tmpfs none rw',
  '1198 1173 0:34 /docker-desktop-bind-mounts/Ubuntu/705469c0d8fa610580b9ade80ec58b2dd21215fa40e02671014e2006414799c1 /workspaces rw,relatime - tmpfs none rw',
].join('\n');
const APP_MOUNTINFO = '1268 1259 8:80 /home/kaano/harness/data /data rw,relatime - ext4 /dev/sdf rw,discard,errors=remount-ro,data=ordered\n';

describe('mountAt', () => {
  it('finds the mount at a folder: its root, type and source', () => {
    expect(mountAt(RUNNER_MOUNTINFO, '/workspaces')).toEqual({
      root: '/docker-desktop-bind-mounts/Ubuntu/705469c0d8fa610580b9ade80ec58b2dd21215fa40e02671014e2006414799c1',
      mountPoint: '/workspaces',
      fsType: 'tmpfs',
      source: 'none',
    });
    expect(mountAt(APP_MOUNTINFO, '/data')).toMatchObject({ root: '/home/kaano/harness/data', fsType: 'ext4', source: '/dev/sdf' });
  });

  it('null for a folder that is no mount point; the last of stacked mounts; escaped spaces', () => {
    expect(mountAt(RUNNER_MOUNTINFO, '/data')).toBeNull();
    expect(mountAt(RUNNER_MOUNTINFO, '/')).toMatchObject({ fsType: 'overlay' });
    const stacked = `${APP_MOUNTINFO}1300 1268 0:40 / /data rw - tmpfs tmpfs rw\n`;
    expect(mountAt(stacked, '/data')).toMatchObject({ fsType: 'tmpfs' });
    expect(mountAt('5 1 8:1 /my\\040files /my\\040files rw - ext4 /dev/sda rw', '/my files')).toMatchObject({ root: '/my files' });
    expect(mountAt('garbage\n\n', '/data')).toBeNull();
  });
});

describe('folderProblem', () => {
  const placeholder = { uid: 0, gid: 0, mode: 0o40755 };

  it("Docker Desktop's empty placeholder says what happened and that Docker starts the container again", () => {
    const text = folderProblem({ dir: '/workspaces', owner: placeholder, mount: mountAt(RUNNER_MOUNTINFO, '/workspaces'), uid: 1000, gid: 1000 });
    expect(text).toContain('/workspaces cannot be written by uid 1000:1000 (owner 0:0, mode 755; mounted from /docker-desktop-bind-mounts/Ubuntu/');
    expect(text).toContain('Docker Desktop mounted an empty placeholder');
    expect(text).toContain('docker compose up -d --force-recreate');
  });

  it('a folder of another user, a missing one, and one that only lacks the permission', () => {
    const mount = mountAt(APP_MOUNTINFO, '/data');
    const root = folderProblem({ dir: '/data', owner: placeholder, mount, uid: 1000, gid: 1000 });
    expect(root).toContain('mounted from /home/kaano/harness/data (ext4)');
    expect(root).toContain('belongs to another user');
    expect(root).not.toContain('Docker Desktop');
    expect(folderProblem({ dir: '/data', owner: null, mount: null, uid: 1000, gid: 1000 })).toBe(
      '/data cannot be written by uid 1000:1000 (it does not exist). Make it writable for uid 1000 on the host.',
    );
    expect(folderProblem({ dir: '/data', owner: { uid: 1000, gid: 1000, mode: 0o40555 }, mount: null, uid: 1000, gid: 1000 })).toBe(
      '/data cannot be written by uid 1000:1000 (owner 1000:1000, mode 555). Make it writable for uid 1000 on the host.',
    );
  });
});

describe('unwritableFolders', () => {
  const made: string[] = [];
  const tempDir = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'harness-folders-'));
    made.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const dir of made.splice(0)) {
      await chmod(dir, 0o755).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('nothing for folders that can be written; a missing one is created, as app would', async () => {
    const dir = await tempDir();
    const missing = path.join(dir, 'agents');
    expect(await unwritableFolders([dir, missing])).toEqual([]);
    expect((await stat(missing)).isDirectory()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('a folder without write permission, with its owner and mode', async () => {
    const dir = await tempDir();
    const locked = path.join(dir, 'workspaces');
    await unwritableFolders([locked]);
    await chmod(locked, 0o555);
    const problems = await unwritableFolders([dir, locked]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${locked} cannot be written by uid ${process.getuid!()}`);
    expect(problems[0]).toContain('mode 555');
  });

  it("Docker Desktop's placeholder, as the runner saw it", async () => {
    const problems = await unwritableFolders(['/workspaces', '/sessions'], {
      create: async () => {},
      access: () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })),
      stat: async () => ({ uid: 0, gid: 0, mode: 0o40755 }),
      mountinfo: async () => RUNNER_MOUNTINFO,
      uid: 1000,
      gid: 1000,
    });
    expect(problems).toHaveLength(2);
    for (const problem of problems) expect(problem).toContain('Docker Desktop mounted an empty placeholder');
  });
});
