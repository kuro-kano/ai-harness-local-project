import { ArrowLeft } from 'lucide-react';
import { useId, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { SNAPSHOT_MAX_CHANGES } from '@harness/shared';
import type { FileChange, RestoreProblem, RestoreResponse, SkippedFile, SnapshotDto, SnapshotSession, SnapshotsResponse } from '@harness/shared';
import { EmptyState } from '@/components/empty-state.tsx';
import { Button } from '@/components/ui/button.tsx';
import { errorText } from '@/lib/error-text.ts';
import { formatBytes, formatUpdated, sessionName } from '@/lib/format.ts';
import { useRestore, useSnapshotChanges, useSnapshots } from '@/lib/queries.ts';

const count = (n: number) => n.toLocaleString('en-US');

/**
 * The undo screen (DESIGN.md "ย้อนไฟล์ (undo)"), from a session's ⋯: pick a time, see what changed
 * since, and bring files back. `?at` is the snapshot, the newest without it; `?task` is the way back.
 */
export function UndoPage() {
  const { name = '' } = useParams();
  const [params] = useSearchParams();
  const task = params.get('task');
  const list = useSnapshots(name);
  // The newest one when the screen opened. It stays when a turn or a restore adds a newer one.
  const [first, setFirst] = useState<string>();
  const newest = list.isFetchedAfterMount ? list.data?.snapshots[0]?.id : undefined;
  if (first === undefined && newest !== undefined) setFirst(newest);
  const at = params.get('at') ?? first;
  return (
    <div className="flex flex-1 flex-col gap-6 px-8 py-6">
      <header>
        <Link to={task ? `/tasks/${encodeURIComponent(task)}` : `/workspaces/${encodeURIComponent(name)}`} className="inline-flex min-h-9 items-center gap-1.5 text-small no-underline hover:underline">
          <ArrowLeft aria-hidden="true" className="size-4" />
          {task ? 'กลับไปที่งาน' : 'กลับไปที่ workspace'}
        </Link>
        <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">ย้อนไฟล์</h1>
        <p className="mt-1.5 mb-0 max-w-[72ch] text-muted">
          ไฟล์ใน <code className="font-mono [overflow-wrap:anywhere]">{name}</code> ถูกเก็บไว้ก่อนทุก turn ของ session ที่แก้ไฟล์ได้ เลือกเวลา แล้วเลือกไฟล์ที่จะเอากลับมาเป็นเหมือนตอนนั้น
        </p>
      </header>
      {list.isPending ? <p className="m-0 text-muted">กำลังโหลด…</p> : null}
      {list.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
          โหลดจุดย้อนไม่ได้: {errorText(list.error)}
        </p>
      ) : null}
      {list.data?.snapshots.length === 0 ? <EmptyState title="ยังไม่มีจุดย้อน">จุดแรกจะมาก่อน turn ถัดไปของ session ที่แก้ไฟล์ได้</EmptyState> : null}
      {list.data && at !== undefined ? (
        <div className="flex flex-wrap items-start gap-8">
          <Times workspace={name} snapshots={list.data.snapshots} at={at} />
          <div className="min-w-0 flex-[3_1_480px]">
            <Changes key={`${name} ${at}`} workspace={name} id={at} list={list.data} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** What came after it. A snapshot of a session that is gone has only its time. */
function cause({ sessionId, session }: SnapshotDto): string {
  if (sessionId === null) return 'ก่อนย้อนไฟล์';
  return session ? `ก่อน turn ของ ${sessionName(session)}` : 'ก่อน turn ของ session ที่ลบไปแล้ว';
}

function Times({ workspace, snapshots, at }: { workspace: string; snapshots: SnapshotDto[]; at: string }) {
  const [params] = useSearchParams();
  const to = (id: string) => {
    const next = new URLSearchParams(params);
    next.set('at', id);
    return `/workspaces/${encodeURIComponent(workspace)}/undo?${next}`;
  };
  return (
    <nav aria-label="จุดย้อน" className="flex max-h-[70vh] min-w-0 flex-[1_1_240px] flex-col gap-0.5 overflow-y-auto">
      {snapshots.map((snapshot) => (
        <Link
          key={snapshot.id}
          to={to(snapshot.id)}
          replace
          aria-current={snapshot.id === at ? 'true' : undefined}
          className="flex min-h-11 flex-none flex-col justify-center rounded-[8px] px-3 py-1.5 text-ink no-underline hover:bg-sunken hover:text-ink aria-[current=true]:bg-sunken"
        >
          <span>
            <span className="font-semibold tabular-nums">{formatUpdated(snapshot.takenAt)}</span> {cause(snapshot)}
          </span>
          {snapshot.session ? <span className="truncate text-small text-muted">{snapshot.session.taskTitle}</span> : null}
        </Link>
      ))}
    </nav>
  );
}

const GROUPS: { change: FileChange; title: string; hint: string }[] = [
  { change: 'deleted', title: 'ถูกลบ', hint: 'เลือกเพื่อเอาไฟล์กลับมา' },
  { change: 'changed', title: 'ถูกแก้', hint: 'เลือกเพื่อเปลี่ยนเนื้อหากลับเป็นตอนนั้น' },
  { change: 'added', title: 'เพิ่มใหม่', hint: 'เลือกเพื่อลบไฟล์ที่ตอนนั้นยังไม่มี' },
];

const PROBLEM: Record<RestoreProblem, string> = {
  unsaved: 'ไม่ได้ย้อน เพราะไฟล์ที่อยู่ตรงนั้นตอนนี้เก็บไว้ก่อนไม่ได้ ถ้าเขียนทับจะหายไป',
  folder: 'ไม่ได้ย้อน เพราะตอนนี้มีโฟลเดอร์ชื่อนี้และยังมีไฟล์อยู่ข้างใน',
  failed: 'เขียนไฟล์ไม่สำเร็จ',
};

const SKIPPED: Record<SkippedFile['reason'], string> = {
  size: 'ใหญ่เกิน 50 MB',
  unreadable: 'อ่านไม่ได้',
  name: 'ชื่อไฟล์ที่ git เก็บไม่ได้',
  repository: 'มี repository ของตัวเอง',
};

function Changes({ workspace, id, list }: { workspace: string; id: string; list: SnapshotsResponse }) {
  const changes = useSnapshotChanges(workspace, id);
  const restore = useRestore(workspace, id);
  // Only what the user has clicked. Everything else has its default: a deleted file comes back.
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const isPicked = (file: { path: string; change: FileChange }) => picked.get(file.path) ?? file.change === 'deleted';
  const pick = (paths: string[], on: boolean) => setPicked(new Map([...picked, ...paths.map((p) => [p, on] as const)]));

  const files = changes.data?.changes ?? [];
  const chosen = files.filter(isPicked);
  const removed = chosen.filter((file) => file.change === 'added').length;
  const total = changes.data ? changes.data.total.deleted + changes.data.total.changed + changes.data.total.added : 0;
  const snapshot = list.snapshots.find((s) => s.id === id);
  const submit = () =>
    restore.mutate(
      chosen.map((file) => file.path),
      { onSuccess: () => setPicked(new Map()) },
    );

  return (
    <section aria-label="ไฟล์ที่ต่างจากตอนนั้น" className="flex flex-col gap-5">
      {restore.data ? <Outcome result={restore.data} /> : null}
      {changes.isPending ? <p className="m-0 text-muted">กำลังเทียบไฟล์…</p> : null}
      {changes.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[8px] border border-err px-3 py-2">
          เทียบไฟล์ไม่ได้: {errorText(changes.error)}
          <Button size="sm" variant="outline" onClick={() => void changes.refetch()}>
            ลองใหม่
          </Button>
        </div>
      ) : null}
      {changes.data && !changes.isError ? (
        <>
          {files.length === 0 ? <p className="m-0 text-muted">ไฟล์ตอนนี้ตรงกับตอนนั้น</p> : null}
          {GROUPS.map(({ change, ...group }) => {
            const inGroup = files.filter((file) => file.change === change);
            return inGroup.length > 0 ? (
              <Group key={change} {...group} total={changes.data.total[change]} paths={inGroup.map((f) => f.path)} isOn={(path) => isPicked({ path, change })} onPick={pick} disabled={restore.isPending} />
            ) : null;
          })}
          {total > files.length ? (
            <p className="m-0 text-small text-muted">
              แสดง {count(SNAPSHOT_MAX_CHANGES)} จาก {count(total)} ไฟล์ ย้อนชุดนี้แล้วไฟล์ที่เหลือจะขึ้นมา
            </p>
          ) : null}
          {files.length === 0 && list.busy.length > 0 ? <Busy sessions={list.busy} /> : null}
          {files.length > 0 ? (
            <div className="sticky bottom-0 flex flex-col gap-2 border-t border-hair bg-surface py-4">
              {list.busy.length > 0 ? <Busy sessions={list.busy} /> : null}
              <div className="flex flex-wrap items-center gap-3">
                <Button disabled={chosen.length === 0 || restore.isPending || list.busy.length > 0} onClick={submit}>
                  {restore.isPending ? 'กำลังย้อน…' : `ย้อน ${count(chosen.length)} ไฟล์`}
                </Button>
                <p className="m-0 min-w-0 flex-[1_1_240px] text-small text-muted">
                  {removed > 0 ? <strong className="font-semibold text-ink">{count(removed)} ไฟล์ในนี้จะถูกลบ </strong> : null}
                  ระบบเก็บไฟล์ของตอนนี้ไว้เป็นจุดใหม่ก่อน จึงย้อนกลับได้อีก
                </p>
              </div>
              {restore.isError ? (
                <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
                  ย้อนไม่ได้: {errorText(restore.error)}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {snapshot ? <NotSaved snapshot={snapshot} /> : null}
    </section>
  );
}

function Busy({ sessions }: { sessions: SnapshotSession[] }) {
  return (
    <p role="status" className="m-0">
      ยังย้อนไม่ได้ เพราะมี session ที่แก้ไฟล์ได้กำลังทำงานที่นี่:{' '}
      {sessions.map((session, i) => (
        <span key={session.id}>
          {i > 0 ? ', ' : ''}
          <Link to={`/tasks/${encodeURIComponent(session.taskId)}`}>
            {sessionName(session)} ของงาน {session.taskTitle}
          </Link>
        </span>
      ))}
    </p>
  );
}

function Outcome({ result }: { result: RestoreResponse }) {
  return (
    <div className="flex flex-col gap-2">
      <p role="status" className="m-0 font-semibold">
        ย้อนแล้ว {count(result.restored)} ไฟล์
      </p>
      {result.failed.length > 0 ? (
        <div role="alert" className="rounded-[8px] border border-err px-3 py-2">
          <p className="m-0">อีก {count(result.failed.length)} ไฟล์ยังเหมือนเดิม</p>
          <ul className="m-0 mt-1 flex max-h-60 list-none flex-col gap-1 overflow-y-auto p-0 text-small">
            {result.failed.map(({ path, reason }) => (
              <li key={path}>
                <code className="font-mono [overflow-wrap:anywhere]">{path}</code> <span className="text-muted">{PROBLEM[reason]}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

type GroupProps = { title: string; hint: string; total: number; paths: string[]; isOn: (path: string) => boolean; onPick: (paths: string[], on: boolean) => void; disabled: boolean };

function Group({ title, hint, total, paths, isOn, onPick, disabled }: GroupProps) {
  const id = useId();
  const on = paths.filter(isOn).length;
  return (
    <fieldset disabled={disabled} aria-describedby={id} className="m-0 min-w-0 border-0 p-0">
      <legend className="sr-only">{title}</legend>
      <div className="flex flex-wrap items-center gap-x-3">
        <label className="flex min-h-9 cursor-pointer items-center gap-2.5 text-body font-semibold">
          <input
            type="checkbox"
            className="size-4 flex-none cursor-pointer accent-accent-strong"
            checked={on === paths.length}
            ref={(box) => {
              if (box) box.indeterminate = on > 0 && on < paths.length;
            }}
            onChange={(e) => onPick(paths, e.target.checked)}
          />
          {title} <span className="text-small font-normal text-muted tabular-nums">{count(total)}</span>
        </label>
        <p id={id} className="m-0 text-small text-muted">
          {hint}
        </p>
      </div>
      <ul aria-label={title} className="m-0 max-h-[50vh] list-none overflow-y-auto p-0">
        {paths.map((path) => (
          <li key={path}>
            <label className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded-[6px] font-mono text-small hover:bg-sunken">
              <input type="checkbox" className="size-4 flex-none cursor-pointer accent-accent-strong" checked={isOn(path)} onChange={(e) => onPick([path], e.target.checked)} />
              <span className="min-w-0 py-1 [overflow-wrap:anywhere]">{path}</span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

/** What this screen cannot bring back, so that nobody counts on it. */
function NotSaved({ snapshot: { skipped, skippedCount } }: { snapshot: SnapshotDto }) {
  return (
    <div className="flex flex-col gap-1 text-small text-muted">
      <p className="m-0 max-w-[72ch]">
        ที่นี่ไม่มีไฟล์ที่ .gitignore ยกเว้นไว้ (เช่น .env), โฟลเดอร์ที่ติดตั้งหรือ build ใหม่ได้ (เช่น node_modules), .git, ไฟล์ใน repository ย่อย และไฟล์ที่สร้างแล้วลบใน turn เดียวกัน
      </p>
      {skippedCount > 0 ? (
        <details>
          <summary className="cursor-pointer">ตอนนั้นมีอีก {count(skippedCount)} รายการที่เก็บไม่ได้</summary>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 pt-1">
            {skipped.map(({ path, reason, bytes }) => (
              <li key={path}>
                <code className="font-mono [overflow-wrap:anywhere]">{path}</code> {SKIPPED[reason]}
                {bytes !== undefined ? ` (${formatBytes(bytes)})` : ''}
              </li>
            ))}
          </ul>
          {skippedCount > skipped.length ? <p className="m-0">และอีก {count(skippedCount - skipped.length)} รายการ</p> : null}
        </details>
      ) : null}
    </div>
  );
}
