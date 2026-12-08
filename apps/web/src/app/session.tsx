import type { SessionResponse, SessionUser } from '@rooms/shared/contracts';
import {
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryFunctionContext,
} from '@tanstack/react-query';
import { createContext, use, useEffect, useRef, type ReactNode } from 'react';
import { applyLocale } from '../i18n/index.ts';
import { api, configureApi, isApiError, SESSION_PATH, setApiSession } from '../lib/api.ts';
import { BASE_PATH } from '../lib/base.ts';
import { claimTabState, resetTabState, tabStateOwner } from '../lib/tab-state.ts';
import { BootError, Splash } from './boot.tsx';

export const sessionKey = ['session'] as const;

type SessionChange = { type: 'sign-in' } | { type: 'sign-out'; userId: string };
let sessionChannel: BroadcastChannel | undefined;

export function announceSessionChange(change: SessionChange): void {
  sessionChannel?.postMessage(change);
}

let clockSkewMs = 0;
let campusTz = 'Asia/Shanghai';

/** Server time now (the browser clock corrected by the offset seen at the last session fetch). */
export const serverNowMs = () => Date.now() + clockSkewMs;
export const currentCampusTz = () => campusTz;

/** Records what every later request needs from a session response. */
export function acceptSession(session: SessionResponse): SessionResponse {
  const userId = session.user?.id ?? null;
  setApiSession(userId, session.csrfToken);
  claimTabState(userId);
  clockSkewMs = Date.parse(session.site.serverTime) - Date.now();
  campusTz = session.site.campusTz;
  return session;
}

/** Apply a confirmed logout even while a tab is loading or its session refresh is offline. */
export function clearSignedOutSession(qc: QueryClient, userId: string): void {
  const session = qc.getQueryData<SessionResponse>(sessionKey);
  if (userId === (session?.user?.id ?? tabStateOwner())) resetTabState();
  if (session?.user?.id !== userId) return;
  setApiSession(null, null);
  qc.setQueryData<SessionResponse>(sessionKey, { ...session, user: null, csrfToken: null });
}

async function fetchSession({ client, signal }: QueryFunctionContext): Promise<SessionResponse> {
  let session: SessionResponse;
  try {
    session = await api.get<SessionResponse>(SESSION_PATH, undefined, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!isApiError(error, 'UNAUTHENTICATED')) throw error;
    setApiSession(null, null);
    // A gateway may return 401 instead of the API's anonymous session. Keep the login methods.
    const cached = client.getQueryData<SessionResponse>(sessionKey);
    if (!cached) throw error;
    return { ...cached, user: null, csrfToken: null };
  }
  signal.throwIfAborted();
  return acceptSession(session);
}

const SessionContext = createContext<{ session: SessionResponse; client: QueryClient } | null>(
  null,
);

/**
 * Loads the session before rendering the app and keeps the CSRF token and language in step.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sessionKey,
    queryFn: fetchSession,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: 'always',
    retry: (count, error) => count < 2 && !isApiError(error, 'UNAUTHENTICATED'),
  });

  useEffect(() => {
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(`rooms.session:${BASE_PATH}`);
    } catch {
      // Suspended tabs and browsers without a channel recheck the cookie on focus.
      return;
    }
    sessionChannel = channel;
    channel.onmessage = async ({ data }: MessageEvent<SessionChange>) => {
      if (data.type === 'sign-out') clearSignedOutSession(qc, data.userId);
      // Replace an initial fetch explicitly. Once cached, invalidation also moves callers
      // waiting for a fresh CSRF token onto the replacement fetch.
      if (qc.getQueryData(sessionKey) === undefined)
        await qc.cancelQueries({ queryKey: sessionKey });
      await qc.invalidateQueries({ queryKey: sessionKey });
    };
    return () => {
      channel.close();
      sessionChannel = undefined;
    };
  }, [qc]);

  useEffect(() => {
    configureApi({
      refreshSession: () =>
        qc.fetchQuery({ queryKey: sessionKey, queryFn: fetchSession, staleTime: 0 }),
      onSignedOut: () => void qc.invalidateQueries({ queryKey: sessionKey }),
    });
  }, [qc]);

  const userLocale = query.data?.user?.locale;
  useEffect(() => {
    if (userLocale) void applyLocale(userLocale);
  }, [userLocale]);

  const userId = query.data ? (query.data.user?.id ?? null) : undefined;
  const seenFirstSession = useRef(false);
  useEffect(() => {
    if (seenFirstSession.current || userId === undefined) return;
    seenFirstSession.current = true;
    // SSO returns in a fresh document. Wake other tabs as soon as it loads the session.
    if (userId !== null) announceSessionChange({ type: 'sign-in' });
  }, [userId]);

  if (query.data) {
    return <SessionContext value={{ session: query.data, client: qc }}>{children}</SessionContext>;
  }
  if (query.isError) return <BootError error={query.error} onRetry={() => void query.refetch()} />;
  return <Splash />;
}

function useSessionContext() {
  const context = use(SessionContext);
  if (!context) throw new Error('useSession outside SessionProvider');
  return context;
}

export const useSession = (): SessionResponse => useSessionContext().session;
export const useSessionClient = (): QueryClient => useSessionContext().client;
export const useUser = (): SessionUser | null => useSession().user;
export const useSite = () => useSession().site;

export interface Capabilities {
  /** Approves, sees applicants, attendance, reviews, statistics of some rooms. */
  manager: boolean;
  /** Department or university administrator: rooms, templates, schedules, grants, users. */
  administrator: boolean;
  schoolAdmin: boolean;
}

export function capabilitiesOf(user: SessionUser | null): Capabilities {
  const roles = user?.roles;
  const schoolAdmin = roles?.schoolAdmin ?? false;
  const administrator = schoolAdmin || (roles?.departments.length ?? 0) > 0;
  return { schoolAdmin, administrator, manager: administrator || (roles?.grantedRooms ?? 0) > 0 };
}

export const useCapabilities = (): Capabilities => capabilitiesOf(useUser());
