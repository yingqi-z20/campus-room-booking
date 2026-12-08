import type { Locale } from '@rooms/shared';
import type {
  LoginRequest,
  SessionResponse,
  SessionUser,
  UpdateMeRequest,
} from '@rooms/shared/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { applyLocale } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { resetTabState } from '../lib/tab-state.ts';
import { acceptSession, announceSessionChange, sessionKey, useUser } from './session.tsx';

export function useSignIn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: LoginRequest) => api.post<SessionResponse>('/auth/login', body),
    meta: { quietErrors: true },
    onSuccess: (session) => {
      qc.setQueryData(sessionKey, acceptSession(session));
      announceSessionChange({ type: 'sign-in' });
    },
  });
}

export function useSignOut() {
  const qc = useQueryClient();
  const user = useUser();
  return useMutation({
    mutationFn: () => api.post<{ ok: true; redirect: string | null }>('/auth/logout'),
    onSettled: async (res) => {
      // The booking list and the assistant conversation stay with the person, not the computer.
      resetTabState();
      if (res && user) announceSessionChange({ type: 'sign-out', userId: user.id });
      if (res?.redirect) {
        window.location.assign(res.redirect);
        return;
      }
      await qc.invalidateQueries({ queryKey: sessionKey });
    },
  });
}

export function useUpdateMe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateMeRequest) => api.patch<SessionUser>('/me', body),
    onSuccess: (user) => {
      qc.setQueryData<SessionResponse>(sessionKey, (s) => (s ? { ...s, user } : s));
    },
  });
}

/** Switches the language at once, and remembers it in the profile when signed in. */
export function useChangeLocale() {
  const update = useUpdateMe();
  const qc = useQueryClient();
  return (locale: Locale) => {
    void applyLocale(locale);
    if (qc.getQueryData<SessionResponse>(sessionKey)?.user) update.mutate({ locale });
  };
}
