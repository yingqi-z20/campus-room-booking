import type { Locale } from '@rooms/shared';
import type {
  LoginRequest,
  SessionResponse,
  SessionUser,
  UpdateMeRequest,
} from '@rooms/shared/contracts';
import { useMutation } from '@tanstack/react-query';
import { applyLocale } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { resetTabState, tabStateOwner } from '../lib/tab-state.ts';
import {
  acceptSession,
  announceSessionChange,
  clearSignedOutSession,
  sessionKey,
  useSessionClient,
  useUser,
} from './session.tsx';

export function useSignIn() {
  const qc = useSessionClient();
  return useMutation({
    mutationFn: (body: LoginRequest) => api.post<SessionResponse>('/auth/login', body),
    meta: { quietErrors: true },
    onSuccess: async (session) => {
      await qc.cancelQueries({ queryKey: sessionKey });
      qc.setQueryData(sessionKey, acceptSession(session));
      announceSessionChange({ type: 'sign-in' });
    },
  });
}

export function useSignOut() {
  const qc = useSessionClient();
  const user = useUser();
  return useMutation({
    mutationFn: () => api.post<{ ok: true; redirect: string | null }>('/auth/logout'),
    onSettled: async (res) => {
      // The booking list and the assistant conversation stay with the person, not the computer.
      if (user && res) {
        clearSignedOutSession(qc, user.id);
        announceSessionChange({ type: 'sign-out', userId: user.id });
      } else if (user?.id === tabStateOwner()) {
        resetTabState();
      }
      const refreshed = qc.invalidateQueries({ queryKey: sessionKey });
      if (res?.redirect) {
        window.location.assign(res.redirect);
        return;
      }
      await refreshed;
    },
  });
}

export function useUpdateMe() {
  const qc = useSessionClient();
  return useMutation({
    mutationFn: (body: UpdateMeRequest) => api.patch<SessionUser>('/me', body),
    onSuccess: (user) => {
      qc.setQueryData<SessionResponse>(sessionKey, (s) =>
        s?.user?.id === user.id ? { ...s, user } : s,
      );
      // Replace any read that predates the save, using the account the cookie now belongs to.
      void qc.invalidateQueries({ queryKey: sessionKey });
    },
  });
}

/** Switches the language at once, and remembers it in the profile when signed in. */
export function useChangeLocale() {
  const update = useUpdateMe();
  const qc = useSessionClient();
  return (locale: Locale) => {
    void applyLocale(locale);
    if (qc.getQueryData<SessionResponse>(sessionKey)?.user) update.mutate({ locale });
  };
}
