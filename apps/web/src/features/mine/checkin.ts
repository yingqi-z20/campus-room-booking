import type { BookingOut } from '@rooms/shared/contracts';

/** What a row in My bookings offers for checking in ('closed' shows nothing). */
export type CheckinView = 'none' | 'soon' | 'open-app' | 'open-qr' | 'closed';

export function checkinView(b: Pick<BookingOut, 'status' | 'checkin'>, nowMs: number): CheckinView {
  const c = b.checkin;
  if (b.status !== 'approved' || c.mode === 'none' || !c.opensAt) return 'none';
  // A no-show a manager marked before the window closed is overturned by checking in.
  const waiting =
    c.attendance === null || c.attendance === 'expected' || c.attendance === 'no_show';
  if (!waiting) return 'none';
  if (nowMs < Date.parse(c.opensAt)) return 'soon';
  if (c.closesAt && nowMs >= Date.parse(c.closesAt)) return 'closed';
  return c.mode === 'app' ? 'open-app' : 'open-qr';
}
