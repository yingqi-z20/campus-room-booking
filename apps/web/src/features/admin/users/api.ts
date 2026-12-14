import type {
  AdminUser,
  AttendanceRecord,
  CreateUserRequest,
  GrantApplyRequest,
  GrantApplyResult,
  GrantChangeRequest,
  GrantPlan,
  Person,
  Restriction,
  RestrictionPage,
  RestrictRequest,
  SetRolesRequest,
  UpdateUserRequest,
  UpdateUserResponse,
  UserPage,
} from '@rooms/shared/contracts';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sessionKey, useSessionClient, useUser } from '../../../app/session.tsx';
import { api } from '../../../lib/api.ts';
import { bookingKeys } from '../../booking/api.ts';
import { useMyAttendanceChanged } from '../../mine/api.ts';
import { roomKeys } from '../../rooms/api.ts';
import type { Query } from '../api.ts';

export const userKeys = {
  all: ['users'] as const,
  list: (q: Query) => [...userKeys.all, 'list', q] as const,
  detail: (id: string) => [...userKeys.all, id] as const,
  attendance: (id: string) => [...userKeys.all, id, 'attendance'] as const,
};

export const restrictionKeys = {
  all: ['restrictions'] as const,
  list: (q: Query) => [...restrictionKeys.all, q] as const,
};

export function useAdminUsers(q: Query, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: userKeys.list(q),
    queryFn: ({ signal }) => api.get<UserPage>('/admin/users', q, signal),
    placeholderData: keepPreviousData,
    enabled: options.enabled ?? true,
  });
}

export function useAdminUser(id: string, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: userKeys.detail(id),
    queryFn: ({ signal }) => api.get<AdminUser>(`/admin/users/${id}`, undefined, signal),
    enabled: options.enabled ?? true,
  });
}

/** People and their roles changed: lists, details and (for oneself) the session. */
function useUsersChanged() {
  const qc = useQueryClient();
  const sessionClient = useSessionClient();
  const me = useUser()?.id;
  return (user: AdminUser) => {
    qc.setQueryData(userKeys.detail(user.id), user);
    void qc.invalidateQueries({ queryKey: userKeys.all });
    if (user.id === me) void sessionClient.invalidateQueries({ queryKey: sessionKey });
  };
}

export function useCreateUser() {
  const changed = useUsersChanged();
  return useMutation({
    mutationFn: (body: CreateUserRequest) => api.post<AdminUser>('/admin/users', body),
    meta: { quietErrors: true },
    onSuccess: changed,
  });
}

export function useUpdateUser(id: string) {
  const changed = useUsersChanged();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateUserRequest) =>
      api.put<UpdateUserResponse>(`/admin/users/${id}`, body),
    meta: { quietErrors: true },
    onSuccess: (res) => {
      changed(res.user);
      // Disabling withdraws upcoming bookings, which frees their rooms.
      if (res.withdrawn > 0) {
        void qc.invalidateQueries({ queryKey: bookingKeys.all });
        void qc.invalidateQueries({ queryKey: roomKeys.all });
        void qc.invalidateQueries({ queryKey: restrictionKeys.all });
      }
    },
  });
}

export function useSetRoles(id: string) {
  const changed = useUsersChanged();
  return useMutation({
    mutationFn: (body: SetRolesRequest) => api.put<AdminUser>(`/admin/users/${id}/roles`, body),
    meta: { quietErrors: true },
    onSuccess: changed,
  });
}

export function useAttendanceRecord(id: string, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: userKeys.attendance(id),
    queryFn: ({ signal }) =>
      api.get<AttendanceRecord>(`/admin/users/${id}/attendance`, undefined, signal),
    enabled: options.enabled ?? true,
  });
}

export function useRestrictions(q: Query) {
  return useQuery({
    queryKey: restrictionKeys.list(q),
    queryFn: ({ signal }) => api.get<RestrictionPage>('/admin/restrictions', q, signal),
    placeholderData: keepPreviousData,
  });
}

/** Omit people when a bulk revocation returns only counts and may include the manager. */
export function useRestrictionsChanged() {
  const qc = useQueryClient();
  const me = useUser()?.id;
  const refreshMine = useMyAttendanceChanged();
  return (people?: readonly Person[], { mayRestrict = false } = {}) => {
    if (people?.length === 0) return;
    void qc.invalidateQueries({ queryKey: restrictionKeys.all });
    void qc.invalidateQueries({ queryKey: userKeys.all });
    if (!people || people.some((p) => p.id === me)) refreshMine({ mayRestrict });
  };
}

export function useRestrict() {
  const changed = useRestrictionsChanged();
  return useMutation({
    mutationFn: (body: RestrictRequest) => api.post<Restriction>('/admin/restrictions', body),
    meta: { quietErrors: true },
    onSuccess: (restriction) => changed([restriction.user], { mayRestrict: true }),
  });
}

export function useLiftRestriction() {
  const changed = useRestrictionsChanged();
  return useMutation({
    mutationFn: ({ id, note }: { id: string; note: string }) =>
      api.post<Restriction>(`/admin/restrictions/${id}/lift`, { note }),
    meta: { quietErrors: true },
    onSuccess: (restriction) => changed([restriction.user]),
  });
}

export function usePlanGrants() {
  return useMutation({
    mutationFn: (body: GrantChangeRequest) => api.post<GrantPlan>('/admin/grants/plan', body),
    meta: { quietErrors: true },
  });
}

export function useApplyGrants() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: GrantApplyRequest) =>
      api.post<GrantApplyResult>('/admin/grants/apply', body),
    meta: { quietErrors: true },
    onSuccess: () => {
      // Room details list their managers; people show how many rooms they manage.
      void qc.invalidateQueries({ queryKey: roomKeys.all });
      void qc.invalidateQueries({ queryKey: userKeys.all });
    },
  });
}
