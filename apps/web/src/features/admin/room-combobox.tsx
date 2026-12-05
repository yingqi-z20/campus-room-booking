import type { RoomSummary } from '@rooms/shared/contracts';
import { X } from 'lucide-react';
import { useState } from 'react';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useDebounced } from '../../lib/hooks.ts';
import { Combobox } from '../../ui/combobox.tsx';
import { useRooms } from '../rooms/api.ts';

/**
 * One room among those the viewer manages (or edits), found by typing its name or code.
 * `value` is a room id; the label is looked up so links like `?roomId=` show a name.
 * With `value` null it stays a search box, which suits adding rooms to a list.
 */
export function RoomCombobox({
  value,
  onChange,
  scope = 'managed',
  id,
  placeholder,
  exclude,
  invalid,
}: {
  value: string | null;
  onChange: (roomId: string | null, room?: RoomSummary) => void;
  scope?: 'managed' | 'editable';
  id?: string;
  placeholder?: string;
  /** Rooms left out of the suggestions (already chosen elsewhere). */
  exclude?: ReadonlySet<string>;
  invalid?: boolean;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const q = useDebounced(text.trim(), 250);
  // Ask for more when some will be left out, so a few suggestions remain.
  const options = useRooms(
    { page: 1, pageSize: exclude?.size ? 24 : 8, scope, ...(q ? { q } : {}) },
    { enabled: open },
  );
  const chosen = useRooms(
    { page: 1, pageSize: 1, scope, ids: value ? [value] : [] },
    { enabled: value !== null },
  );
  const room = value ? chosen.data?.items.find((r) => r.id === value) : undefined;
  const items = (options.data?.items ?? []).filter((r) => !exclude?.has(r.id)).slice(0, 8);

  if (value) {
    return (
      <div className="flex h-10 min-w-0 items-center gap-2 rounded-lg border border-line-strong bg-surface pr-1 pl-3 text-sm">
        <span className="min-w-0 flex-1 truncate">
          {room ? (
            <>
              <span className="mr-1.5 font-mono text-xs text-muted">{room.code}</span>
              {format.name(room)}
            </>
          ) : (
            <span className="text-muted">…</span>
          )}
        </span>
        <button
          type="button"
          onClick={() => onChange(null)}
          aria-label={t('admin.common.allRooms')}
          title={t('admin.common.allRooms')}
          className="rounded p-1 text-muted hover:bg-pale hover:text-ink"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
    );
  }

  return (
    <Combobox
      open={open}
      onOpenChange={setOpen}
      text={text}
      onTextChange={setText}
      options={items}
      loaded={options.data !== undefined}
      stale={options.isPlaceholderData || q !== text.trim()}
      onChoose={(r) => onChange(r.id, r)}
      optionKey={(r) => r.id}
      renderOption={(r) => (
        <>
          <span className="font-mono text-xs text-muted">{r.code}</span>
          <span className="min-w-0 truncate text-ink">{format.name(r)}</span>
          {!r.enabled ? (
            <span className="ml-auto text-xs text-faint">{t('admin.common.disabled')}</span>
          ) : null}
        </>
      )}
      emptyLabel={t('booking.add.noRoomMatch')}
      listLabel={t('admin.common.rooms')}
      placeholder={placeholder ?? t('admin.common.allRooms')}
      id={id}
      invalid={invalid}
    />
  );
}
