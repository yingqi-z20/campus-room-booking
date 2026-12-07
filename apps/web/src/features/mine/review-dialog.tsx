import {
  MAX_REVIEW_PHOTOS,
  PhotoMediaType,
  ReviewPhotos as PublishedPhotos,
  type BookingOut,
  type Photo,
} from '@rooms/shared/contracts';
import { ImagePlus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { Button } from '../../ui/button.tsx';
import { Modal } from '../../ui/dialog.tsx';
import { Field, Textarea } from '../../ui/field.tsx';
import { ReviewPhotos } from '../../ui/review-photos.tsx';
import { StarInput } from '../../ui/stars.tsx';
import { conflictingReview, useDeleteReview, useSaveReview } from './api.ts';

interface SelectedPhoto {
  source: string | File;
  thumb: string;
  large: string;
}

const selectPublished = (p: Photo): SelectedPhoto => ({
  source: p.id,
  thumb: p.thumb,
  large: p.large,
});

export function ReviewDialog({ booking, onClose }: { booking: BookingOut; onClose: () => void }) {
  const { t, tr } = useI18n();
  const format = useFormat();
  const [score, setScore] = useState(booking.review?.score ?? 0);
  const [body, setBody] = useState(booking.review?.body ?? '');
  const [published, setPublished] = useState(booking.review?.photos ?? []);
  const [selection, setSelection] = useState<SelectedPhoto[] | null>(null);
  const photos = selection ?? published.map(selectPublished);
  const [editorError, setEditorError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const previews = useRef(new Set<string>());
  const removedUploads = useRef(new Set<string>());
  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);
  const { save, stagedId } = useSaveReview(booking, t('mine.review.saved'));
  const remove = useDeleteReview(t('mine.review.removed'));
  const busy = save.isPending || remove.isPending;
  const canSave = score > 0 && photos.length <= MAX_REVIEW_PHOTOS && !busy;
  const onSaveError = (err: unknown) => {
    if (isApiError(err, 'INVALID_REFERENCE')) {
      setEditorError(t('mine.review.expiredPhotos'));
      return;
    }
    if (!isApiError(err, 'CONFLICT')) return;
    const existing = conflictingReview(err);
    const current = PublishedPhotos.safeParse(existing?.photos ?? err.data);
    if (!current.success) return;
    // Keep the server's order and our own removals. New local files may already have
    // been published if a previous save succeeded but its response was lost.
    const removed = published.filter((old) => !photos.some((p) => p.source === old.id));
    const kept = current.data.filter(
      (p) => !removedUploads.current.has(p.id) && !removed.some((old) => old.id === p.id),
    );
    const local = photos.filter(
      ({ source }) =>
        typeof source !== 'string' && !current.data.some((p) => p.id === stagedId(source)),
    );
    setPublished(current.data);
    if (selection) setSelection([...kept.map(selectPublished), ...local]);
    setEditorError(
      existing
        ? t('mine.review.alreadyPublished', { score: existing.score, body: existing.body })
        : t('mine.review.photosChanged', { max: MAX_REVIEW_PHOTOS }),
    );
  };
  const submit = () => {
    if (!canSave) return;
    setEditorError('');
    save.mutate(
      {
        review: {
          score,
          body: body.trim(),
          expectedPhotoIds: selection ? published.map((p) => p.id) : undefined,
        },
        photos: selection?.map((p) => p.source),
      },
      { onSuccess: onClose, onError: onSaveError },
    );
  };
  const addPhotos = (files: File[]) => {
    if (!files.length) return;
    if (files.length + photos.length > MAX_REVIEW_PHOTOS) {
      setEditorError(t('mine.review.tooManyPhotos', { max: MAX_REVIEW_PHOTOS }));
      return;
    }
    if (files.some((f) => !PhotoMediaType.safeParse(f.type).success)) {
      setEditorError(tr('errors.INVALID_IMAGE'));
      return;
    }
    const added = files.map((source) => {
      const thumb = URL.createObjectURL(source);
      previews.current.add(thumb);
      return { source, thumb, large: thumb };
    });
    setEditorError('');
    save.reset();
    setSelection([...photos, ...added]);
  };
  const removePhoto = (photo: SelectedPhoto) => {
    if (typeof photo.source !== 'string') {
      const id = stagedId(photo.source);
      if (id) removedUploads.current.add(id);
    }
    if (previews.current.delete(photo.thumb)) URL.revokeObjectURL(photo.thumb);
    const remaining = photos.filter((p) => p.thumb !== photo.thumb);
    if (remaining.length <= MAX_REVIEW_PHOTOS) setEditorError('');
    save.reset();
    setSelection(remaining);
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={t('mine.review.title')}
      description={`${booking.room.code} ${format.name(booking.room)} · ${format.shortDay(booking.day)} ${format.span(booking)}`}
      footer={
        <>
          {booking.review && !booking.review.hidden ? (
            <Button
              variant="quiet"
              className="mr-auto text-danger hover:text-danger"
              loading={remove.isPending}
              disabled={busy}
              onClick={() => remove.mutate(booking.id, { onSuccess: onClose })}
            >
              {t('mine.review.remove')}
            </Button>
          ) : null}
          <Button variant="quiet" disabled={busy} onClick={onClose}>
            {t('common.actions.cancel')}
          </Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={submit}>
            {t('common.actions.save')}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
          {booking.review?.hidden ? (
            <p className="text-sm text-warm-ink">{t('mine.review.hidden')}</p>
          ) : null}
          <div>
            <p className="mb-1.5 text-sm font-medium text-ink">{t('mine.review.score')}</p>
            <StarInput
              value={score}
              onChange={setScore}
              label={t('mine.review.score')}
              optionLabel={(n) => t('mine.review.scoreOption', { count: n })}
            />
          </div>
          <Field label={t('mine.review.body')} hint={t('mine.review.bodyHint')}>
            {(control) => (
              <Textarea
                {...control}
                rows={4}
                maxLength={1000}
                value={body}
                placeholder={t('mine.review.bodyPlaceholder')}
                onChange={(e) => setBody(e.target.value)}
              />
            )}
          </Field>
          <div>
            <p className="text-sm font-medium text-ink">{t('mine.review.photos')}</p>
            <p className="mt-1 text-xs text-muted">
              {t('mine.review.photoHint', { max: MAX_REVIEW_PHOTOS })}
            </p>
            <ReviewPhotos photos={photos} onRemove={removePhoto}>
              {photos.length < MAX_REVIEW_PHOTOS && (
                <Button
                  size="sm"
                  icon={<ImagePlus className="size-4" aria-hidden />}
                  onClick={() => input.current?.click()}
                >
                  {t('mine.review.addPhotos')}
                </Button>
              )}
            </ReviewPhotos>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              accept={PhotoMediaType.options.join(',')}
              aria-label={t('mine.review.addPhotos')}
              onChange={(e) => {
                addPhotos(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          </div>
          {editorError || save.isError ? (
            <p role="alert" className="text-sm whitespace-pre-wrap wrap-anywhere text-danger">
              {editorError || errorMessage(save.error)}
            </p>
          ) : null}
        </fieldset>
      </form>
    </Modal>
  );
}
