import type {
  ScheduleApplyRequest,
  ScheduleChangeRequest,
  SchedulePlan,
  TemplateInput,
  TemplateVersionInput,
} from '@rooms/shared/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../lib/api.ts';
import { bookingKeys } from '../../booking/api.ts';
import { notificationKeys } from '../../notifications/api.ts';
import { roomKeys } from '../../rooms/api.ts';
import type { Impact } from '../rooms/api.ts';
import { useRestrictionsChanged } from '../users/api.ts';

const templateKeys = { all: ['templates'] as const };

function useTemplatesChanged() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: templateKeys.all });
    void qc.invalidateQueries({ queryKey: roomKeys.all });
  };
}

export function useCreateTemplate() {
  const changed = useTemplatesChanged();
  return useMutation({
    mutationFn: (body: TemplateInput) => api.post<{ id: string }>('/admin/templates', body),
    onSuccess: changed,
  });
}

export function useAddTemplateVersion(familyId: string) {
  const changed = useTemplatesChanged();
  return useMutation({
    mutationFn: (body: TemplateVersionInput) =>
      api.post<{ id: string }>(`/admin/templates/${familyId}/versions`, body),
    onSuccess: changed,
  });
}

export function useArchiveTemplate() {
  const changed = useTemplatesChanged();
  return useMutation({
    mutationFn: ({ familyId, archived }: { familyId: string; archived: boolean }) =>
      api.post<{ ok: true }>(`/admin/templates/${familyId}/archive`, { archived }),
    onSuccess: changed,
  });
}

export function usePlanSchedule() {
  return useMutation({
    mutationFn: (body: ScheduleChangeRequest) =>
      api.post<SchedulePlan>('/admin/schedule/plan', body),
    meta: { quietErrors: true },
  });
}

export function useApplySchedule() {
  const qc = useQueryClient();
  const restrictionsChanged = useRestrictionsChanged();
  return useMutation({
    mutationFn: (body: ScheduleApplyRequest) => api.post<Impact>('/admin/schedule/apply', body),
    meta: { quietErrors: true },
    onSuccess: (impact) => {
      void qc.invalidateQueries({ queryKey: roomKeys.all });
      void qc.invalidateQueries({ queryKey: bookingKeys.all });
      void qc.invalidateQueries({ queryKey: notificationKeys.all });
      if (impact.revoked > 0) restrictionsChanged();
    },
  });
}
