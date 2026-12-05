import type { RoomListQuery, RoomSummary } from '@rooms/shared/contracts';
import { DoorOpen, Plus, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useCapabilities, useUser } from '../../../app/session.tsx';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import {
  pageParam,
  useSearchPatch,
  useSearchText,
  useTitle,
  useViewSelection,
} from '../../../lib/hooks.ts';
import { isId } from '../../../lib/ids.ts';
import { Badge } from '../../../ui/badge.tsx';
import { Button, cn, LinkButton } from '../../../ui/button.tsx';
import { Checkbox, Input, RowCheckbox, Select } from '../../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../../ui/layout.tsx';
import { Pager } from '../../../ui/table.tsx';
import { useCatalog, useRooms } from '../../rooms/api.ts';
import { useLocationOf } from '../../rooms/room-page.tsx';
import { RulesDialog } from './rules-form.tsx';

const PAGE_SIZE = 50;
const STATES = ['enabled', 'disabled'] as const;

export function AdminRoomsPage() {
  const { t } = useI18n();
  const format = useFormat();
  useTitle(t('roomAdmin.list.title'));
  const caps = useCapabilities();
  const catalog = useCatalog();
  const [params, patch] = useSearchPatch();
  const id = (key: string) => {
    const value = params.get(key);
    return value && isId(value) ? value : undefined;
  };
  const campusId = id('campusId');
  const buildingId = id('buildingId');
  const departmentId = id('departmentId');
  const state = STATES.find((s) => s === params.get('state'));
  const q = params.get('q')?.trim() ?? '';
  const page = pageParam(params);
  const search = useSearchText(q, (text) => patch({ q: text }));
  const filtered = Boolean(campusId || buildingId || departmentId || state || q);
  const buildings = (catalog.data?.buildings ?? []).filter(
    (b) => !campusId || b.campusId === campusId,
  );

  const query: RoomListQuery = {
    page,
    pageSize: PAGE_SIZE,
    scope: 'managed',
    ...(q ? { q } : {}),
    ...(campusId ? { campusId } : {}),
    ...(buildingId ? { buildingId } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(state ? { enabled: state === 'enabled' ? 'true' : 'false' } : {}),
  };

  return (
    <>
      <PageHeader
        title={t('roomAdmin.list.title')}
        description={t('roomAdmin.list.description')}
        actions={
          caps.administrator ? (
            <>
              <LinkButton to="/admin/imports" icon={<Upload className="size-4" aria-hidden />}>
                {t('roomAdmin.list.import')}
              </LinkButton>
              <LinkButton
                to="/admin/rooms/new"
                variant="primary"
                icon={<Plus className="size-4" aria-hidden />}
              >
                {t('roomAdmin.list.create')}
              </LinkButton>
            </>
          ) : null
        }
      />
      <Card padded={false}>
        <div className="grid grid-cols-2 gap-3 border-b border-line px-4 py-3 sm:px-5 lg:grid-cols-[minmax(0,1.4fr)_repeat(4,minmax(0,1fr))] lg:items-end">
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted lg:col-span-1">
            {t('admin.common.search')}
            <Input
              type="search"
              value={search.text}
              maxLength={100}
              placeholder={t('roomAdmin.list.search')}
              onChange={(e) => search.onChange(e.target.value)}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('admin.common.campus')}
            <Select
              value={campusId ?? ''}
              onChange={(e) => {
                const next = e.target.value;
                const keep = catalog.data?.buildings.some(
                  (b) => b.id === buildingId && b.campusId === next,
                );
                patch({ campusId: next, buildingId: keep || !next ? buildingId : null });
              }}
            >
              <option value="">{t('roomAdmin.list.campusAll')}</option>
              {catalog.data?.campuses.map((c) => (
                <option key={c.id} value={c.id}>
                  {format.name(c)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('admin.common.building')}
            <Select
              value={buildingId ?? ''}
              onChange={(e) => patch({ buildingId: e.target.value })}
            >
              <option value="">{t('roomAdmin.list.buildingAll')}</option>
              {buildings.map((b) => (
                <option key={b.id} value={b.id}>
                  {format.name(b)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('admin.common.department')}
            <Select
              value={departmentId ?? ''}
              onChange={(e) => patch({ departmentId: e.target.value })}
            >
              <option value="">{t('roomAdmin.list.departmentAll')}</option>
              {catalog.data?.departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {format.name(d)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('roomAdmin.list.stateLabel')}
            <Select value={state ?? ''} onChange={(e) => patch({ state: e.target.value })}>
              <option value="">{t('roomAdmin.list.stateAll')}</option>
              <option value="enabled">{t('roomAdmin.list.stateEnabled')}</option>
              <option value="disabled">{t('roomAdmin.list.stateDisabled')}</option>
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
                patch({
                  q: null,
                  campusId: null,
                  buildingId: null,
                  departmentId: null,
                  state: null,
                });
              }}
            >
              {t('admin.common.clearFilters')}
            </Button>
          </div>
        ) : null}
        <RoomList
          query={query}
          page={page}
          filtered={filtered}
          canCreate={caps.administrator}
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
        />
      </Card>
    </>
  );
}

function RoomList({
  query,
  page,
  filtered,
  canCreate,
  onPage,
}: {
  query: RoomListQuery;
  page: number;
  filtered: boolean;
  canCreate: boolean;
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  const roles = useUser()?.roles;
  const list = useRooms(query);
  const selection = useViewSelection(JSON.stringify(query));
  const [editing, setEditing] = useState<RoomSummary[] | null>(null);
  // Mirrors the server: school administrators edit every room, department ones their own.
  const editable = (r: RoomSummary) =>
    roles !== undefined &&
    (roles.schoolAdmin || roles.departments.some((d) => d.id === r.department.id));

  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { items, total } = list.data;
  if (items.length === 0) {
    return filtered ? (
      <EmptyState title={t('roomAdmin.list.empty')} />
    ) : (
      <EmptyState
        title={t('roomAdmin.list.emptyNone')}
        description={canCreate ? t('roomAdmin.list.emptyHint') : undefined}
        action={
          canCreate ? (
            <LinkButton to="/admin/rooms/new" variant="primary">
              {t('roomAdmin.list.create')}
            </LinkButton>
          ) : undefined
        }
      />
    );
  }

  const selectable = items.filter(editable);
  const chosen = selectable.filter((r) => selection.ids.has(r.id));

  return (
    <>
      <div className="flex min-h-12 flex-wrap items-center gap-3 border-b border-line bg-paper px-4 py-2 sm:px-5">
        {selectable.length > 0 ? (
          <Checkbox
            checked={
              chosen.length === 0
                ? false
                : chosen.length === selectable.length
                  ? true
                  : 'indeterminate'
            }
            onChange={(on) => selection.set(on ? selectable.map((r) => r.id) : [])}
            label={
              <span className={cn('text-sm', chosen.length > 0 ? 'text-ink' : 'text-muted')}>
                {chosen.length > 0
                  ? t('admin.common.selected', { count: chosen.length })
                  : t('admin.common.selectAll')}
              </span>
            }
          />
        ) : null}
        {chosen.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setEditing(chosen)}>
              {t('roomAdmin.list.bulkRules')}
            </Button>
            <LinkButton
              size="sm"
              to={`/admin/schedule?${new URLSearchParams(chosen.map((r) => ['roomId', r.id]))}`}
            >
              {t('roomAdmin.list.bulkSchedule')}
            </LinkButton>
          </div>
        ) : null}
        <span className="ml-auto text-sm text-muted">
          {t('common.pager.summary', { count: total })}
        </span>
      </div>
      <ul
        aria-label={t('roomAdmin.list.title')}
        className={cn('divide-y divide-line', list.isPlaceholderData && 'opacity-60')}
      >
        {items.map((r) => (
          <RoomRow
            key={r.id}
            room={r}
            editable={editable(r)}
            selected={selection.ids.has(r.id)}
            onSelect={(on) => selection.toggle(r.id, on)}
          />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={onPage} />
      </div>
      {editing && editing[0] ? (
        <RulesDialog
          roomIds={editing.map((r) => r.id)}
          current={editing[0]}
          bulk
          onClose={(saved) => {
            setEditing(null);
            if (saved) selection.set([]);
          }}
        />
      ) : null}
    </>
  );
}

function RoomRow({
  room: r,
  editable,
  selected,
  onSelect,
}: {
  room: RoomSummary;
  editable: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const locate = useLocationOf();
  const href = `/admin/rooms/${r.id}`;
  return (
    <li className="flex gap-3 px-4 py-3 sm:px-5">
      <div className="w-4 shrink-0 pt-0.5">
        {editable ? (
          <RowCheckbox
            checked={selected}
            onChange={onSelect}
            label={t('admin.common.selectRow', { label: `${r.code} ${format.name(r)}` })}
          />
        ) : null}
      </div>
      <Link
        to={href}
        tabIndex={-1}
        aria-hidden
        className="flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-pale text-faint max-sm:hidden"
      >
        {r.photo ? (
          <img src={r.photo.thumb} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <DoorOpen className="size-5" />
        )}
      </Link>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link to={href} className="font-medium text-ink hover:text-brand hover:underline">
            <span className="mr-1.5 font-mono text-xs font-normal text-muted">{r.code}</span>
            {format.name(r)}
          </Link>
          {!r.enabled ? <Badge tone="muted">{t('roomAdmin.badges.disabled')}</Badge> : null}
        </p>
        <p className="mt-0.5 text-sm break-words text-muted">
          {[
            locate(r),
            format.name(r.department),
            t('common.units.people', { count: r.capacity }),
          ].join(' · ')}
        </p>
        <p className="mt-1.5 flex flex-wrap gap-1.5">
          {r.rules.approvalMode === 'auto' ? (
            <Badge tone="brand">{t('roomAdmin.badges.auto')}</Badge>
          ) : (
            <Badge tone="neutral">{t('roomAdmin.badges.manual')}</Badge>
          )}
          {r.checkin.mode === 'app' ? (
            <Badge tone="info">{t('roomAdmin.badges.checkinApp')}</Badge>
          ) : r.checkin.mode === 'qr' ? (
            <Badge tone="info">{t('roomAdmin.badges.checkinQr')}</Badge>
          ) : null}
          {r.rules.departmentOnly ? (
            <Badge tone="warm">{t('roomAdmin.badges.departmentOnly')}</Badge>
          ) : null}
        </p>
      </div>
    </li>
  );
}
