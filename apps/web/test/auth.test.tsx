import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { errorResponse, me, renderApp, settingsResponse, signedInApi } from './utils.tsx';

describe('login and the app shell', () => {
  it('sends a signed-out visitor to /login and back after a correct password', async () => {
    let signedIn = false;
    const calls = signedInApi({
      'GET /auth/me': () => (signedIn ? me : errorResponse(401, 'unauthorized')),
      'POST /auth/login': (req: { body: unknown }) => {
        if ((req.body as { password: string }).password !== 'right') return errorResponse(401, 'bad_password');
        signedIn = true;
        return me;
      },
    });
    const { router, user } = renderApp('/settings');

    const password = await screen.findByLabelText('รหัสผ่าน');
    expect(router.state.location.pathname).toBe('/login');

    await user.type(password, 'wrong');
    await user.click(screen.getByRole('button', { name: 'เข้าสู่ระบบ' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('รหัสผ่านไม่ถูกต้อง');

    await user.clear(password);
    await user.type(password, 'right');
    await user.click(screen.getByRole('button', { name: 'เข้าสู่ระบบ' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings'));
    expect(calls.filter((c) => c.path === '/auth/login').map((c) => c.body)).toEqual([{ password: 'wrong' }, { password: 'right' }]);
  });

  it('explains a rate-limited login', async () => {
    signedInApi({ 'GET /auth/me': errorResponse(401), 'POST /auth/login': errorResponse(429, 'rate_limited') });
    const { user } = renderApp('/login');
    await user.type(await screen.findByLabelText('รหัสผ่าน'), 'x');
    await user.click(screen.getByRole('button', { name: 'เข้าสู่ระบบ' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('รอ 1 นาที');
  });

  it('opens the first-run wizard until setup is completed', async () => {
    signedInApi({ 'GET /settings': settingsResponse({ 'setup.completed': false }) });
    const { router } = renderApp('/');
    expect(await screen.findByRole('heading', { name: 'ตั้งค่าครั้งแรก' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/setup');
  });

  it('shows the home empty state once set up', async () => {
    signedInApi();
    renderApp('/');
    expect(await screen.findByRole('heading', { name: 'ยังไม่มีงาน' })).toBeInTheDocument();
  });

  it('applies the theme setting to the document', async () => {
    signedInApi({ 'GET /settings': settingsResponse({ 'ui.theme': 'light' }) });
    renderApp('/');
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'));
  });
});
