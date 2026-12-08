import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { WORKSPACE_NAME_RE } from '@harness/shared';
import { errorText } from '@/lib/error-text.ts';
import { useCreateWorkspace } from '@/lib/queries.ts';
import { Button } from './ui/button.tsx';
import { Input } from './ui/input.tsx';
import { Label } from './ui/label.tsx';

/** Creates a workspace, or adds a folder that is already there. In the first-run wizard and on the Workspaces page. */
export function CreateWorkspace({ onCreated }: { onCreated?: (name: string) => void }) {
  const create = useCreateWorkspace();
  const [name, setName] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const id = useId();
  const valid = WORKSPACE_NAME_RE.test(name);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    create.mutate(name, {
      onSuccess: ({ workspace, created, gitInitialized }) => {
        setName('');
        setMessage(created ? `สร้าง ${workspace.name} แล้ว${gitInitialized ? ' พร้อม git init' : ''}` : `ใช้โฟลเดอร์ ${workspace.name} ที่มีอยู่แล้ว`);
        onCreated?.(workspace.name);
      },
    });
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2">
      <Label htmlFor={id}>ชื่อ workspace</Label>
      <div className="flex gap-3">
        <Input
          id={id}
          value={name}
          placeholder="my-project"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={name !== '' && !valid}
          aria-describedby={`${id}-hint`}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" variant="outline" disabled={!valid || create.isPending}>
          {create.isPending ? 'กำลังสร้าง…' : 'สร้าง'}
        </Button>
      </div>
      <p id={`${id}-hint`} className="m-0 text-small text-muted">
        ตัวพิมพ์เล็ก ตัวเลข . _ - ยาวไม่เกิน 64 ตัว
      </p>
      {create.isError ? (
        <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
          สร้างไม่ได้: {errorText(create.error)}
        </p>
      ) : null}
      {message ? (
        <p aria-live="polite" className="m-0 text-small">
          {message}
        </p>
      ) : null}
    </form>
  );
}
