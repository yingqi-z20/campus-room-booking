import { AlertDialog, Dialog } from 'radix-ui';
import { X } from 'lucide-react';
import { useState, type KeyboardEventHandler, type ReactNode, type RefObject } from 'react';
import { useI18n } from '../i18n/index.ts';
import { Button, cn, type Variant } from './button.tsx';
import { Field, Textarea } from './field.tsx';

const OVERLAY =
  'fixed inset-0 z-40 bg-scrim data-[state=open]:animate-in data-[state=open]:fade-in';
const PANEL =
  'fixed top-1/2 left-1/2 z-50 flex max-h-[min(90dvh,860px)] w-[calc(100vw-1.5rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl bg-surface shadow-xl focus:outline-none';

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  size = 'md',
  onKeyDown,
  returnFocusRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  /** Keys pressed anywhere in the dialog, e.g. to step through photos. */
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useI18n();
  const width = { sm: 'max-w-sm', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' }[size];
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={OVERLAY} />
        <Dialog.Content
          className={cn(PANEL, width)}
          onKeyDown={onKeyDown}
          onCloseAutoFocus={(event) => {
            const opener = returnFocusRef?.current;
            if (opener?.isConnected) {
              event.preventDefault();
              opener.focus({ preventScroll: true });
            }
          }}
          {...(description ? {} : { 'aria-describedby': undefined })}
        >
          <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
            <div className="min-w-0">
              <Dialog.Title className="text-base font-semibold text-ink">{title}</Dialog.Title>
              {description ? (
                <Dialog.Description className="mt-1 text-sm leading-relaxed text-muted">
                  {description}
                </Dialog.Description>
              ) : null}
            </div>
            <Dialog.Close
              className="-mt-1 -mr-2 rounded-md p-1.5 text-muted hover:bg-pale hover:text-ink"
              aria-label={t('common.actions.close')}
            >
              <X className="size-4" />
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer ? (
            <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">
              {footer}
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Asks before an action. With `reason`, the user must (or may) write a note that is sent
 * with the action; `onConfirm` receives it. The dialog stays open while the action runs.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  variant = 'primary',
  reason,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: string;
  variant?: Variant;
  reason?: { label: string; required: boolean; placeholder?: string; maxLength?: number };
  onConfirm: (note: string) => Promise<unknown> | void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = reason?.required === true && note.trim() === '';
  const close = (next: boolean) => {
    if (busy) return;
    if (!next) setNote('');
    onOpenChange(next);
  };
  const run = async () => {
    setBusy(true);
    try {
      await onConfirm(note.trim());
      setNote('');
      onOpenChange(false);
    } catch {
      // The caller reports the failure; keep the dialog open to retry or cancel.
    } finally {
      setBusy(false);
    }
  };
  return (
    <AlertDialog.Root open={open} onOpenChange={close}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={OVERLAY} />
        <AlertDialog.Content className={cn(PANEL, 'max-w-md')}>
          <div className="px-5 pt-5">
            <AlertDialog.Title className="text-base font-semibold text-ink">
              {title}
            </AlertDialog.Title>
            {description ? (
              <AlertDialog.Description className="mt-2 text-sm leading-relaxed text-muted">
                {description}
              </AlertDialog.Description>
            ) : (
              <AlertDialog.Description className="sr-only">{title}</AlertDialog.Description>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {children}
            {reason ? (
              <Field label={reason.label} required={reason.required}>
                {(control) => (
                  <Textarea
                    {...control}
                    value={note}
                    maxLength={reason.maxLength ?? 500}
                    placeholder={reason.placeholder}
                    onChange={(e) => setNote(e.target.value)}
                  />
                )}
              </Field>
            ) : null}
          </div>
          <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">
            <AlertDialog.Cancel asChild>
              <Button disabled={busy}>{t('common.actions.cancel')}</Button>
            </AlertDialog.Cancel>
            <Button variant={variant} loading={busy} disabled={blocked} onClick={() => void run()}>
              {confirmLabel}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
