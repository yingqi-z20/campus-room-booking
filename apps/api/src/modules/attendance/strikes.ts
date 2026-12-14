import { sql, type Tx } from '../../db/client.ts';
import type { AuditEntry } from '../audit/audit.ts';
import type { NotifyEvent } from '../notifications/notify.ts';

/**
 * Corrections and withdrawals undo the same penalties. The caller holds the
 * applicant and booking locks, and delivers the notices before committing.
 */
export async function voidStrikes(
  tx: Tx,
  bookingIds: readonly string[],
  actorId: string | null,
  now: Date,
): Promise<{ events: NotifyEvent[]; audits: AuditEntry[] }> {
  const events: NotifyEvent[] = [];
  const audits: AuditEntry[] = [];
  if (!bookingIds.length) return { events, audits };

  // The applicant locks serialize all changes to these strikes and restrictions.
  const strikes = await tx.query<{ restriction_id: string | null }>(sql`
    update no_show_strikes set voided = true, restriction_id = null
    where not voided and booking_id = any(${sql.param([...bookingIds])}::uuid[])
    returning old.restriction_id`);
  const linked = [...new Set(strikes.flatMap((s) => (s.restriction_id ? [s.restriction_id] : [])))];
  if (!linked.length) return { events, audits };

  const lifted = await tx.query<{ id: string; user_id: string }>(sql`
    update booking_restrictions set lifted_at = ${now}, lifted_by = ${actorId}
    where id = any(${sql.param(linked)}::uuid[]) and source = 'auto'
      and lifted_at is null and ends_at > ${now}
    returning id, user_id`);
  if (!lifted.length) return { events, audits };

  // The other strikes behind a lifted restriction count again.
  await tx.query(sql`
    update no_show_strikes set restriction_id = null
    where restriction_id = any(${sql.param(lifted.map((l) => l.id))}::uuid[])`);
  for (const l of lifted) {
    events.push({ userId: l.user_id, type: 'restriction_lifted', reason: 'strike_voided' });
    audits.push({
      action: 'restriction.lift',
      targetType: 'restriction',
      targetId: l.id,
      data: { userId: l.user_id, reason: 'strike_voided' },
    });
  }
  return { events, audits };
}
