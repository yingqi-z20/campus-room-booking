import type {
  AdminReview,
  AdminReviewPage,
  ApprovalPage,
  AuditPage,
  AttendanceRequest,
  BookingPage,
  CatalogEntryInput,
  CatalogKind,
  CatalogUsage,
  DecideRequest,
  ItemResults,
  LotteryApplyRequest,
  LotteryPlan,
  LotteryResult,
  MailTestRequest,
  ModerateRequest,
  RoomStatsPage,
  SettingsPatch,
  SettingsResponse,
  StatsOverview,
  SystemStatus,
  TermInput,
} from '@rooms/shared/contracts';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { sessionKey, useSessionClient } from '../../app/session.tsx';
import { api, isApiError } from '../../lib/api.ts';
import type { QueryValue } from '../../lib/base.ts';
import { bookingKeys } from '../booking/api.ts';
import { notificationKeys } from '../notifications/api.ts';
import { roomKeys } from '../rooms/api.ts';
import { userKeys } from './users/api.ts';

export type Query = Record<string, QueryValue>;

export const adminKeys = {
  approvals: (q: Query) => [...bookingKeys.all, 'approvals', q] as const,
  bookings: (q: Query) => [...bookingKeys.all, 'admin', q] as const,
  reviews: [...roomKeys.all, 'admin-reviews'] as const,
  stats: ['admin-stats'] as const,
  audit: ['admin-audit'] as const,
  catalogUsage: ['admin-catalog-usage'] as const,
  settings: ['admin-settings'] as const,
  status: ['admin-status'] as const,
};

/** Booking data changed: lists, calendars and the bell may all show it. */
export function useBookingsChanged() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: bookingKeys.all });
    void qc.invalidateQueries({ queryKey: roomKeys.all });
    void qc.invalidateQueries({ queryKey: notificationKeys.all });
  };
}

export function useApprovals(q: Query) {
  return useQuery({
    queryKey: adminKeys.approvals(q),
    queryFn: ({ signal }) => api.get<ApprovalPage>('/admin/approvals', q, signal),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });
}

export function useAdminBookings(q: Query) {
  return useQuery({
    queryKey: adminKeys.bookings(q),
    queryFn: ({ signal }) => api.get<BookingPage>('/admin/bookings', q, signal),
    placeholderData: keepPreviousData,
  });
}

export function useDecide() {
  const changed = useBookingsChanged();
  return useMutation({
    mutationFn: (body: DecideRequest) => api.post<ItemResults>('/admin/bookings/decide', body),
    onSuccess: changed,
  });
}

/** Keep the preview the reviewer saw until they close it or a stale confirmation refreshes it. */
export function useLotteryPlan(ids: string[]) {
  return useQuery({
    queryKey: ['lottery', ids],
    queryFn: ({ signal }) =>
      api.post<LotteryPlan>('/admin/bookings/lottery/plan', { ids }, undefined, signal),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  });
}

export function useApplyLottery() {
  const changed = useBookingsChanged();
  const qc = useQueryClient();
  const sessionClient = useSessionClient();
  return useMutation({
    // Never queue a confirmation for automatic submission on reconnect.
    networkMode: 'always',
    mutationFn: (body: LotteryApplyRequest) =>
      api.postOnce<LotteryResult>('/admin/bookings/lottery/apply', body),
    meta: { quietErrors: true },
    onSettled: (_, error) => {
      if (isApiError(error, 'CSRF_FAILED')) {
        // Refresh in the background. Only another click can submit the draw.
        void sessionClient.invalidateQueries({ queryKey: sessionKey });
        return;
      }
      changed();
      void qc.invalidateQueries({ queryKey: adminKeys.audit });
      void qc.invalidateQueries({ queryKey: adminKeys.stats });
    },
  });
}

export function useCorrectAttendance() {
  const changed = useBookingsChanged();
  return useMutation({
    mutationFn: (body: AttendanceRequest) =>
      api.post<ItemResults>('/admin/bookings/attendance', body),
    onSuccess: changed,
  });
}

export function useAdminReviews(q: Query) {
  return useQuery({
    queryKey: [...adminKeys.reviews, q],
    queryFn: ({ signal }) => api.get<AdminReviewPage>('/admin/reviews', q, signal),
    placeholderData: keepPreviousData,
  });
}

export function useModerateReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ bookingId, ...body }: ModerateRequest & { bookingId: string }) =>
      api.post<AdminReview>(`/admin/reviews/${bookingId}/moderate`, body),
    meta: { quietErrors: true },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: bookingKeys.all });
      void qc.invalidateQueries({ queryKey: roomKeys.all });
    },
  });
}

export function useRoomStatsPage(q: Query) {
  return useQuery({
    queryKey: [...adminKeys.stats, 'rooms', q],
    queryFn: ({ signal }) => api.get<RoomStatsPage>('/admin/stats/rooms', q, signal),
    placeholderData: keepPreviousData,
  });
}

/** The charts of the statistics page: the filters only, so paging and sorting keep them. */
export function useStatsOverview(q: Query) {
  return useQuery({
    queryKey: [...adminKeys.stats, 'overview', q],
    queryFn: ({ signal }) => api.get<StatsOverview>('/admin/stats/overview', q, signal),
    placeholderData: keepPreviousData,
  });
}

export function useAuditLog(q: Query) {
  return useInfiniteQuery({
    queryKey: [...adminKeys.audit, q],
    queryFn: ({ pageParam, signal }) =>
      api.get<AuditPage>('/admin/audit', { ...q, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });
}

/** How many rooms, buildings, members… use each catalog entry. */
export function useCatalogUsage() {
  return useQuery({
    queryKey: adminKeys.catalogUsage,
    queryFn: ({ signal }) => api.get<CatalogUsage>('/admin/catalog/usage', undefined, signal),
  });
}

/** A catalog entry or term changed: everything that shows their names reloads. */
function useCatalogChanged() {
  const qc = useQueryClient();
  const sessionClient = useSessionClient();
  return () => {
    void sessionClient.invalidateQueries({ queryKey: sessionKey });
    for (const queryKey of [
      roomKeys.catalog,
      adminKeys.catalogUsage,
      roomKeys.all,
      userKeys.all,
      adminKeys.audit,
    ]) {
      void qc.invalidateQueries({ queryKey });
    }
  };
}

/** Saves a campus, building, department or tag (`id` null creates one). */
export function useSaveCatalogEntry(kind: CatalogKind) {
  const changed = useCatalogChanged();
  return useMutation({
    mutationFn: ({ id, body }: { id: string | null; body: CatalogEntryInput }) =>
      id
        ? api.put<{ id: string }>(`/admin/catalog/${kind}/${id}`, body)
        : api.post<{ id: string }>(`/admin/catalog/${kind}`, body),
    meta: { quietErrors: true },
    onSuccess: changed,
  });
}

export function useSaveTerm() {
  const changed = useCatalogChanged();
  return useMutation({
    mutationFn: ({ id, body }: { id: string | null; body: TermInput }) =>
      id
        ? api.put<{ id: string }>(`/admin/terms/${id}`, body)
        : api.post<{ id: string }>('/admin/terms', body),
    meta: { quietErrors: true },
    onSuccess: changed,
  });
}

/** Deletes a catalog entry, or a term with kind 'terms'. */
export function useDeleteCatalogEntry() {
  const changed = useCatalogChanged();
  return useMutation({
    mutationFn: ({ kind, id }: { kind: CatalogKind | 'terms'; id: string }) =>
      api.del<{ ok: true }>(
        kind === 'terms' ? `/admin/terms/${id}` : `/admin/catalog/${kind}/${id}`,
      ),
    meta: { quietErrors: true },
    onSettled: changed,
  });
}

export function useSystemSettings() {
  return useQuery({
    queryKey: adminKeys.settings,
    queryFn: ({ signal }) => api.get<SettingsResponse>('/admin/settings', undefined, signal),
  });
}

/** Saves some settings; the response (all settings) replaces the cached copy. */
export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatch) => api.put<SettingsResponse>('/admin/settings', patch),
    meta: { quietErrors: true },
    onSuccess: (data) => {
      qc.setQueryData(adminKeys.settings, data);
      void qc.invalidateQueries({ queryKey: adminKeys.audit });
    },
  });
}

/** Mail and background jobs; kept fresh while the page is open. */
export function useSystemStatus() {
  return useQuery({
    queryKey: adminKeys.status,
    queryFn: ({ signal }) => api.get<SystemStatus>('/admin/system/status', undefined, signal),
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function useRetryMail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) =>
      api.post<{ requeued: number }>('/admin/system/mail/retry', { ids }),
    meta: { quietErrors: true },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: adminKeys.status });
      void qc.invalidateQueries({ queryKey: adminKeys.audit });
    },
  });
}

export function useTestMail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: MailTestRequest) =>
      api.post<{ to: string }>('/admin/system/mail/test', body),
    meta: { quietErrors: true },
    onSuccess: () => void qc.invalidateQueries({ queryKey: adminKeys.audit }),
  });
}
