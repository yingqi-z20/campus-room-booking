import type { SessionResponse, SessionUser } from '@rooms/shared/contracts';
import { useQuery, useQueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { createContext, use, useEffect, useRef, type ReactNode } from 'react';
import { applyLocale } from '../i18n/index.ts';
import { api, configureApi, setCsrfToken } from '../lib/api.ts';
import { BASE_PATH } from '../lib/base.ts';
import { claimTabState, resetTabState } from '../lib/tab-state.ts';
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
  setCsrfToken(session.csrfToken);
  clockSkewMs = Date.parse(session.site.serverTime) - Date.now();
  campusTz = session.site.campusTz;
  claimTabState(session.user?.id ?? null);
  return session;
}

async function fetchSession({ signal }: QueryFunctionContext): Promise<SessionResponse> {
  const session = await api.get<SessionResponse>('/auth/session', undefined, signal);
  signal.throwIfAborted();
  return acceptSession(session);
}

const SessionContext = createContext<SessionResponse | null>(null);

/**
 * Loads the session before rendering the app, keeps the CSRF token and the interface
 * language in step with it, and drops cached data when the signed-in user changes.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sessionKey,
    queryFn: fetchSession,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: 'always',
    retry: 2,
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
      const session = qc.getQueryData<SessionResponse>(sessionKey);
      if (data.type === 'sign-out' && data.userId === session?.user?.id) resetTabState();
      // The first session request in a new tab may still be reading the previous cookie.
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
  const previous = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (userId === undefined) return;
    // SSO returns in a fresh document. Wake other tabs as soon as it loads the session.
    if (previous.current === undefined && userId !== null)
      announceSessionChange({ type: 'sign-in' });
    if (previous.current !== undefined && previous.current !== userId) {
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== sessionKey[0] });
    }
    previous.current = userId;
  }, [qc, userId]);

  if (query.data) {
    return <SessionContext value={query.data}>{children}</SessionContext>;
  }
  if (query.isError) return <BootError error={query.error} onRetry={() => void query.refetch()} />;
  return <Splash />;
}

export function useSession(): SessionResponse {
  const session = use(SessionContext);
  if (!session) throw new Error('useSession outside SessionProvider');
  return session;
}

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
