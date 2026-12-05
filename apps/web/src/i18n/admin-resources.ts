import { admin } from '../features/admin/messages.ts';
import { approvals } from '../features/admin/messages/approvals.ts';
import { audit } from '../features/admin/messages/audit.ts';
import { catalogAdmin } from '../features/admin/messages/catalog-admin.ts';
import { grants } from '../features/admin/messages/grants.ts';
import { imports } from '../features/admin/messages/imports.ts';
import { records } from '../features/admin/messages/records.ts';
import { restrictions } from '../features/admin/messages/restrictions.ts';
import { reviewAdmin } from '../features/admin/messages/reviews.ts';
import { roomAdmin } from '../features/admin/messages/room-admin.ts';
import { schedule } from '../features/admin/messages/schedule.ts';
import { systemSettings } from '../features/admin/messages/settings.ts';
import { stats } from '../features/admin/messages/stats.ts';
import { systemStatus } from '../features/admin/messages/status.ts';
import { users } from '../features/admin/messages/users.ts';

/** Catalogs of the administration pages: loaded with them, as most people never open them. */
export const adminAreas = {
  admin,
  approvals,
  audit,
  catalogAdmin,
  grants,
  imports,
  records,
  restrictions,
  reviewAdmin,
  roomAdmin,
  schedule,
  stats,
  systemSettings,
  systemStatus,
  users,
} as const;
