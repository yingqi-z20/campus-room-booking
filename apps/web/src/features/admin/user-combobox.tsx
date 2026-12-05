import type { AdminUser } from '@rooms/shared/contracts';
import { X } from 'lucide-react';
import { useState } from 'react';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useDebounced } from '../../lib/hooks.ts';
import { Combobox } from '../../ui/combobox.tsx';
import { useAdminUser, useAdminUsers } from './users/api.ts';

/** Finds a person by name, username or e-mail; each choice is handed to `onChoose`. */
export function UserCombobox({
  onChoose,
  exclude,
  enabledOnly = true,
  placeholder,
  id,
  invalid,
}: {
  onChoose: (user: AdminUser) => void;
  /** People left out of the suggestions (already chosen). */
  exclude?: ReadonlySet<string>;
  /** Suggest enabled accounts only. */
  enabledOnly?: boolean;
  placeholder?: string;
  id?: string;
  invalid?: boolean;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const q = useDebounced(text.trim(), 250);
  const options = useAdminUsers(
    {
      page: 1,
      pageSize: exclude?.size ? 24 : 8,
      ...(q ? { q } : {}),
      ...(enabledOnly ? { enabled: true } : {}),
    },
    { enabled: open },
  );
  const items = (options.data?.items ?? []).filter((u) => !exclude?.has(u.id)).slice(0, 8);
  return (
    <Combobox
      open={open}
      onOpenChange={setOpen}
      text={text}
      onTextChange={setText}
      options={items}
      loaded={options.data !== undefined}
      stale={options.isPlaceholderData || q !== text.trim()}
      onChoose={onChoose}
      optionKey={(u) => u.id}
      renderOption={(u) => (
        <>
          <span className="min-w-0 truncate text-ink">{u.name}</span>
          <span className="shrink-0 font-mono text-xs text-muted">{u.username}</span>
          {u.department ? (
            <span className="ml-auto min-w-0 truncate pl-2 text-xs text-faint">
              {format.name(u.department)}
            </span>
          ) : null}
        </>
      )}
      emptyLabel={t('admin.common.noPersonMatch')}
      listLabel={t('admin.common.people')}
      placeholder={placeholder ?? t('admin.common.findPerson')}
      id={id}
      invalid={invalid}
    />
  );
}

/** A filter for one person: a search box, then the chosen person with a clear button. */
export function PersonFilter({
  userId,
  onChange,
  id,
}: {
  userId: string | null;
  onChange: (id: string | null) => void;
  /** For a label: the search box gets it while no one is chosen. */
  id?: string;
}) {
  const { t } = useI18n();
  const person = useAdminUser(userId ?? '', { enabled: userId !== null });
  if (!userId) {
    return (
      <UserCombobox
        id={id}
        enabledOnly={false}
        placeholder={t('admin.common.findPerson')}
        onChoose={(u) => onChange(u.id)}
      />
    );
  }
  return (
    <div className="flex h-10 min-w-0 items-center gap-2 rounded-lg border border-line-strong bg-surface pr-1 pl-3 text-sm text-ink">
      <span className="min-w-0 flex-1 truncate">
        {person.data ? (
          <>
            {person.data.name}
            <span className="ml-2 font-mono text-xs text-muted">{person.data.username}</span>
          </>
        ) : (
          <span className="text-muted">…</span>
        )}
      </span>
      <button
        type="button"
        onClick={() => onChange(null)}
        aria-label={t('admin.common.clearFilters')}
        title={t('admin.common.clearFilters')}
        className="rounded p-1 text-muted hover:bg-pale hover:text-ink"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
