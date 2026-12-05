import { USER_ROLE_FILTERS, type AdminUser } from '@rooms/shared/contracts';
import { Plus, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useCapabilities } from '../../../app/session.tsx';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { pageParam, useSearchPatch, useSearchText, useTitle } from '../../../lib/hooks.ts';
import { isId } from '../../../lib/ids.ts';
import { Badge } from '../../../ui/badge.tsx';
import { Button, cn, LinkButton } from '../../../ui/button.tsx';
import { Input, Select } from '../../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../../ui/layout.tsx';
import { Pager } from '../../../ui/table.tsx';
import { useCatalog } from '../../rooms/api.ts';
import type { Query } from '../api.ts';
import { useAdminUsers } from './api.ts';
import { CreateUserDialog } from './user-form.tsx';

const PAGE_SIZE = 50;
const STATES = ['enabled', 'disabled'] as const;

export function UsersPage() {
  const { t } = useI18n();
  const format = useFormat();
  useTitle(t('users.list.title'));
  const caps = useCapabilities();
  const catalog = useCatalog();
  const [params, patch] = useSearchPatch();
  const departmentParam = params.get('departmentId');
  const departmentId = departmentParam && isId(departmentParam) ? departmentParam : undefined;
  const role = USER_ROLE_FILTERS.find((r) => r === params.get('role'));
  const state = STATES.find((s) => s === params.get('state'));
  const q = params.get('q')?.trim() ?? '';
  const page = pageParam(params);
  const search = useSearchText(q, (text) => patch({ q: text }));
  const [creating, setCreating] = useState(false);
  const filtered = Boolean(departmentId || role || state || q);

  const query: Query = {
    page,
    pageSize: PAGE_SIZE,
    ...(q ? { q } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(role ? { role } : {}),
    ...(state ? { enabled: state === 'enabled' ? 'true' : 'false' } : {}),
  };
  const roleLabel = {
    school: t('users.list.roleSchool'),
    department: t('users.list.roleDepartment'),
    manager: t('users.list.roleManager'),
    none: t('users.list.roleNone'),
  };

  return (
    <>
      <PageHeader
        title={t('users.list.title')}
        description={
          caps.schoolAdmin ? t('users.list.description') : t('users.list.descriptionReadOnly')
        }
        actions={
          caps.schoolAdmin ? (
            <>
              <LinkButton
                to="/admin/imports?kind=users"
                icon={<Upload className="size-4" aria-hidden />}
              >
                {t('users.list.import')}
              </LinkButton>
              <Button
                variant="primary"
                icon={<Plus className="size-4" aria-hidden />}
                onClick={() => setCreating(true)}
              >
                {t('users.list.create')}
              </Button>
            </>
          ) : null
        }
      />
      <Card padded={false}>
        <div className="grid grid-cols-2 gap-3 border-b border-line px-4 py-3 sm:px-5 lg:grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,1fr))] lg:items-end">
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted lg:col-span-1">
            {t('admin.common.search')}
            <Input
              type="search"
              value={search.text}
              maxLength={64}
              placeholder={t('users.list.search')}
              onChange={(e) => search.onChange(e.target.value)}
            />
          </label>
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted sm:col-span-1">
            {t('admin.common.department')}
            <Select
              value={departmentId ?? ''}
              onChange={(e) => patch({ departmentId: e.target.value })}
            >
              <option value="">{t('users.list.departmentAll')}</option>
              {catalog.data?.departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {format.name(d)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('users.list.roleLabel')}
            <Select value={role ?? ''} onChange={(e) => patch({ role: e.target.value })}>
              <option value="">{t('users.list.roleAll')}</option>
              {USER_ROLE_FILTERS.map((r) => (
                <option key={r} value={r}>
                  {roleLabel[r]}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('users.list.stateLabel')}
            <Select value={state ?? ''} onChange={(e) => patch({ state: e.target.value })}>
              <option value="">{t('users.list.stateAll')}</option>
              <option value="enabled">{t('users.list.stateEnabled')}</option>
              <option value="disabled">{t('users.list.stateDisabled')}</option>
            </Select>
          </label>
        </div>
        {filtered ? (
          <div className="border-b border-line px-4 py-1.5 sm:px-5">
            <Button
              size="sm"
              variant="quiet"
              onClick={() => {
                search.reset();
                patch({ q: null, departmentId: null, role: null, state: null });
              }}
            >
              {t('admin.common.clearFilters')}
            </Button>
          </div>
        ) : null}
        <UserList
          query={query}
          page={page}
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
        />
      </Card>
      {creating ? <CreateUserDialog onClose={() => setCreating(false)} /> : null}
    </>
  );
}

function UserList({
  query,
  page,
  onPage,
}: {
  query: Query;
  page: number;
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  const list = useAdminUsers(query);
  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { items, total } = list.data;
  if (items.length === 0) return <EmptyState title={t('users.list.empty')} />;
  return (
    <>
      <ul
        aria-label={t('users.list.title')}
        className={cn('divide-y divide-line', list.isPlaceholderData && 'opacity-60')}
      >
        {items.map((u) => (
          <UserRow key={u.id} user={u} />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={onPage} />
      </div>
    </>
  );
}

/** State badges of a person (disabled, restricted), and their roles unless `roles` is false. */
export function UserBadges({
  user,
  roles: withRoles = true,
}: {
  user: AdminUser;
  roles?: boolean;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const { roles } = user;
  return (
    <>
      {!user.enabled ? <Badge tone="muted">{t('users.badges.disabled')}</Badge> : null}
      {user.restrictedUntil ? (
        <Badge tone="warm">
          {t('users.badges.restricted', { until: format.instant(user.restrictedUntil) })}
        </Badge>
      ) : null}
      {withRoles ? <RoleBadges roles={roles} /> : null}
    </>
  );
}

function RoleBadges({ roles }: { roles: AdminUser['roles'] }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  return (
    <>
      {roles.schoolAdmin ? <Badge tone="brand">{t('users.badges.schoolAdmin')}</Badge> : null}
      {roles.departments.length > 0 ? (
        <Badge tone="info">
          {t('users.badges.departmentAdmin', {
            names: roles.departments.map((d) => format.name(d)).join(locale === 'en' ? ', ' : '、'),
          })}
        </Badge>
      ) : null}
      {roles.grantedRooms > 0 ? (
        <Badge tone="neutral">{t('users.badges.manager', { count: roles.grantedRooms })}</Badge>
      ) : null}
    </>
  );
}

function UserRow({ user: u }: { user: AdminUser }) {
  const { t } = useI18n();
  const format = useFormat();
  const details = [u.email, u.department ? format.name(u.department) : null].filter(Boolean);
  return (
    <li className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:gap-4 sm:px-5">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            to={`/admin/users/${u.id}`}
            className="font-medium text-ink hover:text-brand hover:underline"
          >
            {u.name}
          </Link>
          <span className="font-mono text-xs break-all text-muted">{u.username}</span>
          <UserBadges user={u} />
        </p>
        {details.length > 0 ? (
          <p className="mt-0.5 text-sm break-words text-muted">{details.join(' · ')}</p>
        ) : null}
      </div>
      <p className="shrink-0 text-xs text-faint sm:pt-1 sm:text-right">
        {u.lastLoginAt
          ? t('users.list.lastLogin', { time: format.instant(u.lastLoginAt) })
          : t('users.list.neverLoggedIn')}
      </p>
    </li>
  );
}
