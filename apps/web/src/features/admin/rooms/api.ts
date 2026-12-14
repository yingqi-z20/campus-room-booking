import {
  ROOM_PHOTO_UPLOAD_FIELD,
  type AdminRoomDetail,
  type CreateRoomRequest,
  type RoomPhoto,
  type RoomSummary,
  type TemplateFamily,
  type UpdateRoomRequest,
  type UpdateRulesRequest,
} from '@rooms/shared/contracts';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../lib/api.ts';
import { bookingKeys } from '../../booking/api.ts';
import { notificationKeys } from '../../notifications/api.ts';
import { roomKeys } from '../../rooms/api.ts';
import { useRestrictionsChanged } from '../users/api.ts';

type Impact = { rejected: number; revoked: number; kept: number };
type RulesResult = { updated: number; approved: number; rejected: number };
export type { Impact, RulesResult };

export const roomAdminKeys = {
  detail: (id: string) => [...roomKeys.all, 'admin', id] as const,
  templates: (archived: boolean) => ['templates', { archived }] as const,
};

export const adminRoomQuery = (id: string) =>
  queryOptions({
    queryKey: roomAdminKeys.detail(id),
    queryFn: ({ signal }) => api.get<AdminRoomDetail>(`/admin/rooms/${id}`, undefined, signal),
  });

export function useAdminRoom(id: string) {
  return useQuery(adminRoomQuery(id));
}

/** Template families the viewer may assign: public ones and their departments' ones. */
export function useTemplates(archived = false, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: roomAdminKeys.templates(archived),
    queryFn: ({ signal }) => api.get<TemplateFamily[]>('/admin/templates', { archived }, signal),
    enabled: options.enabled ?? true,
  });
}

/** Room data changed: directory, calendars and, when bookings were closed, booking lists. */
function useRoomsChanged() {
  const qc = useQueryClient();
  return (bookingsToo: boolean) => {
    void qc.invalidateQueries({ queryKey: roomKeys.all });
    if (bookingsToo) {
      void qc.invalidateQueries({ queryKey: bookingKeys.all });
      void qc.invalidateQueries({ queryKey: notificationKeys.all });
    }
  };
}

export function useCreateRoom() {
  const changed = useRoomsChanged();
  return useMutation({
    mutationFn: (body: CreateRoomRequest) => api.post<{ id: string }>('/admin/rooms', body),
    onSuccess: () => changed(false),
    meta: { quietErrors: true },
  });
}

export function useUpdateRoom(id: string) {
  const changed = useRoomsChanged();
  const restrictionsChanged = useRestrictionsChanged();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateRoomRequest) =>
      api.put<{ room: AdminRoomDetail; impact: Impact }>(`/admin/rooms/${id}`, body),
    onSuccess: (res) => {
      qc.setQueryData(roomAdminKeys.detail(id), res.room);
      changed(res.impact.rejected + res.impact.revoked > 0);
      if (res.impact.revoked > 0) restrictionsChanged();
    },
    meta: { quietErrors: true },
  });
}

export function useUpdateRules() {
  const changed = useRoomsChanged();
  return useMutation({
    mutationFn: (body: UpdateRulesRequest) => api.post<RulesResult>('/admin/rooms/rules', body),
    // Check-in changes re-arm upcoming bookings, so booking lists refresh too.
    onSuccess: () => changed(true),
  });
}

export function useRoomPhoto(id: string) {
  const changed = useRoomsChanged();
  const upload = useMutation({
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append(ROOM_PHOTO_UPLOAD_FIELD, file);
      return api.put<{ photo: NonNullable<RoomSummary['photo']> }>(
        `/admin/rooms/${id}/photo`,
        form,
      );
    },
    onSuccess: () => changed(false),
  });
  const remove = useMutation({
    mutationFn: () => api.del<{ ok: true }>(`/admin/rooms/${id}/photo`),
    onSuccess: () => changed(false),
  });
  return { upload, remove };
}

/** The room's further photos: add one, take one out, reorder. */
export function useRoomGallery(id: string) {
  const changed = useRoomsChanged();
  const qc = useQueryClient();
  const setGallery = (gallery: RoomPhoto[]) =>
    qc.setQueryData<AdminRoomDetail>(roomAdminKeys.detail(id), (room) =>
      room ? { ...room, gallery } : room,
    );
  const add = useMutation({
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append(ROOM_PHOTO_UPLOAD_FIELD, file);
      return api.post<{ photo: RoomPhoto }>(`/admin/rooms/${id}/gallery`, form);
    },
    meta: { quietErrors: true },
  });
  const remove = useMutation({
    mutationFn: (fileId: string) => api.del<{ ok: true }>(`/admin/rooms/${id}/gallery/${fileId}`),
    onSuccess: () => changed(false),
  });
  const order = useMutation({
    mutationFn: (fileIds: string[]) =>
      api.put<{ gallery: RoomPhoto[] }>(`/admin/rooms/${id}/gallery`, { fileIds }),
    onSuccess: (res) => {
      setGallery(res.gallery);
      changed(false);
    },
    // Someone else changed the gallery: show theirs.
    onError: () => changed(false),
  });
  return { add, remove, order, refresh: () => changed(false) };
}

export function useRotateQr(id: string) {
  return useMutation({
    mutationFn: () => api.post<{ ok: true }>(`/admin/rooms/${id}/qr/rotate`),
  });
}
