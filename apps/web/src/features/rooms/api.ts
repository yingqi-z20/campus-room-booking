import type {
  CalendarResponse,
  CatalogResponse,
  RoomDetail,
  RoomListQuery,
  RoomPage,
  RoomReviews,
} from '@rooms/shared/contracts';
import { useInfiniteQuery, useQuery, keepPreviousData } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';
import type { QueryValue } from '../../lib/base.ts';

export const roomKeys = {
  catalog: ['catalog'] as const,
  all: ['rooms'] as const,
  list: (query: RoomListQuery) => ['rooms', 'list', query] as const,
  detail: (id: string) => ['rooms', 'detail', id] as const,
  calendar: (id: string, from: string, days: number) =>
    ['rooms', 'calendar', id, from, days] as const,
  reviews: (id: string) => ['rooms', 'reviews', id] as const,
};

/** Campuses, buildings, departments, tags and terms: small and rarely changed. */
export function useCatalog() {
  return useQuery({
    queryKey: roomKeys.catalog,
    queryFn: ({ signal }) => api.get<CatalogResponse>('/catalog', undefined, signal),
    staleTime: 10 * 60_000,
  });
}

export function useRooms(query: RoomListQuery, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: roomKeys.list(query),
    queryFn: ({ signal }) =>
      api.get<RoomPage>('/rooms', query as Record<string, QueryValue>, signal),
    placeholderData: keepPreviousData,
    enabled: options.enabled ?? true,
  });
}

export function useRoom(id: string) {
  return useQuery({
    queryKey: roomKeys.detail(id),
    queryFn: ({ signal }) => api.get<RoomDetail>(`/rooms/${id}`, undefined, signal),
  });
}

export function useCalendar(id: string, from: string, days = 7) {
  return useQuery({
    queryKey: roomKeys.calendar(id, from, days),
    queryFn: ({ signal }) =>
      api.get<CalendarResponse>(`/rooms/${id}/calendar`, { from, days }, signal),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
  });
}

export function useRoomReviews(id: string) {
  return useInfiniteQuery({
    queryKey: roomKeys.reviews(id),
    queryFn: ({ pageParam, signal }) =>
      api.get<RoomReviews>(`/rooms/${id}/reviews`, { cursor: pageParam, limit: 10 }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
