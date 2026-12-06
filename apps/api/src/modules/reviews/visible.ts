import type { SQL } from 'drizzle-orm';
import { sql } from '../../db/client.ts';

/**
 * Reviews shown publicly and counted in ratings (on the `reviews` row aliased `alias`):
 * not hidden by a manager, and not of a session later recorded as a no-show. Correcting
 * the attendance back brings the review back. Supply the booking alias when the query already
 * joins the review to its booking.
 */
export const visibleReview = (alias: string, joinedBooking?: string): SQL => {
  const used = joinedBooking
    ? `${joinedBooking}.attendance is distinct from 'no_show'`
    : `not exists (select 1 from bookings vb where vb.id = ${alias}.booking_id and vb.attendance = 'no_show')`;
  return sql.raw(`(not ${alias}.hidden and ${used})`);
};
