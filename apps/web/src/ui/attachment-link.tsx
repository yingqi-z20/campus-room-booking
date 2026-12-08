import type { BookingAttachment } from '@rooms/shared/contracts';
import { LoaderCircle, Paperclip } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { toast } from 'sonner';
import { useFormat } from '../i18n/format.ts';
import { useI18n } from '../i18n/index.ts';
import { api, isApiError } from '../lib/api.ts';
import { saveDownload } from '../lib/download.ts';
import { errorMessage } from '../lib/errors.ts';
import { onTabStateReset } from '../lib/tab-state.ts';

/** The submission's attachment; the server always sends it as a download. */
export function AttachmentLink({ attachment }: { attachment: BookingAttachment }) {
  const { t } = useI18n();
  const format = useFormat();
  const size = format.fileSize(attachment.bytes);
  const [downloading, setDownloading] = useState(false);

  const download = async (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (downloading) return;
    setDownloading(true);
    const controller = new AbortController();
    const unsubscribe = onTabStateReset(() => controller.abort());
    try {
      const file = await api.download(event.currentTarget.href, controller.signal);
      if (!controller.signal.aborted) saveDownload(file, attachment.name);
    } catch (err) {
      if (!controller.signal.aborted) {
        toast.error(
          isApiError(err, 'NOT_FOUND') ? t('common.attachment.unavailable') : errorMessage(err),
        );
      }
    } finally {
      unsubscribe();
      setDownloading(false);
    }
  };

  return (
    <a
      href={attachment.url}
      download={attachment.name}
      onClick={download}
      aria-busy={downloading || undefined}
      aria-label={t('common.attachment.download', { name: attachment.name, size })}
      className="mt-1 inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-brand hover:underline focus-visible:outline-2 focus-visible:outline-focus"
    >
      {downloading ? (
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
      ) : (
        <Paperclip className="size-3.5 shrink-0" aria-hidden />
      )}
      <span className="min-w-0 truncate">{attachment.name}</span>
      <span className="shrink-0 text-muted tabular-nums">{size}</span>
    </a>
  );
}
