import type { AssistantReply, AssistantRequest } from '@rooms/shared/contracts';
import { useMutation } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';

/** One message to the booking assistant; the page shows the errors in the conversation. */
export function useAskAssistant() {
  return useMutation({
    mutationFn: (body: AssistantRequest) => api.post<AssistantReply>('/assistant', body),
    meta: { quietErrors: true },
  });
}
