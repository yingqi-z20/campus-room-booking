import { candidateKey, compareStrings, parseClock, clock } from '@rooms/shared';
import type { BatchResult, PreviewResponse, PreviewRow } from '@rooms/shared/contracts';
import { LayoutGrid, Paperclip, Pencil, Trash2, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { useSite } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, IconButton, LinkButton } from '../../ui/button.tsx';
import { ConfirmDialog, Modal } from '../../ui/dialog.tsx';
import { Checkbox, Field, Input, RowCheckbox, Segmented } from '../../ui/field.tsx';
import { Card, EmptyState, Notice, PageHeader } from '../../ui/layout.tsx';
import { Table, Td, Th } from '../../ui/table.tsx';
import { AddSessions } from './add-sessions.tsx';
import { stageAttachment, usePreview, useSubmitBooking } from './api.ts';
import {
  cancelDraftUpload,
  clearCart,
  clearDraft,
  removeFromCart,
  retimeRow,
  setDraftAttachment,
  updateDraft,
  useCart,
  useCartDraft,
  type CartRow,
} from './cart.ts';

/** What "My bookings" shows after a submission. */
export interface SubmittedState {
  submitted?: BatchResult;
}

/** The preview a set of rows and a head count produced. */
interface Checked {
  basis: string;
  result: PreviewResponse;
}

const basisOf = (rows: readonly CartRow[], attendees: number) =>
  `${attendees}#${rows.map(candidateKey).join(',')}`;

const isPreview = (data: unknown): data is PreviewResponse =>
  typeof data === 'object' && data !== null && Array.isArray((data as PreviewResponse).rows);

/** A fresh idempotency key: 32 hex digits (works without a secure context, unlike randomUUID). */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

export function ComposePage() {
  const { t } = useI18n();
  useTitle(t('booking.page.title'));
  return (
    <>
      <PageHeader
        title={t('booking.page.title')}
        description={t('booking.page.description')}
        actions={
          <LinkButton to="/" icon={<LayoutGrid className="size-4" aria-hidden />}>
            {t('booking.page.browse')}
          </LinkButton>
        }
      />
      <div className="flex flex-col gap-5">
        <AddSessions />
        <Checkout />
      </div>
    </>
  );
}

function Checkout() {
  const { t } = useI18n();
  const format = useFormat();
  const navigate = useNavigate();
  const site = useSite();
  const cart = useCart();
  const preview = usePreview();
  const submit = useSubmitBooking();
  const draft = useCartDraft();
  const uploading = draft.pendingUpload !== null;
  const needsChoice = draft.attachmentNeedsChoice && !uploading;
  const fileInput = useRef<HTMLInputElement>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [onlyAvailable, setOnlyAvailable] = useState(false);
  const [staleNotice, setStaleNotice] = useState(false);
  const [attempt, setAttempt] = useState<{ key: string; content: string } | null>(null);
  const [discarding, setDiscarding] = useState(false);

  const attendees = Number(draft.attendees);
  const attendeesOk = Number.isInteger(attendees) && attendees >= 1 && attendees <= 100_000;
  const basis = basisOf(cart.rows, attendees);
  const fresh = checked !== null && checked.basis === basis;
  const summary = fresh ? checked.result.summary : null;
  const available = summary ? summary.total - summary.blocked : 0;
  const skipping = summary !== null && summary.blocked > 0 && onlyAvailable;

  const maxSize = format.fileSize(site.uploadMaxBytes);
  const attachmentIssue = draft.attachmentError ?? 'attachmentIncomplete';
  const attachmentMessage =
    typeof attachmentIssue === 'string'
      ? t(`booking.form.${attachmentIssue}`, { size: maxSize })
      : errorMessage(attachmentIssue.cause, format);
  const pickAttachment = (file: File | undefined) => {
    if (!file) return;
    if (file.size === 0) {
      updateDraft({
        attachmentNeedsChoice: true,
        attachmentError: 'attachmentEmpty',
      });
    } else if (file.size > site.uploadMaxBytes) {
      updateDraft({
        attachmentNeedsChoice: true,
        attachmentError: 'attachmentTooLarge',
      });
    } else {
      void stageAttachment(file);
    }
  };

  let why: string | null = null;
  if (cart.rows.length === 0) why = t('booking.submit.whyEmpty');
  else if (!attendeesOk) why = t('booking.submit.whyAttendees');
  else if (!checked) why = t('booking.submit.whyPreview');
  else if (!fresh) why = t('booking.submit.whyStale');
  else if (!draft.purpose.trim()) why = t('booking.submit.whyPurpose');
  else if (uploading) why = t('booking.submit.whyUploading');
  else if (needsChoice) why = t('booking.submit.whyAttachment');
  else if (available === 0) why = t('booking.submit.whyNone');
  else if (summary && summary.blocked > 0 && !onlyAvailable) {
    why = t('booking.submit.whyBlocked', { count: summary.blocked });
  }

  const runPreview = () => {
    if (!attendeesOk || cart.rows.length === 0) return;
    const at = basis;
    preview.mutate(
      {
        rows: cart.rows.map(({ roomId, day, start, end }) => ({ roomId, day, start, end })),
        attendees,
      },
      {
        onSuccess: (result) => {
          setChecked({ basis: at, result });
          setStaleNotice(false);
        },
      },
    );
  };

  const runSubmit = () => {
    if (!checked || !fresh || why !== null) return;
    const purpose = draft.purpose.trim();
    const attachmentId = draft.attachment?.id;
    // The same content keeps its key, so a retry after a lost response replays the first result.
    const content = JSON.stringify([purpose, attendees, skipping, basis, attachmentId ?? null]);
    const key = attempt?.content === content ? attempt.key : newKey();
    setAttempt({ key, content });
    submit.mutate(
      {
        idempotencyKey: key,
        purpose,
        attendees,
        ...(attachmentId && { attachmentId }),
        onlyAvailable: skipping,
        rows: checked.result.rows.map(({ roomId, day, start, end, stamp }) => ({
          roomId,
          day,
          start,
          end,
          stamp,
        })),
      },
      {
        onSuccess: (result) => {
          clearCart();
          clearDraft();
          void navigate('/me/bookings', { state: { submitted: result } satisfies SubmittedState });
        },
        onError: (err) => {
          if (
            (isApiError(err, 'STALE_PREVIEW') || isApiError(err, 'CONFLICTS_UNRESOLVED')) &&
            isPreview(err.data)
          ) {
            setChecked({ basis, result: err.data });
            setStaleNotice(true);
          } else if (isApiError(err, 'ATTACHMENT_EXPIRED')) {
            updateDraft({
              attachment: null,
              attachmentNeedsChoice: true,
              attachmentError: { cause: err },
            });
          } else {
            toast.error(errorMessage(err, format));
          }
        },
      },
    );
  };

  return (
    <>
      <BookingList checked={checked} fresh={fresh} />

      <Card title={t('booking.form.title')}>
        <div className="grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
          <Field
            label={t('booking.form.attendees')}
            required
            error={
              draft.attendees !== '' && !attendeesOk
                ? t('booking.form.attendeesInvalid')
                : undefined
            }
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                inputMode="numeric"
                min={1}
                max={100_000}
                value={draft.attendees}
                onChange={(e) => updateDraft({ attendees: e.target.value })}
              />
            )}
          </Field>
          <Field label={t('booking.form.purpose')} required hint={t('booking.form.purposeHint')}>
            {(control) => (
              <Input
                {...control}
                value={draft.purpose}
                maxLength={200}
                placeholder={t('booking.form.purposePlaceholder')}
                onChange={(e) => updateDraft({ purpose: e.target.value })}
              />
            )}
          </Field>
          <Field
            className="sm:col-span-2"
            label={t('booking.form.attachment')}
            hint={t('booking.form.attachmentHint', { size: maxSize })}
            error={needsChoice ? attachmentMessage : undefined}
          >
            {(control) => (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {draft.attachment ? (
                  <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-line bg-pale py-0.5 pr-0.5 pl-2 text-sm text-ink">
                    <Paperclip className="size-4 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 truncate">{draft.attachment.name}</span>
                    <span className="shrink-0 text-xs text-muted tabular-nums">
                      {format.fileSize(draft.attachment.bytes)}
                    </span>
                    <IconButton
                      label={t('booking.form.attachmentRemove', { name: draft.attachment.name })}
                      icon={<X className="size-4" aria-hidden />}
                      disabled={uploading || submit.isPending}
                      onClick={() => setDraftAttachment(null)}
                    />
                  </span>
                ) : null}
                <Button
                  aria-describedby={control['aria-describedby']}
                  size="sm"
                  icon={<Paperclip className="size-4" aria-hidden />}
                  loading={uploading}
                  disabled={uploading || submit.isPending}
                  onClick={() => fileInput.current?.click()}
                >
                  {draft.attachment
                    ? t('booking.form.attachmentReplace')
                    : t('booking.form.attachmentChoose')}
                </Button>
                {uploading ? (
                  <Button size="sm" onClick={cancelDraftUpload}>
                    {t('booking.form.attachmentCancel')}
                  </Button>
                ) : null}
                {needsChoice ? (
                  <Button size="sm" onClick={() => setDraftAttachment(draft.attachment)}>
                    {draft.attachment
                      ? t('booking.form.attachmentKeep')
                      : t('booking.form.attachmentSkip')}
                  </Button>
                ) : null}
                {/* The label names the input, so the button keeps its own name. */}
                <input
                  ref={fileInput}
                  id={control.id}
                  type="file"
                  hidden
                  tabIndex={-1}
                  disabled={uploading || submit.isPending}
                  onChange={(e) => {
                    pickAttachment(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </div>
            )}
          </Field>
        </div>

        <div className="mt-5 flex flex-col gap-3 border-t border-line pt-4">
          {staleNotice && fresh ? (
            <Notice tone="warm">{t('booking.submit.staleNotice')}</Notice>
          ) : null}
          {summary ? (
            <p className="text-sm text-ink" aria-live="polite">
              {t('booking.submit.summary', summary)}
            </p>
          ) : null}
          {summary && summary.blocked > 0 && available > 0 ? (
            <Checkbox
              checked={onlyAvailable}
              onChange={setOnlyAvailable}
              label={t('booking.submit.onlyAvailable', { ok: available, blocked: summary.blocked })}
            />
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={fresh ? 'secondary' : 'primary'}
              loading={preview.isPending}
              disabled={cart.rows.length === 0 || !attendeesOk || preview.isPending}
              onClick={runPreview}
            >
              {checked ? t('booking.submit.previewAgain') : t('booking.submit.preview')}
            </Button>
            <Button
              variant={fresh ? 'primary' : 'secondary'}
              loading={submit.isPending}
              disabled={why !== null || submit.isPending}
              onClick={runSubmit}
            >
              {t('booking.submit.submit')}
            </Button>
            <Button
              variant="quiet"
              className="sm:ml-auto"
              disabled={
                cart.rows.length === 0 &&
                !draft.purpose &&
                !draft.attendees &&
                !draft.attachment &&
                !draft.attachmentNeedsChoice
              }
              onClick={() => setDiscarding(true)}
            >
              {t('booking.submit.discard')}
            </Button>
          </div>
          <p className="text-sm text-muted" aria-live="polite">
            {why}
          </p>
        </div>
      </Card>

      <ConfirmDialog
        open={discarding}
        onOpenChange={setDiscarding}
        title={t('booking.submit.discardTitle')}
        description={t('booking.submit.discardBody', { count: cart.rows.length })}
        confirmLabel={t('booking.submit.discard')}
        variant="danger"
        onConfirm={() => {
          clearCart();
          clearDraft();
          setChecked(null);
          setOnlyAvailable(false);
          setStaleNotice(false);
        }}
      />
    </>
  );
}

function BookingList({ checked, fresh }: { checked: Checked | null; fresh: boolean }) {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState<'all' | 'blocked'>('all');
  const [editing, setEditing] = useState<CartRow | null>(null);

  const results = new Map((checked?.result.rows ?? []).map((r) => [candidateKey(r), r]));
  const codeOf = (row: CartRow) => cart.rooms[row.roomId]?.code ?? '';
  const rows = [...cart.rows].sort(
    (a, b) =>
      compareStrings(a.day, b.day) || a.start - b.start || compareStrings(codeOf(a), codeOf(b)),
  );
  const keys = new Set(rows.map(candidateKey));
  const chosen = [...selected].filter((k) => keys.has(k));
  const blockedKeys = fresh
    ? rows.map(candidateKey).filter((k) => results.get(k)?.class === 'blocked')
    : [];
  const showBlocked = filter === 'blocked' && blockedKeys.length > 0;
  const visible = showBlocked
    ? rows.filter((r) => results.get(candidateKey(r))?.class === 'blocked')
    : rows;
  const allChosen = visible.length > 0 && visible.every((r) => selected.has(candidateKey(r)));
  const someChosen = visible.some((r) => selected.has(candidateKey(r)));

  const toggle = (key: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(key);
    else next.delete(key);
    setSelected(next);
  };
  const toggleAll = (on: boolean) => {
    const next = new Set(selected);
    for (const r of visible) {
      if (on) next.add(candidateKey(r));
      else next.delete(candidateKey(r));
    }
    setSelected(next);
  };

  const allState = allChosen ? true : someChosen ? ('indeterminate' as const) : false;
  const roomName = (row: CartRow) => {
    const room = cart.rooms[row.roomId];
    return room ? (
      <>
        <span className="mr-1.5 font-mono text-xs text-muted">{room.code}</span>
        {format.name(room)}
      </>
    ) : (
      <span className="text-muted">{t('booking.list.unknownRoom')}</span>
    );
  };
  const pick = (row: CartRow, key: string) => {
    const room = cart.rooms[row.roomId];
    return (
      <RowCheckbox
        checked={selected.has(key)}
        onChange={(on) => toggle(key, on)}
        label={t('booking.list.selectRow', {
          room: room ? `${room.code} ${format.name(room)}` : t('booking.list.unknownRoom'),
          day: format.shortDay(row.day),
          span: format.span(row),
        })}
      />
    );
  };
  const rowActions = (row: CartRow, key: string) => (
    <>
      <IconButton
        label={t('booking.list.edit')}
        icon={<Pencil className="size-4" aria-hidden />}
        onClick={() => setEditing(row)}
      />
      <IconButton
        label={t('booking.list.remove')}
        icon={<X className="size-4" aria-hidden />}
        onClick={() => removeFromCart([key])}
      />
    </>
  );

  return (
    <Card
      title={
        <>
          {t('booking.list.title')}
          {rows.length > 0 ? (
            <span className="ml-2 text-sm font-normal text-muted">
              {t('common.units.sessions', { count: rows.length })}
            </span>
          ) : null}
        </>
      }
      actions={
        rows.length > 0 ? (
          <>
            {blockedKeys.length > 0 ? (
              <Segmented
                size="sm"
                label={t('booking.list.title')}
                value={filter}
                onChange={setFilter}
                options={[
                  { value: 'all', label: t('booking.list.filterAll') },
                  {
                    value: 'blocked',
                    label: `${t('booking.list.filterBlocked')} ${blockedKeys.length}`,
                  },
                ]}
              />
            ) : null}
            {chosen.length > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<Trash2 className="size-4" aria-hidden />}
                onClick={() => {
                  removeFromCart(chosen);
                  setSelected(new Set());
                }}
              >
                {t('booking.list.removeSelected', { count: chosen.length })}
              </Button>
            ) : blockedKeys.length > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<Trash2 className="size-4" aria-hidden />}
                onClick={() => {
                  removeFromCart(blockedKeys);
                  setFilter('all');
                }}
              >
                {t('booking.list.removeBlocked', { count: blockedKeys.length })}
              </Button>
            ) : null}
          </>
        ) : null
      }
      padded={rows.length === 0}
    >
      {rows.length === 0 ? (
        <EmptyState
          title={t('booking.list.empty')}
          description={t('booking.list.emptyHint')}
          className="py-6"
        />
      ) : (
        <>
          {checked && !fresh ? (
            <div
              className="border-b border-line px-4 py-2.5 text-sm text-warm-ink sm:px-5"
              role="status"
            >
              {t('booking.list.stale')}
            </div>
          ) : null}
          <Table className="max-h-[32rem] max-sm:hidden">
            <thead className="sticky top-0 z-10 bg-surface">
              <tr>
                <Th className="w-10">
                  <Checkbox
                    checked={allState}
                    onChange={toggleAll}
                    label={<span className="sr-only">{t('booking.list.selectAll')}</span>}
                  />
                </Th>
                <Th>{t('booking.list.room')}</Th>
                <Th>{t('booking.list.day')}</Th>
                <Th>{t('booking.list.span')}</Th>
                <Th>{t('booking.list.result')}</Th>
                <Th className="w-20 text-right">
                  <span className="sr-only">{t('booking.list.actions')}</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => {
                const key = candidateKey(row);
                return (
                  <tr key={key} className="border-t border-line align-top">
                    <Td>{pick(row, key)}</Td>
                    <Td className="min-w-40">{roomName(row)}</Td>
                    <Td className="whitespace-nowrap">{format.shortDay(row.day)}</Td>
                    <Td className="whitespace-nowrap tabular-nums">{format.span(row)}</Td>
                    <Td className="min-w-52">
                      <RowResult result={results.get(key)} fresh={fresh} />
                    </Td>
                    <Td className="text-right whitespace-nowrap">{rowActions(row, key)}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          {/* Phones: one block per session instead of a table that scrolls sideways. */}
          <div className="sm:hidden">
            <div className="border-b border-line bg-paper px-4 py-2">
              <Checkbox
                checked={allState}
                onChange={toggleAll}
                label={<span className="text-xs text-muted">{t('booking.list.selectAll')}</span>}
              />
            </div>
            <ul className="max-h-[32rem] overflow-y-auto">
              {visible.map((row) => {
                const key = candidateKey(row);
                return (
                  <li
                    key={key}
                    className="flex items-start gap-3 border-b border-line px-4 py-3 last:border-b-0"
                  >
                    <div className="pt-0.5">{pick(row, key)}</div>
                    <div className="min-w-0 flex-1 text-sm">
                      <p className="text-ink">{roomName(row)}</p>
                      <p className="mt-0.5 text-muted tabular-nums">
                        {format.shortDay(row.day)} · {format.span(row)}
                      </p>
                      <div className="mt-1.5">
                        <RowResult result={results.get(key)} fresh={fresh} />
                      </div>
                    </div>
                    <div className="-mt-1 -mr-2 flex shrink-0">{rowActions(row, key)}</div>
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      )}
      {editing ? <RetimeDialog row={editing} onClose={() => setEditing(null)} /> : null}
    </Card>
  );
}

function RowResult({ result, fresh }: { result: PreviewRow | undefined; fresh: boolean }) {
  const { t, tr, locale } = useI18n();
  const format = useFormat();
  if (!result) return <Badge tone="muted">{t('booking.list.unchecked')}</Badge>;
  const sep = locale === 'en' ? '; ' : '；';
  const reasons = (list: PreviewRow['reasons']) =>
    list.map((r) => tr(`reasons.${r.code}`, format.params(r.params))).join(sep);
  return (
    <div className={fresh ? undefined : 'opacity-60'}>
      {result.class === 'blocked' ? (
        <>
          <Badge tone="danger">{t('booking.list.blocked')}</Badge>
          <p className="mt-1 text-xs leading-relaxed text-danger">{reasons(result.reasons)}</p>
        </>
      ) : result.class === 'auto' ? (
        <Badge tone="brand">{t('booking.list.auto')}</Badge>
      ) : result.competing > 0 ? (
        <Badge tone="warm">{t('booking.list.competing', { count: result.competing })}</Badge>
      ) : (
        <Badge tone="info">{t('booking.list.pending')}</Badge>
      )}
      {result.bypassed.length > 0 ? (
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {t('booking.list.bypassed', { reasons: reasons(result.bypassed) })}
        </p>
      ) : null}
    </div>
  );
}

function RetimeDialog({ row, onClose }: { row: CartRow; onClose: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const [start, setStart] = useState(clock(row.start));
  const [end, setEnd] = useState(clock(row.end));
  const s = parseClock(start);
  const e = parseClock(end);
  const valid = Number.isFinite(s) && Number.isFinite(e) && s < e;
  const room = cart.rooms[row.roomId];
  const save = () => {
    if (!valid) return;
    retimeRow(candidateKey(row), { start: s, end: e });
    onClose();
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="sm"
      title={t('booking.list.editTitle')}
      description={[room ? `${room.code} ${format.name(room)}` : null, format.shortDay(row.day)]
        .filter(Boolean)
        .join(' · ')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('common.actions.cancel')}
          </Button>
          <Button variant="primary" disabled={!valid} onClick={save}>
            {t('common.actions.save')}
          </Button>
        </>
      }
    >
      <form
        className="grid grid-cols-2 gap-3"
        onSubmit={(ev) => {
          ev.preventDefault();
          save();
        }}
      >
        <Field label={t('booking.list.start')}>
          {(control) => (
            <Input
              {...control}
              type="time"
              step={300}
              value={start}
              onChange={(ev) => setStart(ev.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('booking.list.end')}
          error={start && end && !valid ? t('booking.list.editInvalid') : undefined}
        >
          {(control) => (
            <Input
              {...control}
              type="time"
              step={300}
              value={end}
              onChange={(ev) => setEnd(ev.target.value)}
            />
          )}
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
