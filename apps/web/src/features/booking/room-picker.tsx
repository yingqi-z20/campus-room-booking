import { X } from 'lucide-react';
import { useId, useState, type KeyboardEvent } from 'react';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useDebounced } from '../../lib/hooks.ts';
import { cn } from '../../ui/button.tsx';
import { Input } from '../../ui/field.tsx';
import { useRooms } from '../rooms/api.ts';
import { useCart, type CartRoom } from './cart.ts';

export const MAX_PICKED_ROOMS = 20;

const asCartRoom = (r: CartRoom): CartRoom => ({
  id: r.id,
  code: r.code,
  name: r.name,
  nameEn: r.nameEn,
});

/**
 * Several rooms chosen by searching (a combobox: arrow keys, Enter, Escape; Backspace in the
 * empty box removes the last room), with the rooms already in the booking list one click away.
 */
export function RoomPicker({
  value,
  onChange,
  inputId,
  describedBy,
  invalid,
}: {
  value: readonly CartRoom[];
  onChange: (rooms: CartRoom[]) => void;
  inputId: string;
  describedBy?: string | undefined;
  invalid?: boolean | undefined;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const listId = useId();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const q = useDebounced(text.trim(), 250);
  const rooms = useRooms({ page: 1, pageSize: 8, ...(q ? { q } : {}) }, { enabled: open });

  const picked = new Set(value.map((r) => r.id));
  const options = (rooms.data?.items ?? []).filter((r) => !picked.has(r.id));
  const full = value.length >= MAX_PICKED_ROOMS;
  const expanded = open && !full && rooms.data !== undefined;
  // Suggestions for earlier text stay visible (dimmed) but Enter does not pick them.
  const stale = rooms.isPlaceholderData || q !== text.trim();
  const current = Math.min(active, options.length - 1);
  const suggestions = Object.values(cart.rooms).filter((r) => !picked.has(r.id));

  const choose = (room: CartRoom) => {
    if (full || picked.has(room.id)) return;
    onChange([...value, asCartRoom(room)]);
    setText('');
    setActive(0);
  };
  const remove = (id: string) => onChange(value.filter((r) => r.id !== id));

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, Math.max(options.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      const option = options[current];
      if (expanded && option) {
        e.preventDefault();
        if (!stale) choose(option);
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'Backspace' && text === '') {
      const last = value.at(-1);
      if (last) remove(last.id);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((room) => (
            <li
              key={room.id}
              className="inline-flex items-center gap-1.5 rounded-full bg-pale py-1 pr-1 pl-3 text-sm text-brand-deep ring-1 ring-brand/30"
            >
              <span className="font-mono text-xs">{room.code}</span>
              <span>{format.name(room)}</span>
              <button
                type="button"
                aria-label={t('booking.add.removeRoom', { name: format.name(room) })}
                title={t('booking.add.removeRoom', { name: format.name(room) })}
                onClick={() => remove(room.id)}
                className="rounded-full p-0.5 text-brand hover:bg-brand/10"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="relative">
        <Input
          id={inputId}
          role="combobox"
          aria-expanded={expanded}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={expanded && options[current] ? `${listId}-${current}` : undefined}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          autoComplete="off"
          value={text}
          disabled={full}
          placeholder={t('booking.add.roomSearch')}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        <ul
          id={listId}
          role="listbox"
          aria-label={t('booking.add.rooms')}
          aria-busy={stale || undefined}
          hidden={!expanded}
          className={cn(
            'absolute top-full right-0 left-0 z-30 mt-1 max-h-72 overflow-auto rounded-lg border border-line bg-surface py-1 shadow-lg transition-opacity',
            stale && 'opacity-60',
          )}
        >
          {options.length === 0 ? (
            <li role="presentation" className="px-3 py-2 text-sm text-muted">
              {t('booking.add.noRoomMatch')}
            </li>
          ) : (
            options.map((room, i) => (
              <li
                key={room.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === current}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(room)}
                className={cn(
                  'flex cursor-pointer flex-wrap items-baseline gap-x-2 px-3 py-2 text-sm',
                  i === current && 'bg-pale',
                )}
              >
                <span className="font-mono text-xs text-muted">{room.code}</span>
                <span className="text-ink">{format.name(room)}</span>
                <span className="ml-auto text-xs text-muted">
                  {format.name(room.building)} ·{' '}
                  {t('rooms.card.capacity', { count: room.capacity })}
                </span>
              </li>
            ))
          )}
        </ul>
      </div>
      {full ? (
        <p className="text-xs text-muted">
          {t('booking.add.roomLimit', { limit: MAX_PICKED_ROOMS })}
        </p>
      ) : suggestions.length > 0 ? (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
          <span>{t('booking.add.inCart')}</span>
          {suggestions.slice(0, 8).map((room) => (
            <button
              key={room.id}
              type="button"
              onClick={() => choose(room)}
              title={format.name(room)}
              className="rounded-full border border-dashed border-line-strong px-2 py-0.5 font-mono hover:border-brand hover:text-brand"
            >
              + {room.code}
            </button>
          ))}
        </p>
      ) : null}
    </div>
  );
}
