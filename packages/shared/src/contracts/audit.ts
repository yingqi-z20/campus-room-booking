import { z } from 'zod';
import { NamedRef } from './auth.ts';
import { CursorQuery, cursorPageOf, Day, Id, Instant, Text } from './common.ts';
import { Person } from './rooms.ts';

export const AuditQuery = CursorQuery.extend({
  /** Exact action ("booking.approve") or a family ending in a dot ("booking."). */
  action: Text(64).optional(),
  actorId: Id.optional(),
  roomId: Id.optional(),
  departmentId: Id.optional(),
  targetType: Text(32).optional(),
  targetId: Text(100).optional(),
  /** Campus calendar days, inclusive. */
  from: Day.optional(),
  to: Day.optional(),
});
export type AuditQuery = z.input<typeof AuditQuery>;

export const AuditEntry = z.object({
  id: Id,
  at: Instant,
  actor: Person.nullable(),
  /** Shown to university administrators only. */
  ip: z.string().nullable(),
  requestId: z.string().nullable(),
  action: z.string(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  room: z
    .object({ id: Id, code: z.string(), name: z.string(), nameEn: z.string().nullable() })
    .nullable(),
  department: NamedRef.nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

export const AuditPage = cursorPageOf(AuditEntry);
export type AuditPage = z.infer<typeof AuditPage>;
