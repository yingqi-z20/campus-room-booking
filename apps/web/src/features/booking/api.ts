import {
  BOOKING_ATTACHMENT_FIELD,
  MAX_ROOM_LOOKUP_CODES,
  RoomCodeSpelling,
  type BatchResult,
  type NamedRef,
  type PreviewRequest,
  type PreviewResponse,
  type RoomCodeMatches,
  type StagedAttachment,
  type SubmitRequest,
} from '@rooms/shared/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { notificationKeys } from '../notifications/api.ts';
import { roomKeys } from '../rooms/api.ts';
import { draftSnapshot, setDraftAttachment, updateDraft } from './cart.ts';

export const bookingKeys = {
  all: ['bookings'] as const,
};

/** Checks every row of the list: blocked, needs approval, or confirmed at once. */
export function usePreview() {
  return useMutation({
    mutationFn: (body: PreviewRequest) => api.post<PreviewResponse>('/bookings/preview', body),
  });
}

/** Submits the checked list; the page handles the errors (fresh results come with them). */
export function useSubmitBooking() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SubmitRequest) => api.post<BatchResult>('/bookings', body),
    meta: { quietErrors: true },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: bookingKeys.all });
      void qc.invalidateQueries({ queryKey: roomKeys.all });
      void qc.invalidateQueries({ queryKey: notificationKeys.all });
    },
  });
}

/** Uploads the form's attachment as soon as it is picked; submitting claims it by ID. */
export function useStageAttachment() {
  const stage = useMutation({
    mutationFn: ({ file, signal }: { file: File; signal: AbortSignal }) => {
      const form = new FormData();
      form.append(BOOKING_ATTACHMENT_FIELD, file);
      return api.post<StagedAttachment>('/bookings/attachments', form, undefined, signal);
    },
    meta: { quietErrors: true },
  });
  return async (file: File) => {
    if (draftSnapshot().pendingUpload) return;
    const upload = new AbortController();
    updateDraft({ pendingUpload: upload, attachmentNeedsChoice: true, attachmentError: null });
    try {
      const attachment = await stage.mutateAsync({ file, signal: upload.signal });
      if (!upload.signal.aborted) setDraftAttachment(attachment);
    } catch (err) {
      if (!upload.signal.aborted) {
        updateDraft({ pendingUpload: null, attachmentError: errorMessage(err) });
      }
    }
  };
}

/** Keyed by the spelling in the CSV. An ambiguous spelling maps to null. */
export async function roomsByCode(codes: readonly string[]) {
  const unique = [...new Set(codes)].filter((code) => RoomCodeSpelling.safeParse(code).success);
  const found = new Map<string, NamedRef | null>();
  for (let i = 0; i < unique.length; i += MAX_ROOM_LOOKUP_CODES) {
    const chunk = unique.slice(i, i + MAX_ROOM_LOOKUP_CODES);
    const matches = await api.post<RoomCodeMatches>('/rooms/resolve-codes', { codes: chunk });
    for (const { requested, room } of matches) found.set(requested, room);
  }
  return found;
}
