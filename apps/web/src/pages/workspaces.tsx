import { ChevronRight, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, NavLink, useNavigate, useParams } from 'react-router';
import { CodeBlock } from '@/components/code-block.tsx';
import { CreateWorkspace } from '@/components/create-workspace.tsx';
import { EmptyState } from '@/components/empty-state.tsx';
import { Button, buttonVariants } from '@/components/ui/button.tsx';
import { errorText } from '@/lib/error-text.ts';
import { fileTree } from '@/lib/file-tree.ts';
import type { TreeNode } from '@/lib/file-tree.ts';
import { useWorkspaceScan, useWorkspaces } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';

/** Workspaces: the list, a new one, and what the runner finds in the folder. */
export function WorkspacesPage() {
  const { name } = useParams();
  const navigate = useNavigate();
  const workspaces = useWorkspaces();
  return (
    <div className="flex flex-1 flex-col gap-6 px-8 py-6">
      <header>
        <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">Workspaces</h1>
        <p className="mt-1.5 mb-0 max-w-[72ch] text-muted">
          โฟลเดอร์งานที่ agent อ่านและแก้ได้ อยู่ใน <code className="font-mono">~/harness/workspaces/</code> ถ้ามีโปรเจกต์อยู่แล้ว clone หรือย้ายเข้ามาก่อน
          แล้วใส่ชื่อโฟลเดอร์เดิม
        </p>
      </header>
      <div className="flex flex-wrap items-start gap-8">
        <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-6">
          <CreateWorkspace onCreated={(created) => void navigate(`/workspaces/${created}`)} />
          {workspaces.isError ? <p role="alert">โหลดรายการไม่ได้: {errorText(workspaces.error)}</p> : null}
          <nav aria-label="รายการ workspace" className="flex flex-col gap-0.5">
            {workspaces.data?.length === 0 ? <p className="m-0 text-muted">ยังไม่มี workspace</p> : null}
            {workspaces.data?.map((w) => (
              <NavLink
                key={w.id}
                to={`/workspaces/${w.name}`}
                className="flex min-h-11 items-center rounded-[8px] px-3 font-mono [overflow-wrap:anywhere] text-ink no-underline hover:bg-sunken hover:text-ink aria-[current=page]:bg-sunken"
              >
                {w.name}
              </NavLink>
            ))}
          </nav>
        </div>
        <div className="min-w-0 flex-[3_1_480px]">
          {name ? <Scan key={name} name={name} /> : <EmptyState title="เลือก workspace">ดูไฟล์และ CLAUDE.md ของ workspace ที่เลือก</EmptyState>}
        </div>
      </div>
    </div>
  );
}

function Scan({ name }: { name: string }) {
  const scan = useWorkspaceScan(name);
  const tree = useMemo(() => fileTree(scan.data?.files ?? []), [scan.data]);
  return (
    <section aria-label={`Workspace ${name}`} className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="m-0 mr-auto font-mono text-card font-semibold [overflow-wrap:anywhere]">{name}</h2>
        <Button variant="outline" disabled={scan.isFetching} onClick={() => void scan.refetch()}>
          <RefreshCw aria-hidden="true" className="size-4" />
          {scan.isFetching ? 'กำลังอ่าน…' : 'อ่านใหม่'}
        </Button>
        <Link to={`/new?workspace=${encodeURIComponent(name)}`} className={buttonVariants({ className: 'text-on-ink no-underline hover:text-on-ink' })}>
          เริ่มงานที่นี่
        </Link>
      </div>
      {scan.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2">
          อ่าน workspace ไม่ได้: {errorText(scan.error)}
        </p>
      ) : null}
      {scan.data && !scan.isError ? (
        <>
          <section aria-label="ไฟล์" className="flex flex-col gap-2">
            <h3 className="m-0 text-body font-semibold">
              ไฟล์ <span className="text-small font-normal text-muted tabular-nums">{scan.data.files.length.toLocaleString('en-US')}</span>
            </h3>
            {scan.data.truncated ? (
              <p className="m-0 text-small text-muted">มีไฟล์มากกว่านี้ แสดงแค่ {scan.data.files.length.toLocaleString('en-US')} ไฟล์แรก</p>
            ) : null}
            {tree.length === 0 ? <p className="m-0 text-muted">ยังไม่มีไฟล์</p> : <Tree nodes={tree} />}
            <p className="m-0 text-small text-muted">ไม่รวม .git, .harness, node_modules และโฟลเดอร์อื่นที่คำสั่งสร้างใหม่ได้ เช่น .venv และ .next</p>
          </section>
          <section aria-label="CLAUDE.md" className="flex flex-col gap-2">
            <h3 className="m-0 text-body font-semibold">CLAUDE.md</h3>
            {scan.data.claudeMd === null ? (
              <p className="m-0 text-muted">ไม่มี ถ้าเพิ่มไฟล์นี้ที่ root ของ workspace ทุก session ใหม่จะอ่าน 8,000 ตัวอักษรแรก</p>
            ) : (
              <>
                {scan.data.claudeMdTruncated ? <p className="m-0 text-small text-muted">ไฟล์ยาวเกิน 64 KB แสดงแค่ส่วนแรก</p> : null}
                <p className="m-0 text-small text-muted">อ่านอย่างเดียว แก้ไฟล์ในโฟลเดอร์ได้เลย session ใหม่จะอ่าน 8,000 ตัวอักษรแรก</p>
                <CodeBlock code={scan.data.claudeMd} language="markdown" className="max-h-[60vh] overflow-y-auto whitespace-pre-wrap" />
              </>
            )}
          </section>
        </>
      ) : null}
    </section>
  );
}

function Tree({ nodes }: { nodes: TreeNode[] }) {
  return (
    <ul className="m-0 list-none p-0 font-mono text-small">
      {nodes.map((node) => (
        <li key={node.path}>
          {node.children ? <Folder name={node.name} files={node.files} nodes={node.children} /> : <span className="flex min-h-7 items-center pl-[22px] [overflow-wrap:anywhere]">{node.name}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Its content is only rendered once it is open: a scan has up to 2,000 files. */
function Folder({ name, files, nodes }: { name: string; files: number; nodes: TreeNode[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent p-0 text-left hover:bg-sunken"
      >
        <ChevronRight aria-hidden="true" className={cn('size-4 flex-none text-muted', open && 'rotate-90')} />
        <span className="font-medium [overflow-wrap:anywhere]">{name}/</span>
        <span className="text-muted tabular-nums">{files}</span>
      </button>
      {open ? (
        <div className="pl-5">
          <Tree nodes={nodes} />
        </div>
      ) : null}
    </>
  );
}
