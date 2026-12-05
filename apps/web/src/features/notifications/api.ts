import type { MarkReadRequest, NotificationList } from '@rooms/shared/contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useUser } from '../../app/session.tsx';
import { api } from '../../lib/api.ts';

interface UnreadCount {
  unread: number;
}

export const notificationKeys = {
  all: ['notifications'] as const,
  unread: ['notifications', 'unread'] as const,
  list: (unreadOnly: boolean) => ['notifications', 'list', unreadOnly] as const,
};

/** The bell's count; refreshed every minute while the tab is visible. */
export function useUnreadCount() {
  const user = useUser();
  return useQuery({
    queryKey: notificationKeys.unread,
    queryFn: ({ signal }) => api.get<UnreadCount>('/notifications/unread', undefined, signal),
    enabled: user !== null,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    select: (d) => d.unread,
  });
}

export function useNotifications(unreadOnly: boolean) {
  return useInfiniteQuery({
    queryKey: notificationKeys.list(unreadOnly),
    queryFn: ({ pageParam, signal }) =>
      api.get<NotificationList>(
        '/notifications',
        { cursor: pageParam, limit: 30, unread: unreadOnly ? 'true' : undefined },
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useMarkRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: MarkReadRequest) => api.post<UnreadCount>('/notifications/read', body),
    onSuccess: (res) => {
      qc.setQueryData(notificationKeys.unread, res);
      void qc.invalidateQueries({ queryKey: notificationKeys.all });
    },
  });
}
