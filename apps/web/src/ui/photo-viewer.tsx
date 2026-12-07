import type { Photo } from '@rooms/shared/contracts';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { KeyboardEvent, RefObject } from 'react';
import { useI18n } from '../i18n/index.ts';
import { Button } from './button.tsx';
import { Modal } from './dialog.tsx';

export function PhotoViewer({
  open,
  onOpenChange,
  returnFocusRef,
  photos,
  index,
  onIndex,
  title,
  alt,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  photos: readonly Pick<Photo, 'large'>[];
  index: number;
  onIndex: (index: number) => void;
  title: string;
  alt: (index: number) => string;
}) {
  const { t } = useI18n();
  const count = photos.length;
  const active = Math.min(index, count - 1);
  const current = photos[active];
  const step = (by: number) => onIndex((active + by + count) % count);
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
      returnFocusRef={returnFocusRef}
      size="xl"
      onKeyDown={onKeyDown}
      title={title}
      description={count > 1 ? t('rooms.room.photoOf', { index: active + 1, count }) : undefined}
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
            alt={alt(active)}
            className="max-h-[min(70dvh,720px)] w-auto max-w-full rounded-lg bg-pale object-contain"
          />
        ) : null}
      </div>
    </Modal>
  );
}
