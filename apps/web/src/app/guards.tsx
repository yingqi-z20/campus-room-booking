import { QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Navigate, useLocation, useRouteError } from 'react-router';
import { useI18n } from '../i18n/index.ts';
import { createQueryClient } from '../lib/query.ts';
import { Button, LinkButton } from '../ui/button.tsx';
import { useCapabilities, useUser, type Capabilities } from './session.tsx';

/** A late mutation response can only update the cache of the account that started it. */
function UserPages({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** Signed-out visitors go to the sign-in page and come back afterwards. */
export function RequireUser({ children }: { children: ReactNode }) {
  const user = useUser();
  const location = useLocation();
  if (!user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <UserPages key={user.id}>{children}</UserPages>;
}

/** Pages for some roles only; others see "not found" (the server refuses them anyway). */
export function RequireCapability({
  capability,
  children,
}: {
  capability: keyof Capabilities;
  children: ReactNode;
}) {
  const caps = useCapabilities();
  return caps[capability] ? <>{children}</> : <NotFound />;
}

export function NotFound() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <h1 className="text-xl font-semibold text-ink">{t('common.errorPage.notFoundTitle')}</h1>
      <p className="max-w-md text-sm text-muted">{t('common.errorPage.notFoundBody')}</p>
      <LinkButton to="/" variant="primary" className="mt-2">
        {t('common.errorPage.goHome')}
      </LinkButton>
    </div>
  );
}

/** Rendering errors inside the router (a bug, or a chunk that failed to load after a deploy). */
export function RouteError() {
  const { t } = useI18n();
  const error = useRouteError();
  if (import.meta.env.DEV) console.error(error);
  return (
    <div className="flex min-h-[60dvh] flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-xl font-semibold text-ink">{t('common.errorPage.title')}</h1>
      <p className="max-w-md text-sm text-muted">{t('common.errorPage.body')}</p>
      <div className="mt-2 flex gap-2">
        <Button variant="primary" onClick={() => window.location.reload()}>
          {t('common.errorPage.reload')}
        </Button>
        <LinkButton to="/">{t('common.errorPage.goHome')}</LinkButton>
      </div>
    </div>
  );
}
