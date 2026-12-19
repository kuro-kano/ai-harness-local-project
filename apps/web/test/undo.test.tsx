import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RestoreResponse, SnapshotChangesResponse, SnapshotDto, SnapshotSession } from '@harness/shared';
import { event, taskDetail } from './events.ts';
import { errorResponse, renderApp, signedInApi } from './utils.tsx';

const main: SnapshotSession = { id: 's1', role: 'main', key: 'main', taskId: 't1', taskTitle: 'แก้ README' };
const next = (first: string | null, deleted: number, changed: number, added: number) => ({ first, deleted, changed, added });
const snapshot = (id: string, overrides: Partial<SnapshotDto> = {}): SnapshotDto => ({
  id, takenAt: Number(id), sessionId: 's1', files: 3, skipped: [], skippedCount: 0, next: next('src/a.ts', 2, 0, 0), differs: 4,
  session: main, message: { origin: 'user', text: 'ลบไฟล์เก่า' }, restore: null, ...overrides,
});
/** One that a restore took. */
const saved = (id: string, overrides: Partial<SnapshotDto> = {}) => snapshot(id, { sessionId: null, session: null, message: null, ...overrides });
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
  const now: State = { snapshots: [snapshot(NEWEST), saved(OLDER)], busy: [], changes: CHANGES, ...state };
  const calls = signedInApi({
    'GET /workspaces/demo/snapshots': () => ({ snapshots: now.snapshots, busy: now.busy }),
    [`GET /workspaces/demo/snapshots/${NEWEST}`]: () => now.changes,
    [`GET /workspaces/demo/snapshots/${OLDER}`]: { changes: [], total: { deleted: 0, changed: 0, added: 0 } },
    [`POST /workspaces/demo/snapshots/${NEWEST}/restore`]: { restored: 2, failed: [], savedAs: '1766150000003' } satisfies RestoreResponse,
    ...extra,
  });
  return { ...renderApp(path), now, posts: () => calls.filter((c) => c.method === 'POST') };
}
const points = async () => within(await screen.findByRole('navigation', { name: 'จุดย้อน' })).getAllByRole('link');
/** A row as its three texts: what it undoes, the line below, and how many files are different now. */
const texts = (row: HTMLElement) => [...row.querySelectorAll(':scope > span:first-child > span, :scope > span:last-child')].map((span) => span.textContent);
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

  it('opens on the newest point, with the deleted files picked', async () => {
    open();
    expect(await screen.findByText(/^เลือกจุดเวลา แล้วเลือกไฟล์ที่จะเอากลับไปเป็นแบบตอนนั้น/)).toBeInTheDocument();
    expect(screen.getByText('demo')).toBeInTheDocument();
    expect((await points()).map((l) => l.getAttribute('aria-current'))).toEqual(['true', null]);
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
    now.snapshots = [saved('1766150000003'), ...now.snapshots];
    await user.click(screen.getByRole('button', { name: 'ย้อน 3 ไฟล์' }));
    expect(await screen.findByText('ย้อนแล้ว 2 ไฟล์')).toBeInTheDocument();
    expect(posts()).toEqual([{ method: 'POST', path: `/workspaces/demo/snapshots/${NEWEST}/restore`, body: { paths: ['src/a.ts', 'README.md', 'new.ts'] } }]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays on the time that was restored, although the restore made a newer one', async () => {
    const { user, now, posts } = open();
    await box('src/a.ts');
    now.snapshots = [saved('1766150000003'), ...now.snapshots];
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

describe('the list of points', () => {
  afterEach(() => void vi.useRealTimers());
  const NOW = new Date(2026, 11, 20, 10, 0);
  const at = (day: number, hour: number, minute: number) => String(new Date(2026, 11, day, hour, minute).getTime());
  /** Opens the screen with these points, newest first, at ten in the morning of the 20th. */
  function show(snapshots: SnapshotDto[], path = '/workspaces/demo/undo') {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const none: SnapshotChangesResponse = { changes: [], total: { deleted: 0, changed: 0, added: 0 } };
    return open(path, { snapshots }, Object.fromEntries(snapshots.map((s) => [`GET /workspaces/demo/snapshots/${s.id}`, none])));
  }

  it('says what choosing one undoes', async () => {
    show([
      snapshot(at(20, 9, 9), { next: next(null, 0, 0, 0), differs: 0 }),
      snapshot(at(20, 9, 8), { next: next('hello-world.py', 0, 0, 1) }),
      snapshot(at(20, 9, 7), { next: next('src/lib/app.ts', 0, 3, 0) }),
      snapshot(at(20, 9, 6), { next: next('old.txt', 1, 0, 0) }),
      snapshot(at(20, 9, 5), { next: next('src/app.ts', 1, 1, 2) }),
      snapshot(at(20, 9, 4), { next: next('app.ts', 0, 1, 1500), differs: 1501 }),
    ]);
    const rows = await points();
    expect(rows.map((row) => [texts(row)[0], texts(row)[2]])).toEqual([
      ['ไม่มีไฟล์เปลี่ยนหลังจุดนี้', 'เหมือนตอนนี้'],
      ['ก่อนเพิ่ม hello-world.py', 'ต่าง 4 ไฟล์'],
      ['ก่อนแก้ app.ts และอีก 2 ไฟล์', 'ต่าง 4 ไฟล์'],
      ['ก่อนลบ old.txt', 'ต่าง 4 ไฟล์'],
      ['ก่อนเปลี่ยน app.ts และอีก 3 ไฟล์', 'ต่าง 4 ไฟล์'],
      ['ก่อนเปลี่ยน app.ts และอีก 1,500 ไฟล์', 'ต่าง 1,501 ไฟล์'],
    ]);
    expect(within(rows[2]!).getByText(/app.ts/)).toHaveAttribute('title', 'src/lib/app.ts');
  });

  it('says when, for whom, and what began the turn', async () => {
    const worker: SnapshotSession = { ...main, id: 's2', role: 'worker', key: 'w1', taskTitle: 'Hello demo' };
    show([
      snapshot(at(20, 9, 5), { message: { origin: 'user', text: 'สร้างไฟล์ hello-world.py หน่อย' } }),
      snapshot(at(20, 9, 4), { session: worker, message: { origin: 'plan', text: 'You are to build it.', planVersion: 2 } }),
      snapshot(at(20, 9, 3), { message: { origin: 'harness', text: 'The session was interrupted. Continue where you left off.' } }),
      snapshot(at(20, 9, 3), { session: worker, message: { origin: 'main', type: 'brief', text: 'Read the code.' } }),
      snapshot(at(20, 9, 3), { message: { origin: 'worker', from: [{ type: 'report', key: 'w1', status: 'done' }], text: '<worker_report key="w1"' } }),
      snapshot(at(20, 9, 2), { message: null }),
      snapshot(at(20, 9, 1), { session: null, message: null }),
      saved(at(20, 9, 0)),
    ]);
    const notes = [
      '09:05 · main ในงาน แก้ README · “สร้างไฟล์ hello-world.py หน่อย”',
      '09:04 · w1 ในงาน Hello demo · prompt จากแผน v2',
      '09:03 · main ในงาน แก้ README · ให้ทำต่อจากที่ค้างไว้',
      '09:03 · w1 ในงาน Hello demo · brief จาก main',
      '09:03 · main ในงาน แก้ README · report จาก w1',
      '09:02 · main ในงาน แก้ README',
      '09:01 · session ที่ลบไปแล้ว',
      '09:00 · เก็บไว้ก่อนย้อนไฟล์',
    ];
    const rows = await points();
    expect(rows.map((row) => texts(row)[1])).toEqual(notes);
    // It is cut to one line, so the whole of it is in the title.
    expect(screen.getByTitle(notes[0]!)).toHaveClass('truncate');
    expect(texts(rows[7]!)[0]).toBe('ก่อนลบ a.ts และอีก 1 ไฟล์');
  });

  it('a point before a restore says where that went, also when a turn had it first', async () => {
    const restore = (to: string, files: number) => ({ to: Number(to), files });
    show([
      saved(at(20, 0, 5), { restore: restore(at(19, 22, 38), 1) }),
      saved(at(19, 22, 39), { restore: restore(at(19, 22, 38), 3) }),
      snapshot(at(19, 22, 38), { restore: restore(at(17, 8, 0), 1200) }),
    ]);
    expect((await points()).map((row) => texts(row).slice(0, 2))).toEqual([
      ['ก่อนย้อนไปจุด 19 ธ.ค. 22:38', '00:05 · ย้อน 1 ไฟล์ · เลือกเพื่อยกเลิกการย้อนครั้งนั้น'],
      ['ก่อนย้อนไปจุด 22:38', '22:39 · ย้อน 3 ไฟล์ · เลือกเพื่อยกเลิกการย้อนครั้งนั้น'],
      ['ก่อนย้อนไปจุด 17 ธ.ค. 08:00', '22:38 · ย้อน 1,200 ไฟล์ · เลือกเพื่อยกเลิกการย้อนครั้งนั้น'],
    ]);
  });

  it('has a heading for every day', async () => {
    show([snapshot(at(20, 9, 0)), snapshot(at(20, 0, 0)), snapshot(at(19, 23, 59)), snapshot(at(17, 12, 0))]);
    await points();
    const lists = ['วันนี้', 'เมื่อวาน', '17 ธ.ค.'].map((name) => screen.getByRole('list', { name }));
    expect(lists.map((list) => within(list).getAllByRole('link').map((row) => texts(row)[1]!.slice(0, 5)))).toEqual([['09:00', '00:00'], ['23:59'], ['12:00']]);
    const days = within(screen.getByRole('navigation', { name: 'จุดย้อน' })).getAllByRole('heading');
    expect(days.map((heading) => heading.textContent)).toEqual(['วันนี้', 'เมื่อวาน', '17 ธ.ค.']);
  });

  it('folds points with the same files into the newest, and unfolds them under their own day', async () => {
    const same = { next: next(null, 0, 0, 0) };
    const list = [snapshot(at(20, 9, 0)), snapshot(at(20, 8, 0), same), snapshot(at(19, 8, 0), same), snapshot(at(19, 7, 0), { differs: 0 })];
    const { user } = show(list);
    const times = async () => (await points()).map((row) => texts(row)[1]!.slice(0, 5));
    expect(await times()).toEqual(['09:00', '07:00']);
    const more = screen.getByRole('button', { name: '+2 จุดที่ไฟล์เหมือนกัน' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    await user.click(more);
    expect(await times()).toEqual(['09:00', '08:00', '08:00', '07:00']);
    expect(within(screen.getByRole('list', { name: 'เมื่อวาน' })).getAllByRole('link')).toHaveLength(2);
    expect((await points()).map((row) => texts(row)[0] + ' ' + texts(row)[2])).toEqual([
      'ก่อนลบ a.ts และอีก 1 ไฟล์ ต่าง 4 ไฟล์',
      'ไม่มีไฟล์เปลี่ยนหลังจุดนี้ ต่าง 4 ไฟล์',
      'ไม่มีไฟล์เปลี่ยนหลังจุดนี้ ต่าง 4 ไฟล์',
      'ก่อนลบ a.ts และอีก 1 ไฟล์ เหมือนตอนนี้',
    ]);
    await user.click(screen.getByRole('button', { name: '+2 จุดที่ไฟล์เหมือนกัน', expanded: true }));
    expect(await times()).toEqual(['09:00', '07:00']);
  });

  it('shows the chosen point when it is one of those, and its own look for it', async () => {
    const same = { next: next(null, 0, 0, 0) };
    const list = [snapshot(at(20, 9, 0)), snapshot(at(20, 8, 0), same), snapshot(at(20, 7, 0))];
    show(list, `/workspaces/demo/undo?at=${list[1]!.id}`);
    const rows = await points();
    expect(rows.map((row) => row.getAttribute('aria-current'))).toEqual([null, 'true', null]);
    expect(rows[1]).toHaveClass('border-ink');
    expect(rows[1]!.className).not.toContain('hover:bg-');
    expect(rows[0]).toHaveClass('border-transparent', 'hover:bg-sunken');
  });
});
