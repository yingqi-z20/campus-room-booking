import { Eye, EyeOff, LogIn } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { useSignIn } from '../../app/account.ts';
import { useSession } from '../../app/session.tsx';
import { Logo, ThemeMenu } from '../../app/shell.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { ApiError } from '../../lib/api.ts';
import { apiUrl, BASE_PATH } from '../../lib/base.ts';
import { errorMessage } from '../../lib/errors.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Field, Input } from '../../ui/field.tsx';
import { Notice } from '../../ui/layout.tsx';
import { LanguageSwitch } from './language-switch.tsx';

/** A path inside the app to return to after signing in ("/" when missing or unsafe). */
export function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/login')) {
    return '/';
  }
  return value;
}

/** The sign-in page: university SSO first; local accounts are a fallback for administrators. */
export function LoginPage() {
  const { t } = useI18n();
  const format = useFormat();
  const session = useSession();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const signIn = useSignIn();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [showLocal, setShowLocal] = useState(false);

  if (session.user) return <Navigate to={next} replace />;

  const { sso, local } = session.auth;
  // An SSO failure comes back as ?error=CODE plus its message parameters.
  const returned = params.get('error');
  const returnedError = returned
    ? new ApiError(400, {
        code: returned as never,
        params: Object.fromEntries([...params].filter(([k]) => k !== 'error' && k !== 'next')),
      })
    : null;
  const error = signIn.error ?? returnedError;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    signIn.mutate({ username: username.trim(), password });
  };
  const startSso = () => {
    window.location.assign(apiUrl('/auth/sso/start', { returnTo: `${BASE_PATH}${next}` }));
  };
  const localOpen = !sso || showLocal;

  return (
    <div className="flex min-h-dvh flex-col bg-paper">
      <header className="flex items-center justify-between px-5 py-4 sm:px-8">
        <span className="flex items-center gap-2 text-base font-semibold text-ink">
          <Logo className="size-8" />
          {t('common.shell.footer')}
        </span>
        <div className="flex items-center gap-2">
          <LanguageSwitch />
          <ThemeMenu />
        </div>
      </header>
      <main id="main" className="flex flex-1 items-start justify-center px-4 pt-[8vh] pb-12">
        <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-sm sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight text-ink">{t('auth.heading')}</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">{t('auth.intro')}</p>

          {error ? (
            <Notice tone="danger" className="mt-5">
              {errorMessage(error, format)}
            </Notice>
          ) : null}

          {sso ? (
            <div className="mt-6">
              <Button
                variant="primary"
                className="w-full"
                icon={<LogIn className="size-4" aria-hidden />}
                onClick={startSso}
              >
                {t('auth.sso', { label: sso.label })}
              </Button>
              <p className="mt-2 text-xs leading-relaxed text-muted">{t('auth.ssoHint')}</p>
            </div>
          ) : null}

          {local && sso && !showLocal ? (
            <button
              type="button"
              className="mt-6 text-sm text-muted underline-offset-4 hover:text-ink hover:underline"
              onClick={() => setShowLocal(true)}
            >
              {t('auth.local')}
            </button>
          ) : null}

          {local && localOpen ? (
            <form onSubmit={submit} className="mt-6 flex flex-col gap-4" noValidate>
              <p className="text-sm text-muted">
                {sso ? t('auth.localHint') : t('auth.localOnly')}
              </p>
              <Field label={t('auth.username')} required>
                {(control) => (
                  <Input
                    {...control}
                    name="username"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                  />
                )}
              </Field>
              <Field label={t('auth.password')} required>
                {(control) => (
                  <div className="relative">
                    <Input
                      {...control}
                      name="password"
                      type={reveal ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="pr-10"
                      required
                    />
                    <IconButton
                      className="absolute top-1 right-1"
                      label={reveal ? t('auth.hidePassword') : t('auth.showPassword')}
                      icon={reveal ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      onClick={() => setReveal((r) => !r)}
                    />
                  </div>
                )}
              </Field>
              <Button
                type="submit"
                variant={sso ? 'secondary' : 'primary'}
                loading={signIn.isPending}
                disabled={username.trim() === '' || password === ''}
              >
                {t('auth.submit')}
              </Button>
            </form>
          ) : null}

          {!sso && !local ? (
            <Notice tone="warm" className="mt-6">
              {t('auth.noMethod')}
            </Notice>
          ) : null}
        </div>
      </main>
    </div>
  );
}
