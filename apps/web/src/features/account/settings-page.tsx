import { LOCALES } from '@rooms/shared';
import {
  MAX_PHONE,
  MIN_PASSWORD_LENGTH,
  Phone,
  type EmailPrefs,
  type SessionUser,
} from '@rooms/shared/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { useChangeLocale, useUpdateMe } from '../../app/account.ts';
import { useCapabilities, useSite, useUser } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { setThemeChoice, THEME_CHOICES, useTheme } from '../../lib/theme.ts';
import { Button } from '../../ui/button.tsx';
import { Field, Input, Segmented, Switch } from '../../ui/field.tsx';
import { Card, Facts, Notice, PageHeader } from '../../ui/layout.tsx';

export function SettingsPage() {
  const { t } = useI18n();
  useTitle(t('account.title'));
  const user = useUser();
  if (!user) return null;
  return (
    <>
      <PageHeader title={t('account.title')} description={t('account.description')} />
      <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
        <div className="flex flex-col gap-5">
          <ProfileCard user={user} />
          <PhoneCard user={user} />
          <LanguageCard />
          <ThemeCard />
        </div>
        <div className="flex flex-col gap-5">
          <EmailCard user={user} />
          {user.hasPassword ? <PasswordCard /> : null}
        </div>
      </div>
    </>
  );
}

function ProfileCard({ user }: { user: SessionUser }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const { roles } = user;
  const sep = locale === 'en' ? ', ' : '、';
  const roleLines = [
    roles.schoolAdmin ? t('account.profile.schoolAdmin') : null,
    roles.departments.length > 0
      ? t('account.profile.departmentAdmin', {
          departments: roles.departments.map((d) => format.name(d)).join(sep),
        })
      : null,
    roles.grantedRooms > 0
      ? t('account.profile.grantedRooms', { count: roles.grantedRooms })
      : null,
  ].filter((x) => x !== null);
  return (
    <Card title={t('account.profile.title')}>
      <Facts
        items={[
          [t('account.profile.name'), user.name],
          [
            t('account.profile.username'),
            <span key="u" className="font-mono text-xs">
              {user.username}
            </span>,
          ],
          [
            t('account.profile.email'),
            user.email ?? (
              <span key="e" className="text-muted">
                {t('account.profile.noEmail')}
              </span>
            ),
          ],
          [
            t('account.profile.department'),
            user.department ? (
              format.name(user.department)
            ) : (
              <span key="d" className="text-muted">
                {t('account.profile.noDepartment')}
              </span>
            ),
          ],
          [
            t('account.profile.roles'),
            roleLines.length > 0 ? (
              <span key="r" className="flex flex-col gap-0.5">
                {roleLines.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </span>
            ) : (
              <span key="r" className="text-muted">
                {t('account.profile.noRoles')}
              </span>
            ),
          ],
        ]}
      />
      {!user.hasPassword ? (
        <p className="mt-4 border-t border-line pt-3 text-xs leading-relaxed text-muted">
          {t('account.profile.synced')}
        </p>
      ) : null}
    </Card>
  );
}

/** The person's own contact number, shown on the pages of rooms they manage. */
function PhoneCard({ user }: { user: SessionUser }) {
  const { t } = useI18n();
  const update = useUpdateMe();
  const [value, setValue] = useState(user.phone ?? '');
  const [touched, setTouched] = useState(false);
  const parsed = Phone.safeParse(value);
  const next = parsed.success ? parsed.data : undefined;
  const changed = next !== undefined && next !== user.phone;
  const save = (phone: string | null) =>
    update.mutate(
      { phone },
      {
        onSuccess: (saved) => {
          setValue(saved.phone ?? '');
          setTouched(false);
          toast.success(phone ? t('account.phone.saved') : t('account.phone.cleared'));
        },
      },
    );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (parsed.success && changed) save(next ?? null);
  };
  return (
    <Card title={t('account.phone.title')} description={t('account.phone.hint')}>
      <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
        <Field
          label={t('account.phone.label')}
          error={touched && !parsed.success ? t('account.phone.invalid') : undefined}
        >
          {(control) => (
            <Input
              {...control}
              type="tel"
              autoComplete="tel"
              maxLength={MAX_PHONE}
              placeholder={t('account.phone.placeholder')}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onBlur={() => setTouched(value.trim() !== '')}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            variant="primary"
            loading={update.isPending}
            disabled={!changed && parsed.success}
          >
            {t('account.phone.save')}
          </Button>
          {user.phone ? (
            <Button variant="ghost" disabled={update.isPending} onClick={() => save(null)}>
              {t('account.phone.clear')}
            </Button>
          ) : null}
        </div>
      </form>
    </Card>
  );
}

function LanguageCard() {
  const { t, locale } = useI18n();
  const changeLocale = useChangeLocale();
  return (
    <Card title={t('account.language.title')} description={t('account.language.hint')}>
      <Segmented
        label={t('account.language.title')}
        value={locale}
        onChange={changeLocale}
        options={LOCALES.map((l) => ({
          value: l,
          label: <span lang={l}>{t(`common.language.${l}`)}</span>,
        }))}
      />
    </Card>
  );
}

const PREFS = [
  'decisions',
  'approvals',
  'attendance',
] as const satisfies readonly (keyof EmailPrefs)[];

/** Light or dark for this browser; the same choice as the header's appearance menu. */
function ThemeCard() {
  const { t } = useI18n();
  const { choice } = useTheme();
  return (
    <Card title={t('account.theme.title')} description={t('account.theme.hint')}>
      <Segmented
        label={t('account.theme.title')}
        value={choice}
        onChange={setThemeChoice}
        options={THEME_CHOICES.map((c) => ({ value: c, label: t(`common.theme.${c}`) }))}
      />
    </Card>
  );
}

function EmailCard({ user }: { user: SessionUser }) {
  const { t } = useI18n();
  const site = useSite();
  const caps = useCapabilities();
  const update = useUpdateMe();
  const disabled = !site.mail || !user.email;
  // "Approvals" only matters to people who approve.
  const shown = PREFS.filter((p) => p !== 'approvals' || caps.manager);
  return (
    <Card title={t('account.email.title')}>
      {!site.mail ? (
        <Notice tone="info" className="mb-4">
          {t('account.email.off')}
        </Notice>
      ) : !user.email ? (
        <Notice tone="warm" className="mb-4">
          {t('account.email.noEmail')}
        </Notice>
      ) : null}
      <div className="flex flex-col gap-4">
        {shown.map((pref) => (
          <Switch
            key={pref}
            checked={user.emailPrefs[pref]}
            disabled={disabled || update.isPending}
            label={t(`account.email.${pref}`)}
            description={t(`account.email.${pref}Hint`)}
            onChange={(on) =>
              update.mutate(
                { emailPrefs: { [pref]: on } },
                { onSuccess: () => toast.success(t('account.email.saved')) },
              )
            }
          />
        ))}
      </div>
    </Card>
  );
}

function PasswordCard() {
  const { t } = useI18n();
  const format = useFormat();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [touched, setTouched] = useState(false);
  const change = useMutation({
    mutationFn: (body: { current: string; next: string }) =>
      api.post<{ ok: true }>('/me/password', body),
    meta: { quietErrors: true },
    onSuccess: () => {
      toast.success(t('account.password.done'));
      setCurrent('');
      setNext('');
      setConfirm('');
      setTouched(false);
    },
  });
  // The server counts Unicode code points, not UTF-16 units.
  const nextLength = [...next].length;
  const tooShort = nextLength > 0 && nextLength < MIN_PASSWORD_LENGTH;
  const mismatch = confirm.length > 0 && confirm !== next;
  const ready = current.length > 0 && nextLength >= MIN_PASSWORD_LENGTH && confirm === next;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (ready) change.mutate({ current, next });
  };
  return (
    <Card title={t('account.password.title')} description={t('account.password.hint')}>
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <Field label={t('account.password.current')} required>
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('account.password.next')}
          required
          error={
            tooShort || (touched && nextLength < MIN_PASSWORD_LENGTH)
              ? t('account.password.tooShort')
              : undefined
          }
        >
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('account.password.confirm')}
          required
          error={mismatch ? t('account.password.mismatch') : undefined}
        >
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          )}
        </Field>
        {change.isError ? (
          <Notice tone="danger">{errorMessage(change.error, format)}</Notice>
        ) : null}
        <div>
          <Button type="submit" variant="primary" loading={change.isPending} disabled={!ready}>
            {t('account.password.submit')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
