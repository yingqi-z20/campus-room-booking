import type { Photo } from '@rooms/shared/contracts';
import { X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n/index.ts';
import { PhotoViewer } from './photo-viewer.tsx';

export function ReviewPhotos<T extends Pick<Photo, 'thumb' | 'large'>>({
  photos,
  onRemove,
  children,
}: {
  photos: readonly T[];
  onRemove?: (photo: T) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (!photos.length && !children) return null;
  const title = t('mine.review.photos');
  const alt = (i: number) => t('mine.review.photoAlt', { index: i + 1, count: photos.length });
  return (
    <>
      <ul aria-label={title} className="mt-2 flex flex-wrap items-center gap-2">
        {photos.map((photo, i) => (
          <li key={photo.thumb} className="relative">
            <button
              type="button"
              aria-label={t('rooms.room.enlargeLabel', { photo: alt(i) })}
              className="block h-14 w-[4.5rem] overflow-hidden rounded-md border border-line bg-pale focus-visible:outline-2 focus-visible:outline-focus sm:h-16 sm:w-20"
              onClick={(event) => {
                opener.current = event.currentTarget;
                setIndex(i);
                setOpen(true);
              }}
            >
              <img src={photo.thumb} alt="" loading="lazy" className="size-full object-cover" />
            </button>
            {onRemove ? (
              <button
                type="button"
                className="absolute -top-1 -right-1 inline-flex size-6 items-center justify-center rounded-full border border-line bg-surface text-ink shadow-sm focus-visible:outline-2 focus-visible:outline-focus"
                aria-label={t('mine.review.removePhoto', { index: i + 1 })}
                onClick={() => onRemove(photo)}
              >
                <X className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </li>
        ))}
        {children ? <li>{children}</li> : null}
      </ul>
      {open && photos.length > 0 ? (
        <PhotoViewer
          open={open}
          onOpenChange={setOpen}
          returnFocusRef={opener}
          photos={photos}
          index={index}
          onIndex={setIndex}
          title={title}
          alt={alt}
        />
      ) : null}
    </>
  );
}
