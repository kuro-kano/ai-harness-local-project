import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RestoreResponse, SnapshotChangesResponse, SnapshotDto, SnapshotSession } from '@harness/shared';
import { event, taskDetail } from './events.ts';
import { errorResponse, renderApp, signedInApi } from './utils.tsx';

const main: SnapshotSession = { id: 's1', role: 'main', key: 'main', taskId: 't1', taskTitle: 'แก้ README' };
const snapshot = (id: string, overrides: Partial<SnapshotDto> = {}): SnapshotDto => ({ id, takenAt: Number(id), sessionId: 's1', files: 3, skipped: [], skippedCount: 0, session: main, ...overrides });
const NEWEST = '1766150000002';
const OLDER = '1766150000001';

const CHANGES: SnapshotChangesResponse = {
  changes: [
    { path: 'src/a.ts', change: 'deleted' },
    { path: 'src/b.ts', change: 'deleted' },
    { path: 'README.md', change: 'changed' },
    { path: 'new.ts', change: 'added' },
  ],
  total: { deleted: 2, changed: 1, added: 1 },
};

type State = { snapshots: SnapshotDto[]; busy: SnapshotSession[]; changes: SnapshotChangesResponse };
function open(path = '/workspaces/demo/undo', state: Partial<State> = {}, extra: Parameters<typeof signedInApi>[0] = {}) {
  const now: State = { snapshots: [snapshot(NEWEST), snapshot(OLDER, { sessionId: null, session: null })], busy: [], changes: CHANGES, ...state };
  const calls = signedInApi({
    'GET /workspaces/demo/snapshots': () => ({ snapshots: now.snapshots, busy: now.busy }),
    [`GET /workspaces/demo/snapshots/${NEWEST}`]: () => now.changes,
    [`GET /workspaces/demo/snapshots/${OLDER}`]: { changes: [], total: { deleted: 0, changed: 0, added: 0 } },
    [`POST /workspaces/demo/snapshots/${NEWEST}/restore`]: { restored: 2, failed: [], savedAs: '1766150000003' } satisfies RestoreResponse,
    ...extra,
  });
  return { ...renderApp(path), now, posts: () => calls.filter((c) => c.method === 'POST') };
}
const box = (name: string | RegExp) => screen.findByRole('checkbox', { name });
const states = () => screen.getAllByRole('checkbox').map((b) => [b.closest('label')!.textContent, (b as HTMLInputElement).checked]);

describe('the undo screen', () => {
  it('opens from the ⋯ of a session and leads back to the task', async () => {
    const { user, router } = open('/tasks/t1', {}, { 'GET /tasks/t1': taskDetail(), 'GET /sessions/s1/events': { events: [], hasMore: false } });
    await user.click(await screen.findByRole('button', { name: 'รายละเอียดของ main' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('link', { name: 'ย้อนไฟล์' }));
    expect(await screen.findByRole('heading', { name: 'ย้อนไฟล์' })).toBeInTheDocument();
    expect(router.state.location.pathname + router.state.location.search).toBe('/workspaces/demo/undo?task=t1');
    const times = within(await screen.findByRole('navigation', { name: 'จุดย้อน' }));
    await user.click(times.getAllByRole('link')[1]!);
    expect(screen.getByRole('link', { name: 'กลับไปที่งาน' })).toHaveAttribute('href', '/tasks/t1');
  });

  it('shows the newest time first, with the deleted files picked', async () => {
    open();
    const times = within(await screen.findByRole('navigation', { name: 'จุดย้อน' }));
    expect(times.getAllByRole('link').map((l) => [l.textContent?.replace(/^.*?(?=ก่อน)/, ''), l.getAttribute('aria-current')])).toEqual([
      ['ก่อน turn ของ mainแก้ README', 'true'],
      ['ก่อนย้อนไฟล์', null],
    ]);
    await box('src/a.ts');
    expect(states()).toEqual([
      ['ถูกลบ 2', true], ['src/a.ts', true], ['src/b.ts', true],
      ['ถูกแก้ 1', false], ['README.md', false],
      ['เพิ่มใหม่ 1', false], ['new.ts', false],
    ]);
    expect(screen.getByRole('button', { name: 'ย้อน 2 ไฟล์' })).toBeEnabled();
    expect(screen.queryByText(/จะถูกลบ/)).not.toBeInTheDocument();
  });

  it('restores what is picked, says so, and shows what is left', async () => {
    const { user, now, posts } = open();
    await user.click(await box('src/b.ts'));
    const group = await box(/^ถูกลบ/);
    expect(group).not.toBeChecked();
    expect((group as HTMLInputElement).indeterminate).toBe(true);
    await user.click(await box('README.md'));
    await user.click(await box(/^เพิ่มใหม่/));
    expect(screen.getByText('1 ไฟล์ในนี้จะถูกลบ')).toBeInTheDocument();
    now.changes = { changes: [{ path: 'src/b.ts', change: 'deleted' }], total: { deleted: 1, changed: 0, added: 0 } };
    now.snapshots = [snapshot('1766150000003', { sessionId: null, session: null }), ...now.snapshots];
    await user.click(screen.getByRole('button', { name: 'ย้อน 3 ไฟล์' }));
    expect(await screen.findByText('ย้อนแล้ว 2 ไฟล์')).toBeInTheDocument();
    expect(posts()).toEqual([{ method: 'POST', path: `/workspaces/demo/snapshots/${NEWEST}/restore`, body: { paths: ['src/a.ts', 'README.md', 'new.ts'] } }]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays on the time that was restored, although the restore made a newer one', async () => {
    const { user, now, posts } = open();
    await box('src/a.ts');
    now.snapshots = [snapshot('1766150000003', { sessionId: null, session: null }), ...now.snapshots];
    now.changes = { changes: [], total: { deleted: 0, changed: 0, added: 0 } };
    await user.click(screen.getByRole('button', { name: 'ย้อน 2 ไฟล์' }));
    expect(await screen.findByText('ไฟล์ตอนนี้ตรงกับตอนนั้น')).toBeInTheDocument();
    expect(screen.getByText('ย้อนแล้ว 2 ไฟล์')).toBeInTheDocument();
    const links = within(screen.getByRole('navigation', { name: 'จุดย้อน' })).getAllByRole('link');
    expect(links.map((l) => l.getAttribute('aria-current'))).toEqual([null, 'true', null]);
    expect(posts()).toHaveLength(1);
  });

  it('names the files that did not come back, and why', async () => {
    const failed = [{ path: 'conf', reason: 'folder' }, { path: 'big.bin', reason: 'unsaved' }];
    const { user } = open(undefined, {}, { [`POST /workspaces/demo/snapshots/${NEWEST}/restore`]: { restored: 0, failed, savedAs: '1766150000003' } });
    await box('src/a.ts');
    await user.click(screen.getByRole('button', { name: 'ย้อน 2 ไฟล์' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('อีก 2 ไฟล์ยังเหมือนเดิม');
    expect(alert).toHaveTextContent('conf ไม่ได้ย้อน เพราะตอนนี้มีโฟลเดอร์ชื่อนี้');
    expect(alert).toHaveTextContent('big.bin ไม่ได้ย้อน เพราะไฟล์ที่อยู่ตรงนั้นตอนนี้เก็บไว้ก่อนไม่ได้');
  });

  it('waits while a session is writing there, and is free again when it is done', async () => {
    const { now, refresh } = open(undefined, { busy: [main] });
    await box('src/a.ts');
    expect(screen.getByRole('button', { name: 'ย้อน 2 ไฟล์' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'main ของงาน แก้ README' })).toHaveAttribute('href', '/tasks/t1');
    now.busy = [];
    await refresh();
    await waitFor(() => expect(screen.getByRole('button', { name: 'ย้อน 2 ไฟล์' })).toBeEnabled());
  });

  it('says that a session is writing there also while nothing has changed yet', async () => {
    open(undefined, { busy: [main], changes: { changes: [], total: { deleted: 0, changed: 0, added: 0 } } });
    expect(await screen.findByText('ไฟล์ตอนนี้ตรงกับตอนนั้น')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('ยังย้อนไม่ได้ เพราะมี session ที่แก้ไฟล์ได้กำลังทำงานที่นี่: main ของงาน แก้ README');
  });

  it('keeps the picks when app refuses', async () => {
    const { user } = open(undefined, {}, { [`POST /workspaces/demo/snapshots/${NEWEST}/restore`]: () => errorResponse(409, 'workspace_busy') });
    await user.click(await box('src/b.ts'));
    await user.click(screen.getByRole('button', { name: 'ย้อน 1 ไฟล์' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ย้อนไม่ได้: มี session ที่แก้ไฟล์ได้กำลังทำงานใน workspace นี้');
    expect(await box('src/b.ts')).not.toBeChecked();
  });

  it('says what is not in it, and how many files it does not show', async () => {
    open(undefined, {
      snapshots: [snapshot(NEWEST, { skipped: [{ path: 'big.bin', reason: 'size', bytes: 60 * 1024 * 1024 }, { path: 'lib/', reason: 'repository' }], skippedCount: 3 })],
      changes: { ...CHANGES, total: { deleted: 2500, changed: 1, added: 1 } },
    });
    expect(await screen.findByText(/ที่นี่ไม่มีไฟล์ที่ .gitignore ยกเว้นไว้/)).toBeInTheDocument();
    expect(screen.getByText('ตอนนั้นมีอีก 3 รายการที่เก็บไม่ได้')).toBeInTheDocument();
    expect(screen.getByText('big.bin').closest('li')).toHaveTextContent('big.bin ใหญ่เกิน 50 MB (60 MB)');
    expect(screen.getByText('lib/').closest('li')).toHaveTextContent('lib/ มี repository ของตัวเอง');
    expect(screen.getByText('และอีก 1 รายการ')).toBeInTheDocument();
    expect(await screen.findByText(/แสดง 2,000 จาก 2,502 ไฟล์/)).toBeInTheDocument();
  });

  it('says when there is nothing yet, and when it cannot load', async () => {
    const first = open(undefined, { snapshots: [] });
    expect(await screen.findByText('ยังไม่มีจุดย้อน')).toBeInTheDocument();
    first.unmount();
    const gone = open(`/workspaces/demo/undo?at=${NEWEST}`, {}, { [`GET /workspaces/demo/snapshots/${NEWEST}`]: () => errorResponse(404, 'snapshot_not_found') });
    expect(await screen.findByRole('alert')).toHaveTextContent('เทียบไฟล์ไม่ได้: ไม่มีจุดย้อนนี้แล้ว');
    gone.unmount();
    open(undefined, {}, { 'GET /workspaces/demo/snapshots': () => errorResponse(503, 'runner_offline') });
    expect(await screen.findByRole('alert')).toHaveTextContent('โหลดจุดย้อนไม่ได้: runner ไม่ได้เชื่อมต่อ');
  });

  it('the transcript says that a turn has none', async () => {
    open('/tasks/t1', {}, {
      'GET /tasks/t1': taskDetail(),
      'GET /sessions/s1/events': {
        events: [event(1, 'harness.snapshot_failed', { reason: 'timeout', message: 'x' }), event(2, 'harness.snapshot_failed', { reason: 'failed', message: 'git write-tree failed' })],
        hasMore: false,
      },
    });
    expect(await screen.findByText(/turn นี้ไม่มีจุดย้อนไฟล์ เพราะเก็บไฟล์ไม่เสร็จใน 30 วินาที/)).toBeInTheDocument();
    expect(screen.getByText(/turn นี้ไม่มีจุดย้อนไฟล์ เพราะเก็บไฟล์ไม่ได้: git write-tree failed/)).toBeInTheDocument();
  });
});
