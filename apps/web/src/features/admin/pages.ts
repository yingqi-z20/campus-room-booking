import type { Capabilities } from '../../app/session.tsx';

export type NavKey =
  | 'approvals'
  | 'bookings'
  | 'rooms'
  | 'templates'
  | 'schedule'
  | 'grants'
  | 'users'
  | 'restrictions'
  | 'reviews'
  | 'stats'
  | 'audit'
  | 'imports'
  | 'catalog'
  | 'settings'
  | 'status';

/** Who sees which page; the server enforces the same rules. */
export const ADMIN_PAGES: readonly {
  group: 'daily' | 'spaces' | 'people' | 'insight' | 'system';
  key: NavKey;
  path: string;
  needs: keyof Capabilities;
}[] = [
  { group: 'daily', key: 'approvals', path: 'approvals', needs: 'manager' },
  { group: 'daily', key: 'bookings', path: 'bookings', needs: 'manager' },
  { group: 'spaces', key: 'rooms', path: 'rooms', needs: 'manager' },
  { group: 'spaces', key: 'templates', path: 'templates', needs: 'administrator' },
  { group: 'spaces', key: 'schedule', path: 'schedule', needs: 'administrator' },
  { group: 'spaces', key: 'grants', path: 'grants', needs: 'administrator' },
  { group: 'people', key: 'users', path: 'users', needs: 'administrator' },
  { group: 'people', key: 'restrictions', path: 'restrictions', needs: 'schoolAdmin' },
  { group: 'insight', key: 'reviews', path: 'reviews', needs: 'manager' },
  { group: 'insight', key: 'stats', path: 'stats', needs: 'manager' },
  { group: 'insight', key: 'audit', path: 'audit', needs: 'manager' },
  { group: 'system', key: 'imports', path: 'imports', needs: 'administrator' },
  { group: 'system', key: 'catalog', path: 'catalog', needs: 'schoolAdmin' },
  { group: 'system', key: 'settings', path: 'settings', needs: 'administrator' },
  { group: 'system', key: 'status', path: 'status', needs: 'schoolAdmin' },
];
