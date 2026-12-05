import { MAX_GALLERY_PHOTOS, type AdminRoomDetail } from '@rooms/shared/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  ImagePlus,
  ListChecks,
  Pencil,
  Power,
  Trash2,
} from 'lucide-react';
import { useId, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { toast } from 'sonner';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { isApiError } from '../../../lib/api.ts';
import { apiUrl } from '../../../lib/base.ts';
import { errorMessage } from '../../../lib/errors.ts';
import { useTitle } from '../../../lib/hooks.ts';
import { isId } from '../../../lib/ids.ts';
import { useCampusNow } from '../../../lib/now.ts';
import { Badge } from '../../../ui/badge.tsx';
import { Button, buttonClass, IconButton, LinkButton } from '../../../ui/button.tsx';
import { ConfirmDialog, Modal } from '../../../ui/dialog.tsx';
import {
  Card,
  EmptyState,
  ErrorState,
  Facts,
  Loading,
  Notice,
  PageHeader,
} from '../../../ui/layout.tsx';
import { useCatalog } from '../../rooms/api.ts';
import { RuleList, useLocationOf } from '../../rooms/room-page.tsx';
import {
  roomAdminKeys,
  useAdminRoom,
  useRoomGallery,
  useRoomPhoto,
  useRotateQr,
  useUpdateRoom,
} from './api.ts';
import { BackLink } from './create.tsx';
import {
  draftOfRoom,
  fieldsOf,
  focusFirstInvalid,
  RoomFieldsEditor,
  useDepartmentChoices,
  useRoomValidation,
  useServerFieldErrors,
  type RoomErrors,
} from './room-form.tsx';
import { RulesDialog } from './rules-form.tsx';

type Dialog = 'edit' | 'rules' | 'toggle' | null;

export function AdminRoomPage() {
  const { id = '' } = useParams();
  const { t } = useI18n();
  if (!isId(id)) {
    return (
      <>
        <PageHeader back={<BackLink />} title={t('roomAdmin.list.title')} />
        <EmptyState
          title={t('common.errorPage.notFoundTitle')}
          description={t('common.errorPage.notFoundBody')}
        />
      </>
    );
  }
  return <RoomAdmin key={id} id={id} />;
}

function RoomAdmin({ id }: { id: string }) {
  const { t } = useI18n();
  const format = useFormat();
  const locate = useLocationOf();
  const query = useAdminRoom(id);
  const room = query.data;
  const [dialog, setDialog] = useState<Dialog>(null);
  useTitle(room ? `${room.code} ${format.name(room)}` : t('roomAdmin.list.title'));

  if (query.isPending) return <Loading />;
  if (query.isError || !room) {
    return (
      <>
        <PageHeader back={<BackLink />} title={t('roomAdmin.list.title')} />
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        back={<BackLink />}
        title={
          <span className="flex flex-wrap items-baseline gap-x-2.5">
            <span className="font-mono text-base font-normal text-muted">{room.code}</span>
            {format.name(room)}
            {!room.enabled ? <Badge tone="muted">{t('roomAdmin.badges.disabled')}</Badge> : null}
          </span>
        }
        description={`${locate(room)} · ${format.name(room.department)}`}
        actions={
          <>
            <LinkButton to={`/room/${room.id}`} icon={<Eye className="size-4" aria-hidden />}>
              {t('roomAdmin.detail.view')}
            </LinkButton>
            <LinkButton
              to={`/admin/bookings?roomId=${room.id}`}
              icon={<ListChecks className="size-4" aria-hidden />}
            >
              {t('roomAdmin.detail.records')}
            </LinkButton>
            {room.canEdit ? (
              <Button
                variant={room.enabled ? 'secondary' : 'primary'}
                icon={<Power className="size-4" aria-hidden />}
                onClick={() => setDialog('toggle')}
              >
                {room.enabled ? t('roomAdmin.detail.disable') : t('roomAdmin.detail.enable')}
              </Button>
            ) : null}
          </>
        }
      />
      {!room.enabled ? (
        <Notice tone="warm" className="mb-5">
          {t('roomAdmin.detail.disabledNotice')}
        </Notice>
      ) : null}
      {!room.canEdit ? (
        <Notice tone="info" className="mb-5">
          {t('roomAdmin.detail.readOnly')}
        </Notice>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-5">
          <BasicsCard room={room} onEdit={() => setDialog('edit')} />
          <Card
            title={t('roomAdmin.detail.rules')}
            actions={
              room.canEdit ? (
                <Button size="sm" onClick={() => setDialog('rules')}>
                  {t('roomAdmin.detail.editRules')}
                </Button>
              ) : null
            }
          >
            <RuleList room={room} />
          </Card>
          <ScheduleCard room={room} />
          <ManagersCard room={room} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <UpcomingCard room={room} />
          <PhotoCard room={room} />
          <GalleryCard room={room} />
          <QrCard room={room} />
        </div>
      </div>

      {dialog === 'edit' ? <EditRoomDialog room={room} onClose={() => setDialog(null)} /> : null}
      {dialog === 'rules' ? (
        <RulesDialog
          roomIds={[room.id]}
          current={room}
          bulk={false}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'toggle' ? (
        <ToggleRoomDialog room={room} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

function BasicsCard({ room, onEdit }: { room: AdminRoomDetail; onEdit: () => void }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const locate = useLocationOf();
  const items: [string, ReactNode][] = [
    [t('roomAdmin.form.name'), room.name],
    [t('roomAdmin.form.nameEn'), room.nameEn ?? '—'],
    [t('roomAdmin.detail.location'), locate(room)],
    [t('roomAdmin.form.department'), format.name(room.department)],
    [t('roomAdmin.form.capacity'), t('common.units.people', { count: room.capacity })],
    [
      t('roomAdmin.form.tags'),
      room.tags.length > 0
        ? room.tags.map((tag) => format.name(tag)).join(locale === 'en' ? ', ' : '、')
        : '—',
    ],
    [
      t('roomAdmin.form.description'),
      room.description ? <span className="whitespace-pre-line">{room.description}</span> : '—',
    ],
  ];
  if (room.descriptionEn) {
    items.push([
      t('roomAdmin.form.descriptionEn'),
      <span key="en" lang="en" className="whitespace-pre-line">
        {room.descriptionEn}
      </span>,
    ]);
  }
  return (
    <Card
      title={t('roomAdmin.detail.basics')}
      actions={
        room.canEdit ? (
          <Button size="sm" icon={<Pencil className="size-4" aria-hidden />} onClick={onEdit}>
            {t('roomAdmin.detail.edit')}
          </Button>
        ) : null
      }
    >
      <Facts items={items} />
    </Card>
  );
}

function UpcomingCard({ room }: { room: AdminRoomDetail }) {
  const { t } = useI18n();
  const today = useCampusNow().day;
  const rows = [
    {
      count: room.upcoming.pending,
      text: t('roomAdmin.detail.upcomingPending', { count: room.upcoming.pending }),
      to: `/admin/approvals?roomId=${room.id}`,
    },
    {
      count: room.upcoming.approved,
      text: t('roomAdmin.detail.upcomingApproved', { count: room.upcoming.approved }),
      to: `/admin/bookings?roomId=${room.id}&status=approved&from=${today}`,
    },
  ];
  return (
    <Card title={t('roomAdmin.detail.upcoming')}>
      <ul className="flex flex-col gap-2 text-sm">
        {rows.map((row) => (
          <li key={row.to}>
            {row.count > 0 ? (
              <Link to={row.to} className="text-brand hover:underline">
                {row.text}
              </Link>
            ) : (
              <span className="text-muted">{row.text}</span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ScheduleCard({ room }: { room: AdminRoomDetail }) {
  const { t } = useI18n();
  const format = useFormat();
  const today = useCampusNow().day;
  const current = room.assignments.findLast((a) => a.effectiveFrom <= today);
  return (
    <Card
      title={t('roomAdmin.detail.schedule')}
      actions={
        room.canEdit ? (
          <LinkButton size="sm" to={`/admin/schedule?roomId=${room.id}`}>
            {t('roomAdmin.detail.scheduleEdit')}
          </LinkButton>
        ) : null
      }
    >
      <ul className="flex flex-col gap-2 text-sm">
        {room.assignments.map((a) => (
          <li key={a.effectiveFrom} className="flex flex-wrap items-baseline gap-x-2">
            <span className="w-28 shrink-0 text-muted">
              {a === current
                ? t('roomAdmin.detail.scheduleCurrent')
                : t('roomAdmin.detail.scheduleFrom', { day: format.shortDay(a.effectiveFrom) })}
            </span>
            <span className="text-ink">{format.name(a.template)}</span>
            {a.template.version > 1 ? (
              <span className="text-xs text-muted">
                {t('roomAdmin.detail.scheduleVersion', { version: a.template.version })}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ManagersCard({ room }: { room: AdminRoomDetail }) {
  const { t } = useI18n();
  return (
    <Card
      title={t('roomAdmin.detail.managers')}
      actions={
        room.canEdit ? (
          <LinkButton size="sm" to={`/admin/grants?roomId=${room.id}`}>
            {t('roomAdmin.detail.managersEdit')}
          </LinkButton>
        ) : null
      }
    >
      {room.managers.length === 0 ? (
        <p className="text-sm text-muted">{t('roomAdmin.detail.managersNone')}</p>
      ) : (
        <ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {room.managers.map((m) => (
            <li key={m.id} className="text-ink">
              {m.name}
              <span className="ml-1.5 font-mono text-xs text-muted">{m.username}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function PhotoCard({ room }: { room: AdminRoomDetail }) {
  const { t } = useI18n();
  const { upload, remove } = useRoomPhoto(room.id);
  const input = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState(false);
  return (
    <Card
      title={t('roomAdmin.detail.photo')}
      actions={
        room.canEdit ? (
          <>
            {room.photo ? (
              <Button
                size="sm"
                variant="quiet"
                disabled={upload.isPending}
                onClick={() => setConfirm(true)}
              >
                {t('roomAdmin.detail.photoRemove')}
              </Button>
            ) : null}
            <Button size="sm" loading={upload.isPending} onClick={() => input.current?.click()}>
              {room.photo ? t('roomAdmin.detail.photoReplace') : t('roomAdmin.detail.photoUpload')}
            </Button>
          </>
        ) : null
      }
    >
      {room.photo ? (
        <img
          src={room.photo.large}
          alt=""
          className="aspect-[16/9] w-full rounded-lg bg-pale object-cover"
        />
      ) : (
        <div className="flex aspect-[16/9] items-center justify-center rounded-lg bg-pale text-sm text-muted">
          {t('roomAdmin.detail.photoNone')}
        </div>
      )}
      {room.canEdit ? (
        <>
          <p className="mt-2 text-xs text-muted">{t('roomAdmin.detail.photoHint')}</p>
          <input
            ref={input}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) {
                upload.mutate(file, {
                  onSuccess: () => toast.success(t('roomAdmin.detail.photoSaved')),
                });
              }
            }}
          />
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title={t('roomAdmin.detail.photoRemoveTitle')}
            confirmLabel={t('roomAdmin.detail.photoRemove')}
            variant="danger"
            onConfirm={async () => {
              await remove.mutateAsync();
              toast.success(t('roomAdmin.detail.photoRemoved'));
            }}
          />
        </>
      ) : null}
    </Card>
  );
}

/** Further photos besides the cover: added several at a time, reordered, removed. */
function GalleryCard({ room }: { room: AdminRoomDetail }) {
  const { t } = useI18n();
  const format = useFormat();
  const { add, remove, order, refresh } = useRoomGallery(room.id);
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<{ index: number; count: number } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const gallery = room.gallery;
  const free = MAX_GALLERY_PHOTOS - gallery.length;
  const busy = progress !== null || order.isPending || remove.isPending;

  // One request per photo, in the order chosen; a failure stops the rest.
  const upload = async (files: File[]) => {
    const taken = files.slice(0, free);
    let added = 0;
    try {
      for (const [i, file] of taken.entries()) {
        setProgress({ index: i + 1, count: taken.length });
        try {
          await add.mutateAsync(file);
          added++;
        } catch (err) {
          toast.error(
            t('roomAdmin.detail.galleryFailed', {
              index: i + 1,
              message: errorMessage(err, format),
            }),
          );
          break;
        }
      }
    } finally {
      setProgress(null);
      refresh();
    }
    if (added > 0) toast.success(t('roomAdmin.detail.galleryAdded', { count: added }));
    if (files.length > taken.length) {
      toast.info(
        t('roomAdmin.detail.gallerySkipped', {
          max: MAX_GALLERY_PHOTOS,
          count: files.length - taken.length,
        }),
      );
    }
  };

  const move = (from: number, to: number) => {
    const ids = gallery.map((p) => p.id);
    const [moved] = ids.splice(from, 1);
    if (!moved) return;
    ids.splice(to, 0, moved);
    order.mutate(ids);
  };

  return (
    <Card
      title={
        <span className="flex items-baseline gap-2">
          {t('roomAdmin.detail.gallery')}
          <span className="text-sm font-normal text-muted tabular-nums">
            {t('roomAdmin.detail.galleryCount', {
              count: gallery.length,
              max: MAX_GALLERY_PHOTOS,
            })}
          </span>
        </span>
      }
      actions={
        room.canEdit ? (
          <Button
            size="sm"
            icon={<ImagePlus className="size-4" aria-hidden />}
            loading={progress !== null}
            disabled={free <= 0 || busy}
            onClick={() => input.current?.click()}
          >
            {t('roomAdmin.detail.galleryAdd')}
          </Button>
        ) : null
      }
    >
      {gallery.length === 0 ? (
        <div className="flex aspect-[16/9] items-center justify-center rounded-lg bg-pale text-sm text-muted">
          {t('roomAdmin.detail.galleryEmpty')}
        </div>
      ) : (
        <ol className="grid grid-cols-2 gap-3">
          {gallery.map((photo, i) => (
            <li key={photo.id} className="min-w-0">
              <img
                src={photo.thumb}
                alt={t('roomAdmin.detail.galleryPhoto', { index: i + 1 })}
                loading="lazy"
                className="aspect-[4/3] w-full rounded-lg bg-pale object-cover"
              />
              {room.canEdit ? (
                <div className="mt-1 flex items-center justify-between">
                  <span className="flex">
                    <IconButton
                      label={t('roomAdmin.detail.galleryEarlier', { index: i + 1 })}
                      icon={<ChevronLeft className="size-4" aria-hidden />}
                      disabled={i === 0 || busy}
                      onClick={() => move(i, i - 1)}
                    />
                    <IconButton
                      label={t('roomAdmin.detail.galleryLater', { index: i + 1 })}
                      icon={<ChevronRight className="size-4" aria-hidden />}
                      disabled={i === gallery.length - 1 || busy}
                      onClick={() => move(i, i + 1)}
                    />
                  </span>
                  <IconButton
                    label={t('roomAdmin.detail.galleryRemove', { index: i + 1 })}
                    icon={<Trash2 className="size-4" aria-hidden />}
                    disabled={busy}
                    onClick={() => setRemoving(photo.id)}
                  />
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {room.canEdit ? (
        <>
          <p className="mt-2 text-xs text-muted" aria-live="polite">
            {progress
              ? t('roomAdmin.detail.galleryUploading', progress)
              : t('roomAdmin.detail.galleryHint', { max: MAX_GALLERY_PHOTOS })}
          </p>
          <input
            ref={input}
            type="file"
            multiple
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              if (files.length > 0) void upload(files);
            }}
          />
          <ConfirmDialog
            open={removing !== null}
            onOpenChange={(open) => {
              if (!open) setRemoving(null);
            }}
            title={t('roomAdmin.detail.galleryRemoveTitle')}
            confirmLabel={t('roomAdmin.detail.photoRemove')}
            variant="danger"
            onConfirm={async () => {
              if (!removing) return;
              await remove.mutateAsync(removing);
              toast.success(t('roomAdmin.detail.galleryRemoved'));
            }}
          />
        </>
      ) : null}
    </Card>
  );
}

function QrCard({ room }: { room: AdminRoomDetail }) {
  const { t } = useI18n();
  const rotate = useRotateQr(room.id);
  const [version, setVersion] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const src = apiUrl(`/admin/rooms/${room.id}/qr.svg`, version > 0 ? { v: version } : undefined);
  return (
    <Card title={t('roomAdmin.detail.qr')}>
      <p className="mb-3 text-sm leading-relaxed text-muted">
        {room.checkin.mode === 'qr' ? t('roomAdmin.detail.qrHint') : t('roomAdmin.detail.qrUnused')}
      </p>
      <img
        src={src}
        alt={t('roomAdmin.detail.qrAlt', { code: room.code })}
        className="mx-auto size-48 rounded-lg border border-line bg-white p-1.5"
      />
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        <a
          href={src}
          download={`${room.code}-checkin.svg`}
          className={buttonClass('secondary', 'sm')}
        >
          <Download className="size-4" aria-hidden />
          {t('roomAdmin.detail.qrDownload')}
        </a>
        {room.canEdit ? (
          <Button size="sm" variant="quiet" onClick={() => setConfirm(true)}>
            {t('roomAdmin.detail.qrRotate')}
          </Button>
        ) : null}
      </div>
      {room.canEdit ? (
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          title={t('roomAdmin.detail.qrRotateTitle')}
          description={t('roomAdmin.detail.qrRotateBody')}
          confirmLabel={t('roomAdmin.detail.qrRotate')}
          variant="danger"
          onConfirm={async () => {
            await rotate.mutateAsync();
            setVersion((v) => v + 1);
            toast.success(t('roomAdmin.detail.qrRotated'));
          }}
        />
      ) : null}
    </Card>
  );
}

function EditRoomDialog({ room, onClose }: { room: AdminRoomDetail; onClose: () => void }) {
  const { t } = useI18n();
  const catalog = useCatalog();
  const latest = useAdminRoom(room.id);
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(() => draftOfRoom(room));
  const [revision, setRevision] = useState(room.revision);
  const [errors, setErrors] = useState<RoomErrors>({});
  const [conflict, setConflict] = useState(false);
  const validate = useRoomValidation();
  const serverErrors = useServerFieldErrors();
  const update = useUpdateRoom(room.id);
  const choices = useDepartmentChoices(catalog.data);
  const departments = choices.some((d) => d.id === room.department.id)
    ? choices
    : [room.department, ...choices];

  const save = async () => {
    const { value, errors: problems } = validate(draft);
    setErrors(problems);
    if (!value) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      await update.mutateAsync({
        ...value,
        revision,
        enabled: room.enabled,
        approvedPolicy: 'revoke',
      });
      toast.success(t('roomAdmin.form.saved'));
      onClose();
    } catch (err) {
      if (isApiError(err, 'CONFLICT')) {
        setConflict(true);
        return;
      }
      const fields = isApiError(err, 'TEMPLATE_NOT_APPLICABLE')
        ? { departmentId: errorMessage(err) }
        : serverErrors(err);
      if (fields) {
        setErrors(fields);
        focusFirstInvalid(form.current);
      } else toast.error(errorMessage(err));
    }
  };
  const reload = async () => {
    const fresh = await latest.refetch();
    if (!fresh.data) return;
    setDraft(draftOfRoom(fresh.data));
    setRevision(fresh.data.revision);
    setErrors({});
    setConflict(false);
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !update.isPending) onClose();
      }}
      size="xl"
      title={t('roomAdmin.form.editTitle')}
      footer={
        <>
          <Button variant="ghost" disabled={update.isPending} onClick={onClose}>
            {t('roomAdmin.form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={update.isPending}
            disabled={!catalog.data || conflict}
          >
            {t('roomAdmin.form.save')}
          </Button>
        </>
      }
    >
      {conflict ? (
        <Notice
          tone="warm"
          className="mb-4"
          action={
            <Button size="sm" loading={latest.isFetching} onClick={() => void reload()}>
              {t('roomAdmin.form.reload')}
            </Button>
          }
        >
          {t('roomAdmin.form.conflict')}
        </Notice>
      ) : null}
      {catalog.data ? (
        <form
          id={formId}
          ref={form}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!update.isPending) void save();
          }}
        >
          <RoomFieldsEditor
            draft={draft}
            onChange={setDraft}
            errors={errors}
            catalog={catalog.data}
            departments={departments}
          />
        </form>
      ) : catalog.isError ? (
        <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
      ) : (
        <Loading />
      )}
    </Modal>
  );
}

function ToggleRoomDialog({ room, onClose }: { room: AdminRoomDetail; onClose: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const qc = useQueryClient();
  const update = useUpdateRoom(room.id);
  const [policy, setPolicy] = useState<'revoke' | 'keep'>('revoke');
  const disabling = room.enabled;
  const name = `${room.code} ${format.name(room)}`;
  const { pending, approved } = room.upcoming;
  const group = useId();

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={
        disabling
          ? t('roomAdmin.detail.disableTitle', { name })
          : t('roomAdmin.detail.enableTitle', { name })
      }
      description={disabling ? t('roomAdmin.detail.disableBody') : t('roomAdmin.detail.enableBody')}
      confirmLabel={disabling ? t('roomAdmin.detail.disable') : t('roomAdmin.detail.enable')}
      variant={disabling ? 'danger' : 'primary'}
      onConfirm={async () => {
        try {
          const res = await update.mutateAsync({
            ...fieldsOf(room),
            revision: room.revision,
            enabled: !room.enabled,
            approvedPolicy: policy,
          });
          const { rejected, revoked } = res.impact;
          toast.success(
            disabling ? t('roomAdmin.detail.disabledDone') : t('roomAdmin.detail.enabledDone'),
            rejected + revoked > 0
              ? { description: t('roomAdmin.detail.impact', { rejected, revoked }) }
              : undefined,
          );
        } catch (err) {
          toast.error(errorMessage(err));
          if (isApiError(err, 'CONFLICT')) {
            void qc.invalidateQueries({ queryKey: roomAdminKeys.detail(room.id) });
          }
          throw err;
        }
      }}
    >
      {disabling && (pending > 0 || approved > 0) ? (
        <div className="flex flex-col gap-3 text-sm text-ink">
          {pending > 0 ? <p>{t('roomAdmin.detail.disablePending', { count: pending })}</p> : null}
          {approved > 0 ? (
            <fieldset>
              <legend className="mb-2">
                {t('roomAdmin.detail.disableApproved', { count: approved })}
              </legend>
              <div className="flex flex-col gap-2">
                {(['revoke', 'keep'] as const).map((value) => (
                  <label key={value} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name={group}
                      value={value}
                      checked={policy === value}
                      onChange={() => setPolicy(value)}
                      className="size-4 accent-brand"
                    />
                    {value === 'revoke'
                      ? t('roomAdmin.detail.policyRevoke')
                      : t('roomAdmin.detail.policyKeep')}
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
        </div>
      ) : null}
    </ConfirmDialog>
  );
}
