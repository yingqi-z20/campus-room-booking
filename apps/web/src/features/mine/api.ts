import type {
  AttendanceRecord,
  BookingOut,
  BookingPage,
  BookingStatus,
  ItemResults,
  ReviewInput,
} from '@rooms/shared/contracts';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';
import { bookingKeys } from '../booking/api.ts';
import { notificationKeys } from '../notifications/api.ts';
import { roomKeys } from '../rooms/api.ts';

export type When = 'upcoming' | 'past' | 'all';

export interface MineQuery {
  when: When;
  status: readonly BookingStatus[] | undefined;
  page: number;
  pageSize: number;
}

export const mineKeys = {
  list: (q: MineQuery) => [...bookingKeys.all, 'mine', q] as const,
  attendance: ['attendance', 'me'] as const,
};

export function useMyBookings(q: MineQuery) {
  return useQuery({
    queryKey: mineKeys.list(q),
    queryFn: ({ signal }) =>
      api.get<BookingPage>(
        '/bookings/mine',
        {
          when: q.when,
          status: q.status ? [...q.status] : undefined,
          page: q.page,
          pageSize: q.pageSize,
        },
        signal,
      ),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
  });
}

/** No-shows that count towards a restriction, and the policy behind it. */
export function useMyAttendance() {
  return useQuery({
    queryKey: mineKeys.attendance,
    queryFn: ({ signal }) => api.get<AttendanceRecord>('/me/attendance', undefined, signal),
  });
}

function useRefresh() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: bookingKeys.all });
    void qc.invalidateQueries({ queryKey: roomKeys.all });
    void qc.invalidateQueries({ queryKey: notificationKeys.all });
    void qc.invalidateQueries({ queryKey: mineKeys.attendance });
  };
}

/** Cancels bookings that have not started; each id succeeds or fails on its own. */
export function useCancelBookings() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (ids: readonly string[]) => api.post<ItemResults>('/bookings/cancel', { ids }),
    onSuccess: refresh,
  });
}

/** Check-in from the room's QR code: the server finds the booking whose window is open. */
export function useRoomCheckin() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: { roomId: string; token: string }) => api.post<BookingOut>('/checkin', body),
    meta: { quietErrors: true },
    onSuccess: refresh,
  });
}

export function useCheckIn(success: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => api.post<BookingOut>(`/bookings/${id}/checkin`, {}),
    meta: { success },
    onSuccess: refresh,
  });
}

export function useSaveReview(success: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, review }: { id: string; review: ReviewInput }) =>
      api.put<BookingOut>(`/bookings/${id}/review`, review),
    meta: { success },
    onSuccess: refresh,
  });
}

export function useDeleteReview(success: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: true }>(`/bookings/${id}/review`),
    meta: { success },
    onSuccess: refresh,
  });
}
