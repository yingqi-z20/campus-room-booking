import type {
  BatchResult,
  PreviewRequest,
  PreviewResponse,
  RoomPage,
  RoomSummary,
  SubmitRequest,
} from '@rooms/shared/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';
import { notificationKeys } from '../notifications/api.ts';
import { roomKeys } from '../rooms/api.ts';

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

const CODES_PER_REQUEST = 100;

/** Bookable rooms with these codes (case-insensitive), looked up 100 at a time. */
export async function roomsByCode(codes: readonly string[]): Promise<RoomSummary[]> {
  const unique = [...new Set(codes.map((c) => c.trim()).filter(Boolean))];
  const found: RoomSummary[] = [];
  for (let i = 0; i < unique.length; i += CODES_PER_REQUEST) {
    const chunk = unique.slice(i, i + CODES_PER_REQUEST);
    const page = await api.get<RoomPage>('/rooms', { codes: chunk, pageSize: CODES_PER_REQUEST });
    found.push(...page.items);
  }
  return found;
}
