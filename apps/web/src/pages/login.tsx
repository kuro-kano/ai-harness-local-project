import { useState } from 'react';
import type { FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { ApiRequestError } from '@/lib/api.ts';
import { useLogin, useMe } from '@/lib/queries.ts';

function errorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 401) return 'รหัสผ่านไม่ถูกต้อง';
    if (error.status === 429) return 'ลองผิดหลายครั้งเกินไป รอ 1 นาทีแล้วลองใหม่';
    if (error.status === 403) return 'เปิด Harness ผ่าน http://localhost เท่านั้น';
    if (error.status === 0) return 'ต่อ Harness ไม่ได้ ตรวจว่า container app ทำงานอยู่';
  }
  return 'เข้าสู่ระบบไม่ได้ ลองใหม่อีกครั้ง';
}

export function LoginPage() {
  const me = useMe();
  const login = useLogin();
  const navigate = useNavigate();
  const location = useLocation();
  const [password, setPassword] = useState('');
  const from = (location.state as { from?: string } | null)?.from ?? '/';

  if (me.isSuccess) return <Navigate to={from} replace />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    login.mutate(password, { onSuccess: () => navigate(from, { replace: true }) });
  };

  return (
    <main className="grid min-h-screen place-items-center bg-rail p-4">
      <form onSubmit={submit} className="flex w-full max-w-[380px] flex-col gap-5 rounded-[12px] border border-line bg-surface p-8" noValidate>
        <div>
          <h1 className="m-0 font-condensed text-title font-semibold tracking-[-0.015em]">Harness</h1>
          <p className="mt-1.5 mb-0 text-muted">ใส่รหัสผ่านเพื่อเข้าใช้</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="password">รหัสผ่าน</Label>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={login.isError || undefined}
            aria-describedby="password-help"
          />
          <p id="password-help" className="m-0 text-small text-muted">
            ค่าเดียวกับ HARNESS_PASSWORD ในไฟล์ .env
          </p>
        </div>
        {login.isError ? (
          <p role="alert" className="m-0 rounded-[8px] border border-err px-3 py-2 text-small">
            {errorText(login.error)}
          </p>
        ) : null}
        <Button type="submit" disabled={!password || login.isPending}>
          {login.isPending ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบ'}
        </Button>
      </form>
    </main>
  );
}
