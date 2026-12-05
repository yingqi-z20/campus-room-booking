import type { RoomContact, RoomPhoto } from '@rooms/shared/contracts';
import { ChevronLeft, ChevronRight, Mail, Maximize2, Phone } from 'lucide-react';
import { useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, cn } from '../../ui/button.tsx';
import { Modal } from '../../ui/dialog.tsx';

/**
 * The cover and further photos of a room: one large, the others as thumbnails below. The
 * large one opens a viewer that steps through all of them.
 */
export function RoomPhotos({ photos, name }: { photos: readonly RoomPhoto[]; name: string }) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const count = photos.length;
  const current = photos[Math.min(index, count - 1)];
  if (!current) return null;
  const alt = (i: number) =>
    count > 1
      ? t('rooms.room.photoAltOf', { name, index: i + 1, count })
      : t('rooms.card.photoAlt', { name });
  return (
    <section aria-label={t('rooms.room.photos')} className="flex min-w-0 flex-col gap-2">
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="group relative aspect-[4/3] overflow-hidden rounded-xl border border-line bg-pale focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        aria-label={t('rooms.room.enlargeLabel', { photo: alt(index) })}
      >
        <img src={current.large} alt="" className="size-full object-cover" />
        <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md border border-line bg-surface/90 px-2 py-1 text-xs text-ink shadow-sm">
          <Maximize2 className="size-3.5" aria-hidden />
          {count > 1
            ? t('rooms.room.photoOf', { index: index + 1, count })
            : t('rooms.room.enlarge')}
        </span>
      </button>
      {count > 1 ? (
        <ul className="grid grid-cols-5 gap-2 sm:grid-cols-9 lg:grid-cols-5">
          {photos.map((photo, i) => (
            <li key={photo.id}>
              <button
                type="button"
                aria-pressed={i === index}
                aria-label={t('rooms.room.showPhoto', { index: i + 1 })}
                onClick={() => setIndex(i)}
                className={cn(
                  'block aspect-[4/3] w-full overflow-hidden rounded-md border-2 bg-pale focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                  i === index ? 'border-brand' : 'border-transparent hover:border-line-strong',
                )}
              >
                <img src={photo.thumb} alt="" loading="lazy" className="size-full object-cover" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <PhotoViewer
        open={open}
        onOpenChange={setOpen}
        photos={photos}
        index={index}
        onIndex={setIndex}
        title={name}
        alt={alt}
      />
    </section>
  );
}

function PhotoViewer({
  open,
  onOpenChange,
  photos,
  index,
  onIndex,
  title,
  alt,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  photos: readonly RoomPhoto[];
  index: number;
  onIndex: Dispatch<SetStateAction<number>>;
  title: string;
  alt: (index: number) => string;
}) {
  const { t } = useI18n();
  const count = photos.length;
  const current = photos[index];
  const step = (by: number) => onIndex((i) => (i + by + count) % count);
  // Arrow keys step through the photos wherever focus is in the viewer.
  const onKeyDown = (e: KeyboardEvent) => {
    if (count < 2) return;
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      onKeyDown={onKeyDown}
      title={title}
      description={count > 1 ? t('rooms.room.photoOf', { index: index + 1, count }) : undefined}
      footer={
        count > 1 ? (
          <>
            <Button icon={<ChevronLeft className="size-4" aria-hidden />} onClick={() => step(-1)}>
              {t('rooms.room.previous')}
            </Button>
            <Button onClick={() => step(1)}>
              {t('rooms.room.next')}
              <ChevronRight className="size-4" aria-hidden />
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="flex justify-center">
        {current ? (
          <img
            src={current.large}
            alt={alt(index)}
            className="max-h-[min(70dvh,720px)] w-auto max-w-full rounded-lg bg-pale object-contain"
          />
        ) : null}
      </div>
    </Modal>
  );
}

/** Whom to ask about a room, with links to call or write. */
export function RoomContacts({ contacts }: { contacts: readonly RoomContact[] }) {
  const { t } = useI18n();
  if (contacts.length === 0) return null;
  return (
    <section className="mt-5 border-t border-line pt-4">
      <h2 className="text-sm font-semibold text-ink">{t('rooms.room.contacts')}</h2>
      <p className="mt-0.5 text-xs text-muted">{t('rooms.room.contactsHint')}</p>
      <ul className="mt-3 grid gap-3 sm:grid-cols-2">
        {contacts.map((c) => (
          <li key={c.id} className="min-w-0 rounded-lg border border-line px-3 py-2.5">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-ink">{c.name}</span>
              <Badge tone="muted">
                {c.role === 'manager'
                  ? t('rooms.room.contactManager')
                  : t('rooms.room.contactDepartment')}
              </Badge>
            </p>
            {c.phone || c.email ? (
              <ul className="mt-1.5 flex flex-col gap-1 text-sm">
                {c.phone ? (
                  <li>
                    <a
                      href={`tel:${c.phone.replace(/[^\d+]/g, '')}`}
                      aria-label={t('rooms.room.call', { phone: c.phone })}
                      className="inline-flex items-center gap-1.5 text-brand tabular-nums hover:underline"
                    >
                      <Phone className="size-3.5 shrink-0" aria-hidden />
                      {c.phone}
                    </a>
                  </li>
                ) : null}
                {c.email ? (
                  <li className="min-w-0">
                    <a
                      href={`mailto:${c.email}`}
                      aria-label={t('rooms.room.mail', { email: c.email })}
                      className="inline-flex max-w-full items-center gap-1.5 text-brand hover:underline"
                    >
                      <Mail className="size-3.5 shrink-0" aria-hidden />
                      <span className="truncate">{c.email}</span>
                    </a>
                  </li>
                ) : null}
              </ul>
            ) : (
              <p className="mt-1.5 text-sm text-muted">{t('rooms.room.noContact')}</p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
