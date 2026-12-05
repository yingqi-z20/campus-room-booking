import type { AdminUser, Restriction } from '@rooms/shared/contracts';
import { ListChecks, Pencil, ShieldCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useCapabilities } from '../../../app/session.tsx';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { useTitle } from '../../../lib/hooks.ts';
import { isId } from '../../../lib/ids.ts';
import { Badge } from '../../../ui/badge.tsx';
import { Button, cn, LinkButton } from '../../../ui/button.tsx';
import {
  Card,
  EmptyState,
  ErrorState,
  Facts,
  Loading,
  Notice,
  PageHeader,
} from '../../../ui/layout.tsx';
import { BackLink } from '../rooms/create.tsx';
import { useAdminUser, useAttendanceRecord } from './api.ts';
import { UserBadges } from './list.tsx';
import { LiftDialog, RestrictDialog, RestrictionItem } from './restriction-ui.tsx';
import { EditUserDialog, RolesDialog } from './user-form.tsx';

type Dialog = 'edit' | 'roles' | 'restrict' | null;

function Back() {
  const { t } = useI18n();
  return <BackLink to="/admin/users" label={t('users.detail.back')} />;
}

export function AdminUserPage() {
  const { id = '' } = useParams();
  const { t } = useI18n();
  if (!isId(id)) {
    return (
      <>
        <PageHeader back={<Back />} title={t('users.list.title')} />
        <EmptyState
          title={t('common.errorPage.notFoundTitle')}
          description={t('common.errorPage.notFoundBody')}
        />
      </>
    );
  }
  return <UserAdmin key={id} id={id} />;
}

function UserAdmin({ id }: { id: string }) {
  const { t } = useI18n();
  const format = useFormat();
  const caps = useCapabilities();
  const query = useAdminUser(id);
  const user = query.data;
  const [dialog, setDialog] = useState<Dialog>(null);
  const [lifting, setLifting] = useState<Restriction | null>(null);
  useTitle(user ? user.name : t('users.list.title'));

  if (query.isPending) return <Loading />;
  if (query.isError || !user) {
    return (
      <>
        <PageHeader back={<Back />} title={t('users.list.title')} />
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        back={<Back />}
        title={
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {user.name}
            <span className="font-mono text-base font-normal break-all text-muted">
              {user.username}
            </span>
            <UserBadges user={user} roles={false} />
          </span>
        }
        description={user.department ? format.name(user.department) : undefined}
        actions={
          <LinkButton
            to={`/admin/bookings?${new URLSearchParams({ q: user.username })}`}
            icon={<ListChecks className="size-4" aria-hidden />}
          >
            {t('users.detail.bookings')}
          </LinkButton>
        }
      />
      {!user.enabled ? (
        <Notice tone="warm" className="mb-5">
          {t('users.detail.disabledNotice')}
        </Notice>
      ) : null}
      {!caps.schoolAdmin ? (
        <Notice tone="info" className="mb-5">
          {t('users.detail.readOnly')}
        </Notice>
      ) : null}

      {/* Phones: details, roles, attendance. Wide screens: roles beside the other two. */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)] lg:items-start">
        <div className="min-w-0 lg:col-start-1">
          <BasicsCard user={user} onEdit={caps.schoolAdmin ? () => setDialog('edit') : undefined} />
        </div>
        <div
          className={cn(
            'min-w-0 lg:col-start-2 lg:row-start-1',
            caps.schoolAdmin && 'lg:row-span-2',
          )}
        >
          <RolesCard user={user} onEdit={caps.schoolAdmin ? () => setDialog('roles') : undefined} />
        </div>
        {caps.schoolAdmin ? (
          <div className="min-w-0 lg:col-start-1">
            <AttendanceCard
              user={user}
              onRestrict={() => setDialog('restrict')}
              onLift={setLifting}
            />
          </div>
        ) : null}
      </div>

      {dialog === 'edit' ? <EditUserDialog user={user} onClose={() => setDialog(null)} /> : null}
      {dialog === 'roles' ? <RolesDialog user={user} onClose={() => setDialog(null)} /> : null}
      {dialog === 'restrict' ? (
        <RestrictDialog
          person={{ id: user.id, name: user.name, username: user.username }}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {lifting ? <LiftDialog restriction={lifting} onClose={() => setLifting(null)} /> : null}
    </>
  );
}

function BasicsCard({ user, onEdit }: { user: AdminUser; onEdit: (() => void) | undefined }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const methods = [
    user.sso ? t('users.detail.signInSso') : null,
    user.hasPassword ? t('users.detail.signInPassword') : null,
  ].filter((m) => m !== null);
  const items: [string, ReactNode][] = [
    [t('users.detail.username'), <span className="font-mono break-all">{user.username}</span>],
    [t('users.detail.name'), user.name],
    [t('users.detail.email'), user.email ?? '—'],
    [t('users.detail.phone'), user.phone ?? '—'],
    [t('users.detail.department'), user.department ? format.name(user.department) : '—'],
    [t('users.detail.source'), t(`users.sources.${user.source}`)],
    [
      t('users.detail.signIn'),
      methods.length > 0
        ? methods.join(locale === 'en' ? ', ' : '、')
        : t('users.detail.signInPending'),
    ],
    [
      t('users.detail.lastLogin'),
      user.lastLoginAt ? format.instant(user.lastLoginAt) : t('users.detail.never'),
    ],
    [t('users.detail.createdAt'), format.instant(user.createdAt)],
  ];
  return (
    <Card
      title={t('users.detail.basics')}
      actions={
        onEdit ? (
          <Button size="sm" icon={<Pencil className="size-4" aria-hidden />} onClick={onEdit}>
            {t('users.detail.edit')}
          </Button>
        ) : null
      }
    >
      <Facts items={items} />
    </Card>
  );
}

function RolesCard({ user, onEdit }: { user: AdminUser; onEdit: (() => void) | undefined }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const { roles } = user;
  return (
    <Card
      title={t('users.detail.roles')}
      actions={
        onEdit ? (
          <Button size="sm" icon={<ShieldCheck className="size-4" aria-hidden />} onClick={onEdit}>
            {t('users.detail.editRoles')}
          </Button>
        ) : null
      }
    >
      <Facts
        items={[
          [
            t('users.detail.schoolAdmin'),
            roles.schoolAdmin ? (
              <Badge tone="brand">{t('admin.common.yes')}</Badge>
            ) : (
              t('admin.common.no')
            ),
          ],
          [
            t('users.detail.departments'),
            roles.departments.length > 0
              ? roles.departments.map((d) => format.name(d)).join(locale === 'en' ? ', ' : '、')
              : t('users.detail.none'),
          ],
          [
            t('users.detail.rooms'),
            <span className="flex flex-wrap items-baseline gap-x-2">
              {roles.grantedRooms > 0
                ? t('users.detail.roomCount', { count: roles.grantedRooms })
                : t('users.detail.none')}
              <Link
                to={`/admin/grants?userId=${user.id}`}
                className="text-sm text-brand hover:underline"
              >
                {t('users.detail.manageGrants')}
              </Link>
            </span>,
          ],
        ]}
      />
    </Card>
  );
}

function AttendanceCard({
  user,
  onRestrict,
  onLift,
}: {
  user: AdminUser;
  onRestrict: () => void;
  onLift: (r: Restriction) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const record = useAttendanceRecord(user.id);
  return (
    <Card
      title={t('users.attendance.title')}
      padded={false}
      actions={
        <Button size="sm" onClick={onRestrict}>
          {t('users.attendance.restrict')}
        </Button>
      }
    >
      {record.isPending ? (
        <Loading />
      ) : record.isError ? (
        <ErrorState error={record.error} onRetry={() => void record.refetch()} />
      ) : (
        <>
          <div className="px-4 py-3 text-sm leading-relaxed text-muted sm:px-5">
            <p>
              {t('users.attendance.policy', {
                threshold: record.data.policy.threshold,
                days: record.data.policy.windowDays,
                restrict: record.data.policy.restrictDays,
              })}
            </p>
            <p className="text-ink">
              {record.data.counting > 0
                ? t('users.attendance.counting', {
                    count: record.data.counting,
                    days: record.data.policy.windowDays,
                  })
                : t('users.attendance.countingNone', { days: record.data.policy.windowDays })}
            </p>
          </div>
          <h3 className="border-t border-line bg-paper px-4 py-2 text-xs font-medium text-muted sm:px-5">
            {t('users.attendance.restrictions')}
          </h3>
          {record.data.restrictions.length > 0 ? (
            <ul className="divide-y divide-line border-t border-line">
              {record.data.restrictions.map((r) => (
                <RestrictionItem key={r.id} restriction={r} showPerson={false} onLift={onLift} />
              ))}
            </ul>
          ) : (
            <p className="border-t border-line px-4 py-3 text-sm text-muted sm:px-5">
              {t('users.attendance.noRestrictions')}
            </p>
          )}
          <h3 className="border-t border-line bg-paper px-4 py-2 text-xs font-medium text-muted sm:px-5">
            {t('users.attendance.strikes')}
          </h3>
          {record.data.strikes.length > 0 ? (
            <ul className="divide-y divide-line border-t border-line">
              {record.data.strikes.map((s) => (
                <li
                  key={s.bookingId}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-sm sm:px-5"
                >
                  <span className="font-mono text-xs text-muted">{s.room.code}</span>
                  <span className="min-w-0 text-ink">{format.name(s.room)}</span>
                  <span className="text-muted">{format.session(s)}</span>
                  {s.voided ? <Badge tone="muted">{t('users.attendance.voided')}</Badge> : null}
                  {s.counted && !s.voided ? (
                    <Badge tone="warm">{t('users.attendance.counted')}</Badge>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="border-t border-line px-4 py-3 text-sm text-muted sm:px-5">
              {t('users.attendance.noStrikes')}
            </p>
          )}
        </>
      )}
    </Card>
  );
}
