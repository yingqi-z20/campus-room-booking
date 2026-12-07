import { addDays, clock, isValidDay, mondayOf, parseClock } from '@rooms/shared';
import {
  MAX_ROOM_SEARCH_LENGTH,
  ROOM_LIST_SORTS,
  type CatalogResponse,
  type RoomListQuery,
  type RoomSummary,
} from '@rooms/shared/contracts';
import { Building2, ListPlus, MapPin, Search, SearchX, Users, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useDraft, useSearchText, useTitle } from '../../lib/hooks.ts';
import { useCampusNow, type CampusNow } from '../../lib/now.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, cn, LinkButton } from '../../ui/button.tsx';
import { Field, Input, Select, Switch } from '../../ui/field.tsx';
import { EmptyState, PageHeader, QueryView } from '../../ui/layout.tsx';
import { Rating } from '../../ui/stars.tsx';
import { Pager } from '../../ui/table.tsx';
import { CartBar } from '../booking/cart-bar.tsx';
import { useCatalog, useRooms } from './api.ts';
import { useLocationOf, type RoomLinkState } from './room-page.tsx';

const PAGE_SIZE = 24;

type Param =
  | 'q'
  | 'matchResource'
  | 'minRating'
  | 'campus'
  | 'building'
  | 'department'
  | 'seats'
  | 'tags'
  | 'day'
  | 'start'
  | 'end'
  | 'sort'
  | 'page';

interface FreeSpan {
  day: string;
  start: number;
  end: number;
}

function freeSpan(day: string, start: string, end: string): FreeSpan | null {
  if (!isValidDay(day)) return null;
  const s = parseClock(start);
  const e = parseClock(end);
  return Number.isFinite(s) && Number.isFinite(e) && s < e ? { day, start: s, end: e } : null;
}

/** Where "free at a time" starts, so it filters at once: the next whole hour, for an hour. */
function suggestedSpan(now: CampusNow): Record<'day' | 'start' | 'end', string> {
  const next = Math.floor(now.minute / 60) * 60 + 60;
  return next + 60 <= 24 * 60
    ? { day: now.day, start: clock(next), end: clock(next + 60) }
    : { day: addDays(now.day, 1), start: '08:00', end: '09:00' };
}

export function DirectoryPage() {
  const { t } = useI18n();
  useTitle(t('rooms.directory.title'));
  const catalog = useCatalog();
  return (
    <>
      <PageHeader
        title={t('rooms.directory.title')}
        description={t('rooms.directory.description')}
        actions={
          <LinkButton
            to="/book"
            variant="primary"
            icon={<ListPlus className="size-4" aria-hidden />}
          >
            {t('rooms.directory.batch')}
          </LinkButton>
        }
      />
      <QueryView query={catalog}>{(data) => <Directory catalog={data} />}</QueryView>
      <CartBar />
    </>
  );
}

function Directory({ catalog }: { catalog: CatalogResponse }) {
  const { t } = useI18n();
  const format = useFormat();
  const now = useCampusNow();
  const location = useLocation();
  const [params, setParams] = useSearchParams();

  // Unknown ids in a stale or edited link are ignored rather than sent to the server.
  const known = (list: readonly { id: string }[], id: string | null) =>
    id && list.some((x) => x.id === id) ? id : undefined;
  const campusId = known(catalog.campuses, params.get('campus'));
  const buildings = campusId
    ? catalog.buildings.filter((b) => b.campusId === campusId)
    : catalog.buildings;
  const buildingId = known(buildings, params.get('building'));
  const departmentId = known(catalog.departments, params.get('department'));
  const tagIds = (params.get('tags') ?? '')
    .split(',')
    .filter((id) => catalog.tags.some((x) => x.id === id));
  const seats = Number(params.get('seats') ?? '');
  const minCapacity = Number.isInteger(seats) && seats > 0 ? Math.min(seats, 100_000) : undefined;
  const matchResource = (params.get('matchResource') ?? '').trim().slice(0, MAX_ROOM_SEARCH_LENGTH);
  const searchParam = matchResource || (params.get('q') ?? '');
  const q = searchParam.trim().slice(0, MAX_ROOM_SEARCH_LENGTH);
  const score = Number(params.get('minRating'));
  const minRating = score >= 1 && score <= 5 ? score : undefined;
  const requestedSort = params.get('sort');
  const sort = ROOM_LIST_SORTS.find((value) => value === requestedSort) ?? 'default';
  const page = Math.max(1, Math.min(10_000, Number.parseInt(params.get('page') ?? '1', 10) || 1));
  const day = params.get('day') ?? '';
  const start = params.get('start') ?? '';
  const end = params.get('end') ?? '';
  const span = freeSpan(day, start, end);

  /** Writes filters into the address (read back from it, so late timers never undo newer changes). */
  const update = (patch: Partial<Record<Param, string | null>>) => {
    const next = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (!('page' in patch)) next.delete('page');
    setParams(next, { replace: true });
  };
  // Typed fields are edited here and reach the address after a pause (see useDraft).
  const search = useSearchText(searchParam, (text) => update({ q: text, matchResource: null }));
  const seatsField = useDraft(params.get('seats') ?? '', (v) => update({ seats: v || null }));
  const dayField = useDraft(day, (v) => update({ day: v || null }));
  const startField = useDraft(start, (v) => update({ start: v || null }));
  const endField = useDraft(end, (v) => update({ end: v || null }));
  const [timeOn, setTimeOn] = useState(Boolean(day || start || end));

  const query: RoomListQuery = {
    page,
    pageSize: PAGE_SIZE,
    ...(sort !== 'default' ? { sort } : {}),
    ...(sort === 'nameAsc' || sort === 'nameDesc' ? { sortLocale: format.locale } : {}),
    ...(matchResource ? { matchResource } : q ? { q } : {}),
    ...(minRating !== undefined ? { minRating } : {}),
    ...(campusId ? { campusId } : {}),
    ...(buildingId ? { buildingId } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(tagIds.length > 0 ? { tagIds } : {}),
    ...(minCapacity ? { minCapacity } : {}),
    ...(span ?? {}),
  };
  const rooms = useRooms(query);

  const filtered = Boolean(
    q ||
    campusId ||
    buildingId ||
    departmentId ||
    tagIds.length ||
    minCapacity ||
    minRating ||
    span,
  );
  const clearAll = () => {
    for (const field of [search, seatsField, dayField, startField, endField]) field.reset();
    setTimeOn(false);
    setParams(sort === 'default' ? {} : { sort }, { replace: true });
  };
  const showSpan = (next: Record<'day' | 'start' | 'end', string>) => {
    dayField.reset(next.day);
    startField.reset(next.start);
    endField.reset(next.end);
    update({ day: next.day || null, start: next.start || null, end: next.end || null });
  };
  const toggleTag = (id: string) => {
    const next = tagIds.includes(id) ? tagIds.filter((x) => x !== id) : [...tagIds, id];
    update({ tags: next.join(',') || null });
  };
  // Until the span is complete and valid the list is not filtered by time: say so.
  const typed = [dayField.value, startField.value, endField.value] as const;
  const spanState =
    !timeOn || freeSpan(...typed) ? null : typed.every(Boolean) ? 'invalid' : 'incomplete';
  const spanError = spanState === 'invalid' ? t('rooms.directory.spanInvalid') : undefined;

  return (
    <>
      <section
        aria-label={t('common.actions.search')}
        className="mb-5 flex flex-col gap-4 rounded-xl border border-line bg-surface p-4 sm:p-5"
      >
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
          <Field label={t('rooms.directory.search')} className="col-span-2">
            {(control) => (
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint"
                  aria-hidden
                />
                <Input
                  {...control}
                  type="search"
                  value={search.text}
                  maxLength={MAX_ROOM_SEARCH_LENGTH}
                  placeholder={t('rooms.directory.searchPlaceholder')}
                  className="pl-9"
                  onChange={(e) => search.onChange(e.target.value)}
                />
              </div>
            )}
          </Field>
          <Field label={t('rooms.directory.campus')}>
            {(control) => (
              <Select
                {...control}
                value={campusId ?? ''}
                onChange={(e) => update({ campus: e.target.value || null, building: null })}
              >
                <option value="">{t('rooms.directory.allCampuses')}</option>
                {catalog.campuses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {format.name(c)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t('rooms.directory.building')}>
            {(control) => (
              <Select
                {...control}
                value={buildingId ?? ''}
                onChange={(e) => update({ building: e.target.value || null })}
              >
                <option value="">{t('rooms.directory.allBuildings')}</option>
                {buildings.map((b) => (
                  <option key={b.id} value={b.id}>
                    {format.name(b)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t('rooms.directory.department')}>
            {(control) => (
              <Select
                {...control}
                value={departmentId ?? ''}
                onChange={(e) => update({ department: e.target.value || null })}
              >
                <option value="">{t('rooms.directory.allDepartments')}</option>
                {catalog.departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {format.name(d)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t('rooms.directory.minCapacity')}>
            {(control) => (
              <Input
                {...control}
                type="number"
                inputMode="numeric"
                min={1}
                max={100_000}
                value={seatsField.value}
                placeholder={t('rooms.directory.anyCapacity')}
                onChange={(e) => seatsField.onChange(e.target.value)}
              />
            )}
          </Field>
        </div>

        {catalog.tags.length > 0 ? (
          <fieldset>
            <legend className="mb-2 text-sm font-medium text-ink">
              {t('rooms.directory.tags')}
            </legend>
            <div className="flex flex-wrap gap-2">
              {catalog.tags.map((tag) => {
                const on = tagIds.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleTag(tag.id)}
                    className={cn(
                      'h-8 rounded-full border px-3 text-sm transition-colors',
                      on
                        ? 'border-brand bg-brand text-on-brand hover:bg-brand-deep'
                        : 'border-line-strong bg-surface text-ink hover:border-brand hover:text-brand',
                    )}
                  >
                    {format.name(tag)}
                  </button>
                );
              })}
            </div>
          </fieldset>
        ) : null}

        <div className="border-t border-line pt-4">
          <Switch
            checked={timeOn}
            label={t('rooms.directory.availability')}
            description={t('rooms.directory.availabilityHint')}
            onChange={(on) => {
              setTimeOn(on);
              showSpan(on ? suggestedSpan(now) : { day: '', start: '', end: '' });
            }}
          />
          {timeOn ? (
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:max-w-2xl">
              <Field label={t('rooms.directory.day')} className="col-span-2 sm:col-span-1">
                {(control) => (
                  <Input
                    {...control}
                    type="date"
                    min={now.day}
                    value={dayField.value}
                    onChange={(e) => dayField.onChange(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('rooms.directory.start')}>
                {(control) => (
                  <Input
                    {...control}
                    type="time"
                    step={300}
                    value={startField.value}
                    onChange={(e) => startField.onChange(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('rooms.directory.end')} error={spanError}>
                {(control) => (
                  <Input
                    {...control}
                    type="time"
                    step={300}
                    value={endField.value}
                    onChange={(e) => endField.onChange(e.target.value)}
                  />
                )}
              </Field>
              {spanState === 'incomplete' ? (
                <p className="col-span-2 text-xs text-muted sm:col-span-3" role="status">
                  {t('rooms.directory.spanIncomplete')}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted" aria-live="polite">
            {rooms.data ? t('rooms.directory.results', { count: rooms.data.total }) : null}
          </p>
          {minRating !== undefined && (
            <Button
              size="sm"
              variant="quiet"
              icon={<X className="size-4" aria-hidden />}
              onClick={() => update({ minRating: null })}
            >
              {t('rooms.directory.minRating', { score: minRating })}
            </Button>
          )}
          {filtered ? (
            <Button
              size="sm"
              variant="quiet"
              icon={<X className="size-4" aria-hidden />}
              onClick={clearAll}
            >
              {t('rooms.directory.clearFilters')}
            </Button>
          ) : null}
        </div>
        <label className="flex max-w-full items-center gap-2 text-sm text-muted">
          <span className="shrink-0">{t('rooms.directory.sortLabel')}</span>
          <Select
            className="w-auto"
            value={sort}
            onChange={(e) => update({ sort: e.target.value === 'default' ? null : e.target.value })}
          >
            {ROOM_LIST_SORTS.map((value) => (
              <option key={value} value={value}>
                {t(`rooms.directory.sort.${value}`)}
              </option>
            ))}
          </Select>
        </label>
      </div>

      <QueryView query={rooms}>
        {(data) =>
          data.items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line-strong bg-surface">
              <EmptyState
                icon={<SearchX className="size-8" aria-hidden />}
                title={t('rooms.directory.empty')}
                description={t('rooms.directory.emptyHint')}
                action={
                  filtered ? (
                    <Button size="sm" onClick={clearAll}>
                      {t('rooms.directory.clearFilters')}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <>
              <ul
                className={cn(
                  'grid gap-4 transition-opacity sm:grid-cols-2 lg:grid-cols-3',
                  rooms.isPlaceholderData && 'opacity-60',
                )}
              >
                {data.items.map((room) => (
                  <li key={room.id}>
                    <RoomCard room={room} span={span} from={location.search} />
                  </li>
                ))}
              </ul>
              {data.total > data.pageSize ? (
                <Pager
                  page={data.page}
                  pageSize={data.pageSize}
                  total={data.total}
                  onPage={(p) => {
                    update({ page: p > 1 ? String(p) : null });
                    window.scrollTo({ top: 0 });
                  }}
                />
              ) : null}
            </>
          )
        }
      </QueryView>
    </>
  );
}

function RoomCard({
  room,
  span,
  from,
}: {
  room: RoomSummary;
  span: FreeSpan | null;
  from: string;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const locate = useLocationOf();
  const name = format.name(room);
  const to = span
    ? { pathname: `/room/${room.id}`, search: `?week=${mondayOf(span.day)}` }
    : `/room/${room.id}`;
  const shownTags = room.tags.slice(0, 4);
  return (
    <article className="group relative flex h-full flex-col overflow-hidden rounded-xl border border-line bg-surface transition-shadow hover:border-line-strong hover:shadow-md has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-2 has-[a:focus-visible]:outline-focus">
      <div className={cn('aspect-[16/9] bg-pale', !room.photo && 'hidden sm:block')}>
        {room.photo ? (
          <img
            src={room.photo.thumb}
            alt=""
            loading="lazy"
            decoding="async"
            className="size-full object-cover"
          />
        ) : (
          <div className="flex size-full items-center justify-center text-brand/30">
            <Building2 className="size-10" aria-hidden />
          </div>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-2 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-mono text-xs text-muted">{room.code}</p>
            <h2 className="mt-0.5 text-base leading-snug font-semibold text-ink">
              <Link
                to={to}
                state={{ from } satisfies RoomLinkState}
                className="after:absolute after:inset-0 focus-visible:outline-none"
              >
                {name}
              </Link>
            </h2>
          </div>
          <Rating rating={room.rating} />
        </div>
        <p className="flex items-center gap-1.5 text-sm text-muted">
          <MapPin className="size-4 shrink-0" aria-hidden />
          <span className="truncate">{locate(room)}</span>
        </p>
        <p className="flex items-center gap-1.5 text-sm text-muted">
          <Users className="size-4 shrink-0" aria-hidden />
          <span className="shrink-0">{t('rooms.card.capacity', { count: room.capacity })}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{format.name(room.department)}</span>
        </p>
        {shownTags.length > 0 ? (
          <p className="flex flex-wrap gap-1.5">
            {shownTags.map((tag) => (
              <Badge key={tag.id} tone="muted">
                {format.name(tag)}
              </Badge>
            ))}
            {room.tags.length > shownTags.length ? (
              <Badge tone="muted">+{room.tags.length - shownTags.length}</Badge>
            ) : null}
          </p>
        ) : null}
        <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
          {room.rules.approvalMode === 'auto' ? (
            <Badge tone="brand">{t('rooms.card.auto')}</Badge>
          ) : null}
          {room.availability ? (
            room.availability.competing > 0 ? (
              <Badge tone="warm">
                {t('rooms.card.competing', { count: room.availability.competing })}
              </Badge>
            ) : (
              <Badge tone="info">{t('rooms.card.free')}</Badge>
            )
          ) : null}
          <span
            className="ml-auto text-sm font-medium text-brand group-hover:underline"
            aria-hidden
          >
            {t('rooms.card.view')} →
          </span>
        </div>
      </div>
    </article>
  );
}
