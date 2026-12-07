import {
  PHOTO_UPLOAD_FIELD,
  ReviewPhotoIds,
  type AttendanceRecord,
  type BookingOut,
  type BookingPage,
  type BookingStatus,
  type ItemResults,
  type ReviewInput,
} from '@rooms/shared/contracts';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { api, isApiError } from '../../lib/api.ts';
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

export function useSaveReview(id: string, success: string) {
  const refresh = useRefresh();
  const staged = useRef(new WeakMap<File, string>());
  const save = useMutation({
    mutationFn: async ({
      review,
      photos,
    }: {
      review: ReviewInput;
      photos: (File | string)[] | undefined;
    }) => {
      const path = `/bookings/${id}/review`;
      if (!photos) return api.put<BookingOut>(path, review);
      const photoIds: string[] = [];
      for (const photo of photos) {
        if (typeof photo === 'string') {
          photoIds.push(photo);
          continue;
        }
        let fileId = staged.current.get(photo);
        if (!fileId) {
          const form = new FormData();
          form.append(PHOTO_UPLOAD_FIELD, photo);
          const uploaded = await api.post<{ id: string }>(`${path}/photos`, form);
          fileId = uploaded.id;
          staged.current.set(photo, fileId);
        }
        photoIds.push(fileId);
      }
      try {
        return await api.put<BookingOut>(path, { ...review, photoIds });
      } catch (err) {
        if (isApiError(err, 'INVALID_REFERENCE')) {
          const rejected = ReviewPhotoIds.safeParse(err.data);
          const invalidIds = rejected.success ? rejected.data : photoIds;
          for (const [index, photo] of photos.entries()) {
            if (typeof photo !== 'string' && invalidIds.includes(photoIds[index]!)) {
              staged.current.delete(photo);
            }
          }
        }
        throw err;
      }
    },
    meta: { success, quietErrors: true },
    onSuccess: refresh,
  });
  return { save, stagedId: (file: File) => staged.current.get(file) };
}

export function useDeleteReview(success: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: true }>(`/bookings/${id}/review`),
    meta: { success },
    onSuccess: refresh,
  });
}
