import type { SQL } from 'drizzle-orm';
import { sql } from '../../db/client.ts';

/**
 * Reviews shown publicly and counted in ratings (on the `reviews` row aliased `alias`):
 * not hidden by a manager, and not of a session later recorded as a no-show. Correcting
 * the attendance back brings the review back.
 */
export const visibleReview = (alias: string): SQL =>
  sql.raw(
    `(not ${alias}.hidden and not exists (select 1 from bookings vb ` +
      `where vb.id = ${alias}.booking_id and vb.attendance = 'no_show'))`,
  );
