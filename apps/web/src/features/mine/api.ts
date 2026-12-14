import {
  MissingBookingReview,
  PHOTO_UPLOAD_FIELD,
  ReviewPhotoIds,
  type AttendanceRecord,
  BookingOut,
  type BookingPage,
  type BookingStatus,
  type ItemResults,
  type ReviewInput,
  type ReviewPatch,
} from '@rooms/shared/contracts';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { sessionKey, useSessionClient, useUser } from '../../app/session.tsx';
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
  };
}

/** The restriction banner uses the session cache, separate from My bookings. */
export function useMyAttendanceChanged() {
  const qc = useQueryClient();
  const sessionClient = useSessionClient();
  const restrictedUntil = useUser()?.restrictedUntil;
  return ({ mayRestrict = false } = {}) => {
    void qc.invalidateQueries({ queryKey: mineKeys.attendance });
    // A pending refresh (e.g. after a preceding restriction) may still return the old state.
    if (mayRestrict || restrictedUntil || sessionClient.isFetching({ queryKey: sessionKey })) {
      void sessionClient.invalidateQueries({ queryKey: sessionKey });
    }
  };
}

function useRefreshAttendance() {
  const refresh = useRefresh();
  const changed = useMyAttendanceChanged();
  return (result: ItemResults | BookingOut) => {
    refresh();
    // Checking in or withdrawing can lift an existing restriction, never add one.
    if (!('succeeded' in result) || result.succeeded > 0) changed();
  };
}

/** Cancels sessions before their start and check-in. Each succeeds or fails on its own. */
export function useCancelBookings() {
  const refresh = useRefreshAttendance();
  return useMutation({
    mutationFn: (ids: readonly string[]) => api.post<ItemResults>('/bookings/cancel', { ids }),
    onSuccess: refresh,
  });
}

/** Check-in from the room's QR code: the server finds the booking whose window is open. */
export function useRoomCheckin() {
  const refresh = useRefreshAttendance();
  return useMutation({
    mutationFn: (body: { roomId: string; token: string }) => api.post<BookingOut>('/checkin', body),
    meta: { quietErrors: true },
    onSuccess: refresh,
  });
}

export function useCheckIn(success: string) {
  const refresh = useRefreshAttendance();
  return useMutation({
    mutationFn: (id: string) => api.post<BookingOut>(`/bookings/${id}/checkin`, {}),
    meta: { success },
    onSuccess: refresh,
  });
}

export function conflictingReview(err: unknown) {
  if (!isApiError(err, 'CONFLICT')) return null;
  const current = BookingOut.shape.review.unwrap().safeParse(err.data);
  return current.success ? current.data : null;
}

export const wasReviewDeleted = (err: unknown) =>
  isApiError(err, 'NOT_FOUND') && MissingBookingReview.safeParse(err.data).success;

const ambiguousWrite = (err: unknown) => !isApiError(err) || err.status === 0 || err.status >= 500;

const samePhotoIds = (ids: string[] | undefined, current: string[]) =>
  ids?.length === current.length && ids.every((id, i) => id === current[i]);

/** getRandomValues also works when the site is served over local HTTP. */
function newEditorId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function useSaveReview(booking: BookingOut, success: string) {
  const refresh = useRefresh();
  const staged = useRef(new WeakMap<File, string>());
  const baseline = useRef<Pick<ReviewPatch, 'score' | 'body'> | null>(booking.review);
  const uncertain = useRef<ReviewPatch | null>(null);
  const editorId = useRef<string | null>(null);
  const sequence = useRef(0);
  const nextAttempt = () => ({
    editorId: (editorId.current ??= newEditorId()),
    sequence: ++sequence.current,
  });
  const save = useMutation({
    mutationFn: async ({
      review,
      photos,
    }: {
      review: ReviewInput;
      photos: (File | string)[] | undefined;
    }) => {
      const path = `/bookings/${booking.id}/review`;
      const submit = async (photoIds?: string[]) => {
        const previous = uncertain.current;
        let initial = baseline.current;
        let expectedPhotoIds = review.expectedPhotoIds;
        if (!initial) {
          const submitted = { ...review, photoIds, createOnly: true, editAttempt: nextAttempt() };
          try {
            return await api.put<BookingOut>(path, submitted);
          } catch (err) {
            uncertain.current = ambiguousWrite(err) ? submitted : null;
            const current = conflictingReview(err);
            if (!current) throw err;
            initial = baseline.current = current;
            const currentIds = current.photos.map((p) => p.id);
            // Only a match with the interrupted PUT lets us continue without confirmation.
            if (
              !previous ||
              previous.score !== current.score ||
              (previous.body ?? '') !== current.body ||
              !samePhotoIds(previous.photoIds ?? [], currentIds)
            )
              throw err;
            expectedPhotoIds = currentIds;
          }
        } else if (photoIds && previous?.photoIds) {
          const { review: current } = await api.get<BookingOut>(`/bookings/${booking.id}`);
          if (current) {
            const currentIds = current.photos.map((p) => p.id);
            if (
              samePhotoIds(previous.photoIds, currentIds) ||
              samePhotoIds(previous.expectedPhotoIds, currentIds)
            ) {
              expectedPhotoIds = currentIds;
            }
          }
        }
        const patch: ReviewPatch = {
          editAttempt: nextAttempt(),
          expectedPhotoIds,
          photoIds,
          score: review.score === initial.score ? undefined : review.score,
          body: review.body === initial.body ? undefined : review.body,
        };
        try {
          return await api.patch<BookingOut>(path, patch);
        } catch (err) {
          if (wasReviewDeleted(err)) {
            baseline.current = null;
            uncertain.current = null;
            throw err;
          }
          // A disconnected request, unreadable response or gateway failure can hide a commit.
          const ambiguous = ambiguousWrite(err);
          if (ambiguous) {
            // Resend each attempted field with the editor's latest value, even when the
            // previous write is still in flight. Keep the baseline for untouched fields.
            baseline.current = {
              score: patch.score === undefined ? initial.score : undefined,
              body: patch.body === undefined ? initial.body : undefined,
            };
          }
          uncertain.current = ambiguous ? patch : null;
          throw err;
        }
      };
      if (!photos) return submit();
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
        return await submit(photoIds);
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
  return {
    save,
    stagedId: (file: File) => staged.current.get(file),
    forgetUpload: (file: File) => staged.current.delete(file),
  };
}

export function useDeleteReview(success: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: true }>(`/bookings/${id}/review`),
    meta: { success },
    onSuccess: refresh,
  });
}
