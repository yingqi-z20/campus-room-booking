import { diffDays } from '@rooms/shared';
import type {
  CatalogEntry,
  CatalogKind,
  CatalogResponse,
  CatalogUsage,
  TermEntry,
} from '@rooms/shared/contracts';
import { Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useSearchPatch, useTitle } from '../../lib/hooks.ts';
import { useCampusNow } from '../../lib/now.ts';
import { Badge, type Tone } from '../../ui/badge.tsx';
import { Button, IconButton } from '../../ui/button.tsx';
import { ConfirmDialog, Modal } from '../../ui/dialog.tsx';
import { Field, Input, Select } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, Notice, PageHeader } from '../../ui/layout.tsx';
import { TabPanel, Tabs } from '../../ui/menu.tsx';
import { Table, Td, Th } from '../../ui/table.tsx';
import { useCatalog } from '../rooms/api.ts';
import { useCatalogUsage, useDeleteCatalogEntry, useSaveCatalogEntry, useSaveTerm } from './api.ts';
import { CODE, focusFirstInvalid } from './rooms/room-form.tsx';

const TABS = ['campuses', 'buildings', 'departments', 'tags', 'terms'] as const;
/** A campus, building, department or tag; buildings also carry their campus. */
type Entry = CatalogEntry & { campusId?: string };
const SORT_LIMIT = 100_000;

export function CatalogPage() {
  const { t } = useI18n();
  useTitle(t('catalogAdmin.title'));
  const [params, patch] = useSearchPatch();
  const tab = TABS.find((x) => x === params.get('tab')) ?? 'campuses';
  const catalog = useCatalog();
  const usage = useCatalogUsage();
  const data = catalog.data;
  return (
    <>
      <PageHeader title={t('catalogAdmin.title')} description={t('catalogAdmin.description')} />
      {data ? (
        <Tabs
          label={t('catalogAdmin.title')}
          value={tab}
          onChange={(next) => patch({ tab: next === 'campuses' ? null : next })}
          items={TABS.map((x) => ({
            value: x,
            label: t(`catalogAdmin.kinds.${x}`),
            count: data[x].length,
          }))}
        >
          {TABS.map((x) => (
            <TabPanel key={x} value={x}>
              <p className="mb-3 text-sm leading-relaxed text-muted">
                {t(`catalogAdmin.intro.${x}`)}
              </p>
              {x === 'terms' ? (
                <TermsPanel terms={data.terms} />
              ) : (
                <EntriesPanel kind={x} catalog={data} usage={usage.data} />
              )}
            </TabPanel>
          ))}
        </Tabs>
      ) : catalog.isError ? (
        <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
      ) : (
        <Loading />
      )}
    </>
  );
}

/** What uses an entry, as counts by kind of thing (zeros included). */
function usageCounts(kind: CatalogKind, id: string, usage: CatalogUsage | undefined) {
  if (!usage) return null;
  switch (kind) {
    case 'campuses': {
      const u = usage.campuses[id];
      return { buildings: u?.buildings ?? 0, rooms: u?.rooms ?? 0 };
    }
    case 'buildings':
      return { rooms: usage.buildings[id]?.rooms ?? 0 };
    case 'departments': {
      const u = usage.departments[id];
      return {
        rooms: u?.rooms ?? 0,
        users: u?.users ?? 0,
        templates: u?.templates ?? 0,
        admins: u?.admins ?? 0,
      };
    }
    case 'tags':
      return { rooms: usage.tags[id]?.rooms ?? 0 };
  }
}
type Counts = NonNullable<ReturnType<typeof usageCounts>>;

/** What uses an entry in words ("12 个房间", "340 名成员"); empty when nothing does. */
function useUsageParts() {
  const { t } = useI18n();
  return (counts: Counts): string[] =>
    Object.entries(counts)
      .filter(([, n]) => n > 0)
      .map(([what, count]) => t(`catalogAdmin.usage.${what as keyof Counts}`, { count }));
}

/** Whether anything that keeps the entry from being deleted refers to it (tags never). */
const blocksDelete = (kind: CatalogKind, counts: Counts | null): counts is Counts =>
  kind !== 'tags' && counts !== null && Object.values(counts).some((n) => n > 0);

function matches(entry: { name: string; nameEn: string | null; code?: string }, needle: string) {
  if (!needle) return true;
  return [entry.name, entry.nameEn ?? '', entry.code ?? ''].some((x) =>
    x.toLowerCase().includes(needle),
  );
}

function SearchBox({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className="relative w-full sm:w-64">
      <Search
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint"
        aria-hidden
      />
      <Input
        type="search"
        className="pl-9"
        value={value}
        placeholder={label}
        aria-label={label}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function EntriesPanel({
  kind,
  catalog,
  usage,
}: {
  kind: CatalogKind;
  catalog: CatalogResponse;
  usage: CatalogUsage | undefined;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const usageParts = useUsageParts();
  const [query, setQuery] = useState('');
  const [campusId, setCampusId] = useState('');
  const [editing, setEditing] = useState<{ entry: Entry | null } | null>(null);
  const [removing, setRemoving] = useState<Entry | null>(null);
  const entries: Entry[] = catalog[kind];
  const buildings = kind === 'buildings';
  const campuses = new Map(catalog.campuses.map((c) => [c.id, c]));
  const noCampus = buildings && catalog.campuses.length === 0;
  const needle = query.trim().toLowerCase();
  const shown = entries.filter(
    (e) => (!buildings || !campusId || e.campusId === campusId) && matches(e, needle),
  );

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 sm:px-5">
        {entries.length > 0 ? (
          <>
            <SearchBox value={query} onChange={setQuery} label={t('catalogAdmin.search')} />
            {buildings && catalog.campuses.length > 1 ? (
              <Select
                className="w-auto min-w-36"
                value={campusId}
                aria-label={t('catalogAdmin.col.campus')}
                onChange={(e) => setCampusId(e.target.value)}
              >
                <option value="">{t('catalogAdmin.allCampuses')}</option>
                {catalog.campuses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {format.name(c)}
                  </option>
                ))}
              </Select>
            ) : null}
            <span className="text-xs text-muted tabular-nums" aria-live="polite">
              {t('catalogAdmin.count', { count: shown.length })}
            </span>
          </>
        ) : null}
        <Button
          variant="primary"
          className="ml-auto"
          icon={<Plus className="size-4" aria-hidden />}
          disabled={noCampus}
          onClick={() => setEditing({ entry: null })}
        >
          {t(`catalogAdmin.add.${kind}`)}
        </Button>
      </div>
      {noCampus ? (
        <Notice tone="info" className="m-4 sm:m-5">
          {t('catalogAdmin.needCampus')}
        </Notice>
      ) : entries.length === 0 ? (
        <EmptyState title={t(`catalogAdmin.empty.${kind}`)} />
      ) : shown.length === 0 ? (
        <EmptyState title={t('catalogAdmin.emptyFiltered')} />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t('catalogAdmin.col.name')}</Th>
              {buildings ? <Th>{t('catalogAdmin.col.campus')}</Th> : null}
              <Th>{t('catalogAdmin.col.usage')}</Th>
              <Th className="hidden text-right sm:table-cell">{t('catalogAdmin.col.sort')}</Th>
              <Th className="w-20">
                <span className="sr-only">{t('catalogAdmin.col.actions')}</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry) => {
              const counts = usageCounts(kind, entry.id, usage);
              const used = counts ? usageParts(counts).join(t('catalogAdmin.separator')) : '';
              const name = format.name(entry);
              const other = format.otherName(entry);
              const campus = entry.campusId ? campuses.get(entry.campusId) : undefined;
              return (
                <tr key={entry.id}>
                  <Td className="min-w-48">
                    <div className="font-medium text-ink">{name}</div>
                    <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted">
                      <span className="font-mono">{entry.code}</span>
                      {other ? <span>{other}</span> : null}
                    </div>
                  </Td>
                  {buildings ? (
                    <Td className="whitespace-nowrap text-ink">
                      {campus ? format.name(campus) : '—'}
                    </Td>
                  ) : null}
                  <Td className={used ? 'text-ink' : 'text-faint'}>
                    {counts === null ? '—' : used || t('catalogAdmin.usage.none')}
                  </Td>
                  <Td className="hidden text-right text-muted tabular-nums sm:table-cell">
                    {format.number(entry.sort)}
                  </Td>
                  <Td className="py-1.5 whitespace-nowrap">
                    <div className="flex justify-end gap-1">
                      <IconButton
                        label={t('catalogAdmin.editItem', { name })}
                        icon={<Pencil className="size-4" aria-hidden />}
                        onClick={() => setEditing({ entry })}
                      />
                      <IconButton
                        label={t('catalogAdmin.deleteItem', { name })}
                        icon={<Trash2 className="size-4" aria-hidden />}
                        onClick={() => setRemoving(entry)}
                      />
                    </div>
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {editing ? (
        <EntryDialog
          kind={kind}
          entry={editing.entry}
          catalog={catalog}
          usage={usage}
          defaultCampusId={campusId}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {removing ? (
        <RemoveEntryDialog
          kind={kind}
          entry={removing}
          counts={usageCounts(kind, removing.id, usage)}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  );
}

interface EntryDraft {
  code: string;
  name: string;
  nameEn: string;
  campusId: string;
  sort: string;
}
type EntryErrors = Partial<Record<keyof EntryDraft, string>>;

function EntryDialog({
  kind,
  entry,
  catalog,
  usage,
  defaultCampusId,
  onClose,
}: {
  kind: CatalogKind;
  entry: Entry | null;
  catalog: CatalogResponse;
  usage: CatalogUsage | undefined;
  defaultCampusId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const save = useSaveCatalogEntry(kind);
  const buildings = kind === 'buildings';
  const onlyCampus = catalog.campuses.length === 1 ? (catalog.campuses[0]?.id ?? '') : '';
  const [draft, setDraft] = useState<EntryDraft>(() => ({
    code: entry?.code ?? '',
    name: entry?.name ?? '',
    nameEn: entry?.nameEn ?? '',
    campusId: entry?.campusId ?? (defaultCampusId || onlyCampus),
    sort: String(entry?.sort ?? 0),
  }));
  const [errors, setErrors] = useState<EntryErrors>({});
  // Rooms refer to their building's campus too, so a building with rooms stays put.
  const rooms = buildings && entry ? (usage?.buildings[entry.id]?.rooms ?? 0) : 0;
  const set = (patch: Partial<EntryDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const codeChanged = entry !== null && draft.code.trim() !== entry.code;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (save.isPending) return;
    const problems: EntryErrors = {};
    const required = t('common.form.required');
    const code = draft.code.trim();
    if (!code) problems.code = required;
    else if (!CODE.test(code)) problems.code = t('catalogAdmin.form.invalidCode');
    if (!draft.name.trim()) problems.name = required;
    if (buildings && !draft.campusId) problems.campusId = required;
    const sort = Number(draft.sort.trim() || '0');
    if (!Number.isInteger(sort) || Math.abs(sort) > SORT_LIMIT) {
      problems.sort = t('catalogAdmin.form.sortRange', { min: -SORT_LIMIT, max: SORT_LIMIT });
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      await save.mutateAsync({
        id: entry?.id ?? null,
        body: {
          code,
          name: draft.name.trim(),
          nameEn: draft.nameEn.trim() || null,
          sort,
          ...(buildings ? { campusId: draft.campusId } : {}),
        },
      });
      toast.success(entry ? t('catalogAdmin.form.saved') : t('catalogAdmin.form.created'));
      onClose();
    } catch (err) {
      const fields: EntryErrors = {};
      if (isApiError(err, 'DUPLICATE')) fields.code = t('catalogAdmin.form.duplicateCode');
      else if (isApiError(err, 'IN_USE') && buildings) {
        fields.campusId = t('catalogAdmin.form.campusLocked', { count: Math.max(rooms, 1) });
      } else if (isApiError(err, 'INVALID_REFERENCE') && buildings) {
        fields.campusId = errorMessage(err);
      } else if (isApiError(err, 'VALIDATION_FAILED')) {
        for (const issue of err.issues) {
          const key = issue.path.split('.')[0] as keyof EntryDraft;
          if (key in draft) fields[key] ??= t('common.form.invalid');
        }
      }
      if (Object.keys(fields).length > 0) {
        setErrors(fields);
        focusFirstInvalid(form.current);
      } else toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
      title={entry ? t(`catalogAdmin.edit.${kind}`) : t(`catalogAdmin.add.${kind}`)}
      footer={
        <>
          <Button variant="ghost" disabled={save.isPending} onClick={onClose}>
            {t('common.actions.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={save.isPending}>
            {t('common.actions.save')}
          </Button>
        </>
      }
    >
      <form id={formId} ref={form} noValidate onSubmit={(e) => void submit(e)}>
        <div className="grid gap-4">
          <Field label={t('catalogAdmin.form.name')} required error={errors.name}>
            {(control) => (
              <Input
                {...control}
                value={draft.name}
                maxLength={80}
                onChange={(e) => set({ name: e.target.value })}
              />
            )}
          </Field>
          <Field
            label={t('catalogAdmin.form.nameEn')}
            hint={t('catalogAdmin.form.nameEnHint')}
            error={errors.nameEn}
          >
            {(control) => (
              <Input
                {...control}
                lang="en"
                value={draft.nameEn}
                maxLength={120}
                onChange={(e) => set({ nameEn: e.target.value })}
              />
            )}
          </Field>
          <Field
            label={t('catalogAdmin.form.code')}
            required
            hint={
              kind === 'departments'
                ? t('catalogAdmin.form.codeHintDepartment')
                : t('catalogAdmin.form.codeHint')
            }
            error={errors.code}
          >
            {(control) => (
              <Input
                {...control}
                className="font-mono"
                value={draft.code}
                maxLength={64}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => set({ code: e.target.value })}
              />
            )}
          </Field>
          {codeChanged && entry ? (
            <Notice tone="warm">{t('catalogAdmin.form.codeChanged', { code: entry.code })}</Notice>
          ) : null}
          {buildings ? (
            <Field
              label={t('catalogAdmin.form.campus')}
              required
              hint={rooms > 0 ? t('catalogAdmin.form.campusLocked', { count: rooms }) : undefined}
              error={errors.campusId}
            >
              {(control) => (
                <Select
                  {...control}
                  value={draft.campusId}
                  disabled={rooms > 0}
                  onChange={(e) => set({ campusId: e.target.value })}
                >
                  <option value="" disabled>
                    {t('catalogAdmin.form.chooseCampus')}
                  </option>
                  {catalog.campuses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {format.name(c)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : null}
          <Field
            label={t('catalogAdmin.form.sort')}
            hint={t('catalogAdmin.form.sortHint')}
            error={errors.sort}
          >
            {(control) => (
              <Input
                {...control}
                className="w-32"
                type="number"
                inputMode="numeric"
                step={1}
                min={-SORT_LIMIT}
                max={SORT_LIMIT}
                value={draft.sort}
                onChange={(e) => set({ sort: e.target.value })}
              />
            )}
          </Field>
        </div>
      </form>
    </Modal>
  );
}

function RemoveEntryDialog({
  kind,
  entry,
  counts,
  onClose,
}: {
  kind: CatalogKind;
  entry: Entry;
  counts: Counts | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const usageParts = useUsageParts();
  const remove = useDeleteCatalogEntry();
  const name = format.name(entry);
  const close = (open: boolean) => {
    if (!open) onClose();
  };
  if (kind !== 'tags' && blocksDelete(kind, counts)) {
    return (
      <Modal
        open
        size="sm"
        onOpenChange={close}
        title={t('catalogAdmin.remove.blockedTitle', { name })}
        footer={<Button onClick={onClose}>{t('catalogAdmin.remove.gotIt')}</Button>}
      >
        <p className="text-sm leading-relaxed text-ink">
          {t(`catalogAdmin.remove.${kind}`, { usage: format.list(usageParts(counts)) })}
        </p>
      </Modal>
    );
  }
  const tagRooms = kind === 'tags' ? (counts?.rooms ?? 0) : 0;
  return (
    <ConfirmDialog
      open
      onOpenChange={close}
      variant="danger"
      title={t('catalogAdmin.remove.title', { name })}
      description={
        tagRooms > 0
          ? t('catalogAdmin.remove.tag', { count: tagRooms })
          : t('catalogAdmin.remove.body')
      }
      confirmLabel={t('catalogAdmin.remove.action')}
      onConfirm={async () => {
        try {
          await remove.mutateAsync({ kind, id: entry.id });
          toast.success(t('catalogAdmin.remove.done'));
        } catch (err) {
          toast.error(errorMessage(err));
          throw err;
        }
      }}
    />
  );
}

type TermState = 'current' | 'upcoming' | 'past';
const TERM_TONE: Record<TermState, Tone> = { current: 'brand', upcoming: 'info', past: 'muted' };

function TermsPanel({ terms }: { terms: readonly TermEntry[] }) {
  const { t } = useI18n();
  const format = useFormat();
  const today = useCampusNow().day;
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<{ term: TermEntry | null } | null>(null);
  const [removing, setRemoving] = useState<TermEntry | null>(null);
  const needle = query.trim().toLowerCase();
  const shown = terms.filter((x) => matches(x, needle));
  const stateOf = (x: TermEntry): TermState =>
    x.lastDay < today ? 'past' : x.firstDay > today ? 'upcoming' : 'current';
  const length = (x: TermEntry) => {
    const days = diffDays(x.firstDay, x.lastDay) + 1;
    return days % 7 === 0
      ? t('catalogAdmin.weeks', { count: days / 7 })
      : t('catalogAdmin.days', { count: days });
  };

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 sm:px-5">
        {terms.length > 0 ? (
          <>
            <SearchBox value={query} onChange={setQuery} label={t('catalogAdmin.searchTerms')} />
            <span className="text-xs text-muted tabular-nums" aria-live="polite">
              {t('catalogAdmin.count', { count: shown.length })}
            </span>
          </>
        ) : null}
        <Button
          variant="primary"
          className="ml-auto"
          icon={<Plus className="size-4" aria-hidden />}
          onClick={() => setEditing({ term: null })}
        >
          {t('catalogAdmin.add.terms')}
        </Button>
      </div>
      {terms.length === 0 ? (
        <EmptyState title={t('catalogAdmin.empty.terms')} />
      ) : shown.length === 0 ? (
        <EmptyState title={t('catalogAdmin.emptyFiltered')} />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t('catalogAdmin.col.name')}</Th>
              <Th>{t('catalogAdmin.col.dates')}</Th>
              <Th className="text-right">{t('catalogAdmin.col.length')}</Th>
              <Th>{t('catalogAdmin.col.state')}</Th>
              <Th className="w-20">
                <span className="sr-only">{t('catalogAdmin.col.actions')}</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {shown.map((term) => {
              const state = stateOf(term);
              const name = format.name(term);
              const other = format.otherName(term);
              return (
                <tr key={term.id}>
                  <Td className="min-w-48">
                    <div className="font-medium text-ink">{name}</div>
                    {other ? <div className="mt-0.5 text-xs text-muted">{other}</div> : null}
                  </Td>
                  <Td className="whitespace-nowrap text-ink tabular-nums">
                    {format.date(term.firstDay)} – {format.date(term.lastDay)}
                  </Td>
                  <Td className="text-right whitespace-nowrap text-muted tabular-nums">
                    {length(term)}
                  </Td>
                  <Td>
                    <Badge tone={TERM_TONE[state]}>{t(`catalogAdmin.state.${state}`)}</Badge>
                  </Td>
                  <Td className="py-1.5 whitespace-nowrap">
                    <div className="flex justify-end gap-1">
                      <IconButton
                        label={t('catalogAdmin.editItem', { name })}
                        icon={<Pencil className="size-4" aria-hidden />}
                        onClick={() => setEditing({ term })}
                      />
                      <IconButton
                        label={t('catalogAdmin.deleteItem', { name })}
                        icon={<Trash2 className="size-4" aria-hidden />}
                        onClick={() => setRemoving(term)}
                      />
                    </div>
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {editing ? (
        <TermDialog term={editing.term} terms={terms} onClose={() => setEditing(null)} />
      ) : null}
      {removing ? <RemoveTermDialog term={removing} onClose={() => setRemoving(null)} /> : null}
    </Card>
  );
}

interface TermDraft {
  name: string;
  nameEn: string;
  firstDay: string;
  lastDay: string;
}
type TermErrors = Partial<Record<keyof TermDraft, string>>;

function TermDialog({
  term,
  terms,
  onClose,
}: {
  term: TermEntry | null;
  terms: readonly TermEntry[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const save = useSaveTerm();
  const [draft, setDraft] = useState<TermDraft>(() => ({
    name: term?.name ?? '',
    nameEn: term?.nameEn ?? '',
    firstDay: term?.firstDay ?? '',
    lastDay: term?.lastDay ?? '',
  }));
  const [errors, setErrors] = useState<TermErrors>({});
  const set = (patch: Partial<TermDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const { firstDay, lastDay } = draft;
  const overlaps =
    firstDay && lastDay && firstDay <= lastDay
      ? terms.filter((x) => x.id !== term?.id && x.firstDay <= lastDay && firstDay <= x.lastDay)
      : [];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (save.isPending) return;
    const problems: TermErrors = {};
    const required = t('common.form.required');
    if (!draft.name.trim()) problems.name = required;
    if (!firstDay) problems.firstDay = required;
    if (!lastDay) problems.lastDay = required;
    else if (firstDay && lastDay < firstDay) {
      problems.lastDay = t('catalogAdmin.form.lastBeforeFirst');
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      await save.mutateAsync({
        id: term?.id ?? null,
        body: { name: draft.name.trim(), nameEn: draft.nameEn.trim() || null, firstDay, lastDay },
      });
      toast.success(term ? t('catalogAdmin.form.saved') : t('catalogAdmin.form.created'));
      onClose();
    } catch (err) {
      const fields: TermErrors = {};
      if (isApiError(err, 'VALIDATION_FAILED')) {
        for (const issue of err.issues) {
          const key = issue.path.split('.')[0] as keyof TermDraft;
          if (key in draft) fields[key] ??= t('common.form.invalid');
        }
      }
      if (Object.keys(fields).length > 0) {
        setErrors(fields);
        focusFirstInvalid(form.current);
      } else toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
      title={term ? t('catalogAdmin.edit.terms') : t('catalogAdmin.add.terms')}
      footer={
        <>
          <Button variant="ghost" disabled={save.isPending} onClick={onClose}>
            {t('common.actions.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={save.isPending}>
            {t('common.actions.save')}
          </Button>
        </>
      }
    >
      <form id={formId} ref={form} noValidate onSubmit={(e) => void submit(e)}>
        <div className="grid gap-4">
          <Field label={t('catalogAdmin.form.name')} required error={errors.name}>
            {(control) => (
              <Input
                {...control}
                value={draft.name}
                maxLength={80}
                onChange={(e) => set({ name: e.target.value })}
              />
            )}
          </Field>
          <Field
            label={t('catalogAdmin.form.nameEn')}
            hint={t('catalogAdmin.form.nameEnHint')}
            error={errors.nameEn}
          >
            {(control) => (
              <Input
                {...control}
                lang="en"
                value={draft.nameEn}
                maxLength={120}
                onChange={(e) => set({ nameEn: e.target.value })}
              />
            )}
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('catalogAdmin.form.firstDay')} required error={errors.firstDay}>
              {(control) => (
                <Input
                  {...control}
                  type="date"
                  value={firstDay}
                  max={lastDay || undefined}
                  onChange={(e) => set({ firstDay: e.target.value })}
                />
              )}
            </Field>
            <Field label={t('catalogAdmin.form.lastDay')} required error={errors.lastDay}>
              {(control) => (
                <Input
                  {...control}
                  type="date"
                  value={lastDay}
                  min={firstDay || undefined}
                  onChange={(e) => set({ lastDay: e.target.value })}
                />
              )}
            </Field>
          </div>
          {overlaps.length > 0 ? (
            <Notice tone="warm">
              {t('catalogAdmin.form.overlaps', {
                names: format.list(
                  overlaps.map((x) => t('catalogAdmin.quoted', { name: format.name(x) })),
                ),
              })}
            </Notice>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}

function RemoveTermDialog({ term, onClose }: { term: TermEntry; onClose: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const remove = useDeleteCatalogEntry();
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      variant="danger"
      title={t('catalogAdmin.remove.title', { name: format.name(term) })}
      description={t('catalogAdmin.remove.term')}
      confirmLabel={t('catalogAdmin.remove.action')}
      onConfirm={async () => {
        try {
          await remove.mutateAsync({ kind: 'terms', id: term.id });
          toast.success(t('catalogAdmin.remove.done'));
        } catch (err) {
          toast.error(errorMessage(err));
          throw err;
        }
      }}
    />
  );
}
