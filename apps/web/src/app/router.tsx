import type { ComponentType } from 'react';
import { createBrowserRouter, Navigate } from 'react-router';
import { SettingsPage } from '../features/account/settings-page.tsx';
import { ADMIN_PAGES } from '../features/admin/pages.ts';
import { LoginPage } from '../features/auth/login.tsx';
import { ComposePage } from '../features/booking/compose-page.tsx';
import { CheckinPage } from '../features/checkin/page.tsx';
import { MyBookingsPage } from '../features/mine/page.tsx';
import { NotificationsPage } from '../features/notifications/page.tsx';
import { DirectoryPage } from '../features/rooms/directory.tsx';
import { RoomPage } from '../features/rooms/room-page.tsx';
import { loadAdminMessages } from '../i18n/index.ts';
import { BASE_PATH } from '../lib/base.ts';
import { NotFound, RequireCapability, RequireUser, RouteError } from './guards.tsx';
import { AppShell } from './shell.tsx';
import type { Capabilities } from './session.tsx';

type Capability = keyof Capabilities;

/** A lazily loaded admin page; `needs` defaults to the capability of its nav entry. */
function adminPage(
  path: string,
  load: () => Promise<ComponentType>,
  needs: Capability = ADMIN_PAGES.find((p) => p.path === path)?.needs ?? 'schoolAdmin',
) {
  return {
    path,
    lazy: async () => {
      const Page = await load();
      return {
        Component: () => (
          <RequireCapability capability={needs}>
            <Page />
          </RequireCapability>
        ),
      };
    },
  };
}

const ADMIN_CHILDREN = [
  { index: true, element: <Navigate to="approvals" replace /> },
  adminPage('approvals', () =>
    import('../features/admin/approvals.tsx').then((m) => m.ApprovalsPage),
  ),
  adminPage('bookings', () =>
    import('../features/admin/bookings.tsx').then((m) => m.AdminBookingsPage),
  ),
  adminPage('rooms', () =>
    import('../features/admin/rooms/list.tsx').then((m) => m.AdminRoomsPage),
  ),
  adminPage(
    'rooms/new',
    () => import('../features/admin/rooms/create.tsx').then((m) => m.NewRoomPage),
    'administrator',
  ),
  adminPage('templates', () =>
    import('../features/admin/schedule/templates.tsx').then((m) => m.TemplatesPage),
  ),
  adminPage('schedule', () =>
    import('../features/admin/schedule/changes.tsx').then((m) => m.ScheduleChangesPage),
  ),
  adminPage('grants', () => import('../features/admin/grants.tsx').then((m) => m.GrantsPage)),
  adminPage('users', () => import('../features/admin/users/list.tsx').then((m) => m.UsersPage)),
  adminPage(
    'users/:id',
    () => import('../features/admin/users/detail.tsx').then((m) => m.AdminUserPage),
    'administrator',
  ),
  adminPage('restrictions', () =>
    import('../features/admin/restrictions.tsx').then((m) => m.RestrictionsPage),
  ),
  adminPage('reviews', () => import('../features/admin/reviews.tsx').then((m) => m.ReviewsPage)),
  adminPage('stats', () => import('../features/admin/stats/page.tsx').then((m) => m.StatsPage)),
  adminPage('audit', () => import('../features/admin/audit.tsx').then((m) => m.AuditPage)),
  adminPage('imports', () => import('../features/admin/imports.tsx').then((m) => m.ImportsPage)),
  adminPage('catalog', () => import('../features/admin/catalog.tsx').then((m) => m.CatalogPage)),
  adminPage('settings', () => import('../features/admin/settings.tsx').then((m) => m.SettingsPage)),
  adminPage('status', () => import('../features/admin/status.tsx').then((m) => m.StatusPage)),
  adminPage(
    'rooms/:id',
    () => import('../features/admin/rooms/detail.tsx').then((m) => m.AdminRoomPage),
    'manager',
  ),
  { path: '*', element: <NotFound /> },
];

export function createRouter() {
  return createBrowserRouter(
    [
      { path: '/login', element: <LoginPage />, errorElement: <RouteError /> },
      {
        element: (
          <RequireUser>
            <AppShell />
          </RequireUser>
        ),
        errorElement: <RouteError />,
        children: [
          { index: true, element: <DirectoryPage /> },
          { path: 'room/:id', element: <RoomPage /> },
          { path: 'book', element: <ComposePage /> },
          { path: 'me/bookings', element: <MyBookingsPage /> },
          { path: 'notifications', element: <NotificationsPage /> },
          { path: 'settings', element: <SettingsPage /> },
          { path: 'checkin/:roomId', element: <CheckinPage /> },
          {
            path: 'assistant',
            lazy: async () => ({
              Component: (await import('../features/assistant/page.tsx')).AssistantPage,
            }),
          },
          {
            path: 'admin',
            // The layout and the administration catalogs arrive before any admin page renders.
            lazy: async () => {
              const [{ AdminLayout }] = await Promise.all([
                import('../features/admin/layout.tsx'),
                loadAdminMessages(),
              ]);
              return {
                Component: () => (
                  <RequireCapability capability="manager">
                    <AdminLayout />
                  </RequireCapability>
                ),
              };
            },
            children: ADMIN_CHILDREN,
          },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
    { basename: BASE_PATH || '/' },
  );
}
