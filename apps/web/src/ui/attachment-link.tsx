import type { BookingAttachment } from '@rooms/shared/contracts';
import { Paperclip } from 'lucide-react';
import { useFormat } from '../i18n/format.ts';
import { useI18n } from '../i18n/index.ts';

/** The submission's attachment; the server always sends it as a download. */
export function AttachmentLink({ attachment }: { attachment: BookingAttachment }) {
  const { t } = useI18n();
  const format = useFormat();
  const size = format.fileSize(attachment.bytes);
  return (
    <a
      href={attachment.url}
      download={attachment.name}
      aria-label={t('common.attachment.download', { name: attachment.name, size })}
      className="mt-1 inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-brand hover:underline focus-visible:outline-2 focus-visible:outline-focus"
    >
      <Paperclip className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{attachment.name}</span>
      <span className="shrink-0 text-muted tabular-nums">{size}</span>
    </a>
  );
}
