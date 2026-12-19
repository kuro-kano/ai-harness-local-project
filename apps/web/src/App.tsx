import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router';
import type { RouteObject } from 'react-router';
import { Rail } from '@/components/rail.tsx';
import { ApiRequestError, onUnauthorized } from '@/lib/api.ts';
import { useMe, useSettings } from '@/lib/queries.ts';
import { applyTheme } from '@/lib/theme.ts';
import { connectEvents } from '@/lib/ws.ts';
import { AgentsPage } from '@/pages/agents.tsx';
import { HomePage } from '@/pages/home.tsx';
import { LoginPage } from '@/pages/login.tsx';
import { NewTaskPage } from '@/pages/new-task.tsx';
import { PlaceholderPage } from '@/pages/placeholder.tsx';
import { SettingsPage } from '@/pages/settings.tsx';
import { SetupPage } from '@/pages/setup.tsx';
import { TaskViewPage } from '@/pages/task-view.tsx';
import { UndoPage } from '@/pages/undo.tsx';
import { WorkspacesPage } from '@/pages/workspaces.tsx';
import { useUi } from '@/stores/ui.ts';

/** Signed-in frame: rail on the left, the page on the right (docs/ui Main.dc.html). */
export function AppShell() {
  const me = useMe();
  const location = useLocation();

  if (me.isPending) return <p className="p-8 text-muted">กำลังโหลด…</p>;
  if (me.isError) {
    if (me.error instanceof ApiRequestError && me.error.status === 401) {
      return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
    }
    return (
      <p role="alert" className="m-8 rounded-[8px] border border-err px-3 py-2 text-small">
        ต่อ Harness ไม่ได้: {me.error.message}
      </p>
    );
  }
  return <SignedIn />;
}

function SignedIn() {
  const qc = useQueryClient();
  const setLiveConnected = useUi((s) => s.setLiveConnected);
  const settings = useSettings();
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => connectEvents(qc, setLiveConnected), [qc, setLiveConnected]);

  // The cookie expired or the password changed: any 401 sends the user back to login.
  const here = location.pathname + location.search;
  useEffect(
    () =>
      onUnauthorized(() => {
        qc.clear();
        navigate('/login', { replace: true, state: { from: here } });
      }),
    [qc, navigate, here],
  );

  const theme = settings.data?.values['ui.theme'];
  useEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);

  if (settings.data && !settings.data.values['setup.completed'] && location.pathname !== '/setup') {
    return <Navigate to="/setup" replace />;
  }

  return (
    <div className="flex min-h-screen flex-wrap bg-rail text-ink">
      <Rail />
      <main className="flex min-w-0 flex-[999_1_640px] flex-col bg-surface">
        <Outlet />
      </main>
    </div>
  );
}

export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  {
    element: <AppShell />,
    children: [
      { index: true, element: <HomePage /> },
      { path: 'tasks/:taskId', element: <TaskViewPage /> },
      { path: 'settings', element: <SettingsPage /> },
      { path: 'setup', element: <SetupPage /> },
      { path: 'new', element: <NewTaskPage /> },
      { path: 'agents/:name?', element: <AgentsPage /> },
      { path: 'workspaces/:name?', element: <WorkspacesPage /> },
      { path: 'workspaces/:name/undo', element: <UndoPage /> },
      {
        path: 'usage',
        element: <PlaceholderPage title="Usage">กราฟ limit ค่าใช้จ่ายราย model และรายงานมาใน Phase 4 ระหว่างนี้ดู meter ที่ rail ซ้าย</PlaceholderPage>,
      },
      { path: '*', element: <PlaceholderPage title="ไม่พบหน้านี้">กลับไปที่หน้าแรกจาก rail ซ้าย</PlaceholderPage> },
    ],
  },
];
