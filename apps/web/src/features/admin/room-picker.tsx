import type {
  CatalogResponse,
  RoomListQuery,
  RoomPage,
  RoomSummary,
} from '@rooms/shared/contracts';
import { useMutation } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import type { QueryValue } from '../../lib/base.ts';
import { Button } from '../../ui/button.tsx';
import { Select } from '../../ui/field.tsx';
import { Card } from '../../ui/layout.tsx';
import { useRooms } from '../rooms/api.ts';
import { RoomCombobox } from './room-combobox.tsx';
import { useDepartmentChoices } from './rooms/room-form.tsx';

/** Rooms the viewer may edit, chosen one by one or a building or department at a time. */
export function RoomPicker({
  rooms,
  onChange,
  catalog,
  max,
  error,
}: {
  rooms: readonly RoomSummary[];
  onChange: (rooms: readonly RoomSummary[]) => void;
  catalog: CatalogResponse;
  max: number;
  error: string | undefined;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const chosen = useMemo(() => new Set(rooms.map((r) => r.id)), [rooms]);

  /** Adds the rooms not chosen yet, up to the limit; returns how many were added. */
  const add = (more: readonly RoomSummary[]) => {
    const fresh = more.filter((r) => !chosen.has(r.id));
    const room = Math.max(max - rooms.length, 0);
    if (fresh.length > room) toast.warning(t('admin.picker.tooManyRooms', { max: max }));
    const added = fresh.slice(0, room);
    if (added.length > 0) onChange([...rooms, ...added]);
    return added.length;
  };

  return (
    <Card
      title={t('admin.picker.rooms')}
      description={t('admin.picker.roomsHint', { max: max })}
      actions={
        rooms.length > 0 ? (
          <>
            <span className="text-sm text-muted">
              {t('admin.picker.roomCount', { count: rooms.length })}
            </span>
            <Button size="sm" variant="quiet" onClick={() => onChange([])}>
              {t('admin.picker.clearRooms')}
            </Button>
          </>
        ) : null
      }
    >
      <div className="flex flex-col gap-3">
        <div className="sm:max-w-md">
          <RoomCombobox
            value={null}
            scope="editable"
            exclude={chosen}
            invalid={error !== undefined}
            placeholder={t('admin.picker.addRoom')}
            onChange={(_id, room) => {
              if (room) add([room]);
            }}
          />
          {error ? (
            <p className="mt-1.5 text-xs text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        {rooms.length === 0 ? (
          <p className="text-sm text-muted">{t('admin.picker.noRooms')}</p>
        ) : (
          <ul
            aria-label={t('admin.picker.rooms')}
            className="flex max-h-56 flex-wrap gap-1.5 overflow-y-auto"
          >
            {rooms.map((r) => (
              <li
                key={r.id}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-paper py-1 pr-1 pl-2 text-sm"
              >
                <span className="font-mono text-xs text-muted">{r.code}</span>
                <span className="min-w-0 truncate text-ink">{format.name(r)}</span>
                {!r.enabled ? (
                  <span className="text-xs text-faint">{t('admin.common.disabled')}</span>
                ) : null}
                <button
                  type="button"
                  onClick={() => onChange(rooms.filter((x) => x.id !== r.id))}
                  aria-label={t('admin.picker.removeRoom', {
                    name: `${r.code} ${format.name(r)}`,
                  })}
                  className="rounded p-0.5 text-muted hover:bg-pale hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <GroupAdd catalog={catalog} onAdd={add} />
      </div>
    </Card>
  );
}

/** Every room the viewer may edit that matches a filter (a few pages at most). */
async function editableRooms(filter: RoomListQuery): Promise<RoomSummary[]> {
  const out: RoomSummary[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const res = await api.get<RoomPage>('/rooms', {
      ...filter,
      page,
      pageSize: 100,
    } as Record<string, QueryValue>);
    out.push(...res.items);
    if (res.items.length < 100 || out.length >= res.total) break;
  }
  return out;
}

function GroupAdd({
  catalog,
  onAdd,
}: {
  catalog: CatalogResponse;
  onAdd: (rooms: readonly RoomSummary[]) => number;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const departments = useDepartmentChoices(catalog);
  const [open, setOpen] = useState(false);
  const [buildingId, setBuildingId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const filter: RoomListQuery = {
    scope: 'editable',
    ...(buildingId ? { buildingId } : {}),
    ...(departmentId ? { departmentId } : {}),
  };
  const count = useRooms({ ...filter, page: 1, pageSize: 1 }, { enabled: open });
  const load = useMutation({ mutationFn: () => editableRooms(filter) });
  const total = count.data?.total;

  const run = async () => {
    const found = await load.mutateAsync();
    const added = onAdd(found);
    if (added > 0) toast.success(t('admin.picker.added', { count: added }));
    else if (found.length > 0) toast.info(t('admin.picker.groupAll'));
  };

  return (
    <details
      className="rounded-lg border border-line"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer px-3 py-2 text-sm text-brand select-none hover:underline">
        {t('admin.picker.group')}
      </summary>
      <div className="grid gap-3 border-t border-line p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          {t('admin.common.building')}
          <Select value={buildingId} onChange={(e) => setBuildingId(e.target.value)}>
            <option value="">{t('admin.picker.anyBuilding')}</option>
            {catalog.campuses.map((c) => {
              const buildings = catalog.buildings.filter((b) => b.campusId === c.id);
              return buildings.length === 0 ? null : (
                <optgroup key={c.id} label={format.name(c)}>
                  {buildings.map((b) => (
                    <option key={b.id} value={b.id}>
                      {format.name(b)}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </Select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          {t('admin.common.department')}
          <Select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            <option value="">{t('admin.picker.anyDepartment')}</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {format.name(d)}
              </option>
            ))}
          </Select>
        </label>
        <Button
          disabled={total === undefined || total === 0 || count.isPlaceholderData}
          loading={load.isPending}
          onClick={() => void run()}
        >
          {total === undefined
            ? t('common.actions.add')
            : total === 0
              ? t('admin.picker.groupNone')
              : t('admin.picker.addGroup', { count: total })}
        </Button>
      </div>
    </details>
  );
}
