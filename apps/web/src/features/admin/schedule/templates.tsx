import type { NamedRef, TemplateFamily } from '@rooms/shared/contracts';
import { Archive, ArchiveRestore, Copy, Pencil, Plus } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useCapabilities, useUser } from '../../../app/session.tsx';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { errorMessage } from '../../../lib/errors.ts';
import { useSearchPatch, useTitle } from '../../../lib/hooks.ts';
import { Badge } from '../../../ui/badge.tsx';
import { Button } from '../../../ui/button.tsx';
import { ConfirmDialog, Modal } from '../../../ui/dialog.tsx';
import { Field, Input, Segmented, Select } from '../../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, Notice, PageHeader } from '../../../ui/layout.tsx';
import { useCatalog } from '../../rooms/api.ts';
import { useTemplates } from '../rooms/api.ts';
import { useAddTemplateVersion, useArchiveTemplate, useCreateTemplate } from './api.ts';
import {
  draftsOf,
  parseDay,
  WeekEditor,
  type SlotDraft,
  type SlotProblem,
} from './slots-editor.tsx';
import { WeekSummary } from './week-summary.tsx';

type Editing = { mode: 'new' } | { mode: 'version' | 'copy'; family: TemplateFamily } | null;

export function TemplatesPage() {
  const { t } = useI18n();
  useTitle(t('schedule.templates.title'));
  const caps = useCapabilities();
  const [params, patch] = useSearchPatch();
  const archived = params.get('archived') === '1';
  const list = useTemplates(archived);
  const [editing, setEditing] = useState<Editing>(null);
  const [archiving, setArchiving] = useState<TemplateFamily | null>(null);

  return (
    <>
      <PageHeader
        title={t('schedule.templates.title')}
        description={t('schedule.templates.description')}
        actions={
          caps.administrator ? (
            <Button
              variant="primary"
              icon={<Plus className="size-4" aria-hidden />}
              onClick={() => setEditing({ mode: 'new' })}
            >
              {t('schedule.templates.create')}
            </Button>
          ) : null
        }
      />
      <div className="mb-4">
        <Segmented
          label={t('schedule.templates.filter')}
          value={archived ? 'archived' : 'active'}
          onChange={(v) => patch({ archived: v === 'archived' ? '1' : null })}
          options={[
            { value: 'active', label: t('schedule.templates.active') },
            { value: 'archived', label: t('schedule.templates.archived') },
          ]}
        />
      </div>
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.length === 0 ? (
        <Card>
          <EmptyState
            title={archived ? t('schedule.templates.emptyArchived') : t('schedule.templates.empty')}
            description={archived ? undefined : t('schedule.templates.emptyHint')}
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {list.data.map((family) => (
            <TemplateCard
              key={family.familyId}
              family={family}
              onEdit={() => setEditing({ mode: 'version', family })}
              onCopy={() => setEditing({ mode: 'copy', family })}
              onArchive={() => setArchiving(family)}
            />
          ))}
        </div>
      )}
      {editing ? <TemplateDialog editing={editing} onClose={() => setEditing(null)} /> : null}
      {archiving ? <ArchiveDialog family={archiving} onClose={() => setArchiving(null)} /> : null}
    </>
  );
}

function TemplateCard({
  family,
  onEdit,
  onCopy,
  onArchive,
}: {
  family: TemplateFamily;
  onEdit: () => void;
  onCopy: () => void;
  onArchive: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const caps = useCapabilities();
  const { latest } = family;
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          {format.name(latest)}
          <Badge tone={family.department ? 'info' : 'neutral'}>
            {family.department ? format.name(family.department) : t('schedule.templates.public')}
          </Badge>
        </span>
      }
      description={[
        t('schedule.templates.version', { version: latest.version }),
        family.rooms > 0
          ? t('schedule.templates.rooms', { count: family.rooms })
          : t('schedule.templates.noRooms'),
      ].join(' · ')}
      actions={
        <>
          {family.canEdit && !family.archived ? (
            <Button size="sm" icon={<Pencil className="size-4" aria-hidden />} onClick={onEdit}>
              {t('schedule.templates.edit')}
            </Button>
          ) : null}
          {caps.administrator ? (
            <Button
              size="sm"
              variant="quiet"
              icon={<Copy className="size-4" aria-hidden />}
              onClick={onCopy}
            >
              {t('schedule.templates.copy')}
            </Button>
          ) : null}
          {family.canEdit ? (
            <Button
              size="sm"
              variant="quiet"
              icon={
                family.archived ? (
                  <ArchiveRestore className="size-4" aria-hidden />
                ) : (
                  <Archive className="size-4" aria-hidden />
                )
              }
              onClick={onArchive}
            >
              {family.archived ? t('schedule.templates.restore') : t('schedule.templates.archive')}
            </Button>
          ) : null}
        </>
      }
    >
      <WeekSummary weekly={latest.weekly} />
    </Card>
  );
}

const emptyWeek = (): SlotDraft[][] => Array.from({ length: 7 }, () => []);

function TemplateDialog({
  editing,
  onClose,
}: {
  editing: NonNullable<Editing>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const roles = useUser()?.roles;
  const catalog = useCatalog();
  const formId = useId();
  const source = editing.mode === 'new' ? null : editing.family;
  const [name, setName] = useState(() =>
    source
      ? editing.mode === 'copy'
        ? t('schedule.templates.copyName', { name: source.latest.name })
        : source.latest.name
      : '',
  );
  const [nameEn, setNameEn] = useState(source?.latest.nameEn ?? '');
  const [scope, setScope] = useState(() => source?.latest.departmentId ?? '');
  const [days, setDays] = useState<SlotDraft[][]>(() =>
    source ? source.latest.weekly.map((d) => draftsOf(d)) : emptyWeek(),
  );
  // Problems show once saving was tried, and then follow the edits.
  const [tried, setTried] = useState(false);
  const parsed = useMemo(() => days.map((d) => parseDay(d)), [days]);
  const weekly = parsed.map((p) => p.slots);
  const problems: ReadonlyMap<number, SlotProblem> = tried
    ? new Map(parsed.flatMap((p) => [...p.problems]))
    : new Map();
  const nameError = tried && !name.trim() ? t('common.form.required') : undefined;
  const weekError =
    tried && !weekly.some((d) => d.length > 0) ? t('schedule.templates.emptyWeek') : undefined;
  const create = useCreateTemplate();
  const version = useAddTemplateVersion(source?.familyId ?? '');
  const busy = create.isPending || version.isPending;

  // Public templates need a university administrator; others belong to a department.
  const scopes: { id: string; label: string }[] = [
    ...(roles?.schoolAdmin ? [{ id: '', label: t('schedule.templates.scopePublic') }] : []),
    ...(roles?.schoolAdmin ? (catalog.data?.departments ?? []) : (roles?.departments ?? [])).map(
      (d: NamedRef) => ({ id: d.id, label: format.name(d) }),
    ),
  ];
  const scopeValue = scopes.some((s) => s.id === scope) ? scope : (scopes[0]?.id ?? '');

  const save = async () => {
    setTried(true);
    const bad = parsed.some((p) => p.problems.size > 0);
    if (bad || !name.trim() || !weekly.some((d) => d.length > 0)) return;
    const body = { name: name.trim(), nameEn: nameEn.trim() || null, weekly };
    try {
      if (editing.mode === 'version') {
        await version.mutateAsync(body);
        toast.success(
          t('schedule.templates.savedVersion', { version: editing.family.latest.version + 1 }),
        );
      } else {
        await create.mutateAsync({ ...body, departmentId: scopeValue || null });
        toast.success(t('schedule.templates.saved'));
      }
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      size="xl"
      title={
        editing.mode === 'new'
          ? t('schedule.templates.newTitle')
          : editing.mode === 'copy'
            ? t('schedule.templates.copyTitle')
            : t('schedule.templates.editTitle')
      }
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('schedule.templates.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={busy}>
            {t('schedule.templates.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void save();
        }}
        className="flex flex-col gap-5"
      >
        {editing.mode === 'version' ? (
          <Notice tone="info">
            {t('schedule.templates.editHint', { version: editing.family.latest.version + 1 })}
          </Notice>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('schedule.templates.name')} error={nameError} required>
            {(control) => (
              <Input
                {...control}
                value={name}
                maxLength={70}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
          <Field label={t('schedule.templates.nameEn')}>
            {(control) => (
              <Input
                {...control}
                value={nameEn}
                maxLength={100}
                lang="en"
                onChange={(e) => setNameEn(e.target.value)}
              />
            )}
          </Field>
          {editing.mode === 'version' ? null : (
            <Field
              label={t('schedule.templates.scope')}
              hint={t('schedule.templates.scopeHint')}
              className="sm:col-span-2 sm:max-w-sm"
            >
              {(control) => (
                <Select {...control} value={scopeValue} onChange={(e) => setScope(e.target.value)}>
                  {scopes.map((s) => (
                    <option key={s.id || 'public'} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
        </div>
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-ink">
            {t('schedule.templates.weekly')}
          </legend>
          <WeekEditor days={days} onChange={setDays} problems={problems} />
          {weekError ? (
            <p className="mt-2 text-sm text-danger" role="alert">
              {weekError}
            </p>
          ) : null}
        </fieldset>
      </form>
    </Modal>
  );
}

function ArchiveDialog({ family, onClose }: { family: TemplateFamily; onClose: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const archive = useArchiveTemplate();
  const restoring = family.archived;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={
        restoring
          ? t('schedule.templates.restore')
          : t('schedule.templates.archiveTitle', { name: format.name(family.latest) })
      }
      description={restoring ? undefined : t('schedule.templates.archiveBody')}
      confirmLabel={restoring ? t('schedule.templates.restore') : t('schedule.templates.archive')}
      variant={restoring ? 'primary' : 'danger'}
      onConfirm={async () => {
        await archive.mutateAsync({ familyId: family.familyId, archived: !restoring });
        toast.success(
          restoring ? t('schedule.templates.restoredDone') : t('schedule.templates.archivedDone'),
        );
      }}
    />
  );
}
