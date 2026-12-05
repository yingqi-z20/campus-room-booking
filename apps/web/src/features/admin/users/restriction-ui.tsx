import type { Person, Restriction } from '@rooms/shared/contracts';
import { X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { errorMessage } from '../../../lib/errors.ts';
import { Badge } from '../../../ui/badge.tsx';
import { Button } from '../../../ui/button.tsx';
import { ConfirmDialog, Modal } from '../../../ui/dialog.tsx';
import { Field, Input, Textarea } from '../../../ui/field.tsx';
import { focusFirstInvalid } from '../rooms/room-form.tsx';
import { UserCombobox } from '../user-combobox.tsx';
import { useLiftRestriction, useRestrict } from './api.ts';

const MAX_NOTE = 500;

/** One restriction: its state, period and reason, and who set or lifted it. */
export function RestrictionItem({
  restriction: r,
  showPerson,
  onLift,
}: {
  restriction: Restriction;
  showPerson: boolean;
  /** Offered while the restriction is in force. */
  onLift?: (r: Restriction) => void;
}) {
  const { t, tr } = useI18n();
  const format = useFormat();
  const state = r.lifted ? 'lifted' : r.active ? 'active' : 'ended';
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4 sm:px-5">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {showPerson ? (
            <>
              <Link
                to={`/admin/users/${r.user.id}`}
                className="font-medium text-ink hover:text-brand hover:underline"
              >
                {r.user.name}
              </Link>
              <span className="font-mono text-xs text-muted">{r.user.username}</span>
            </>
          ) : null}
          <Badge tone={state === 'active' ? 'warm' : 'muted'}>
            {state === 'active'
              ? t('restrictions.stateActive')
              : state === 'lifted'
                ? t('restrictions.stateLifted')
                : t('restrictions.stateEnded')}
          </Badge>
          <span className="text-sm text-ink">{tr(`restrictionReasons.${r.source}`)}</span>
        </p>
        <p className="mt-1 text-sm text-muted">
          {t('restrictions.period', {
            from: format.instant(r.startsAt),
            until: format.instant(r.endsAt),
          })}
        </p>
        {r.note ? (
          <p className="mt-1 text-sm break-words whitespace-pre-line text-ink">{r.note}</p>
        ) : null}
        <p className="mt-1 text-xs text-muted">
          {r.createdBy
            ? t('restrictions.setBy', { name: r.createdBy.name })
            : t('restrictions.setAuto')}
        </p>
        {r.lifted ? (
          <p className="mt-0.5 text-xs text-muted">
            {r.lifted.by
              ? t('restrictions.lifted', {
                  name: r.lifted.by.name,
                  time: format.instant(r.lifted.at),
                })
              : t('restrictions.liftedAuto', { time: format.instant(r.lifted.at) })}
            {/* A lift without a note came from a corrected no-show record. */}
            {` · ${r.lifted.note ?? tr('restrictionReasons.strike_voided')}`}
          </p>
        ) : null}
      </div>
      {onLift && r.active ? (
        <Button size="sm" className="self-start" onClick={() => onLift(r)}>
          {t('restrictions.lift')}
        </Button>
      ) : null}
    </li>
  );
}

/** Restricts a person from booking for some days; without `person`, one is chosen here. */
export function RestrictDialog({
  person: given,
  onClose,
}: {
  person?: Person;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const restrict = useRestrict();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const [person, setPerson] = useState<Person | null>(given ?? null);
  const [days, setDays] = useState('7');
  const [note, setNote] = useState('');
  const [tried, setTried] = useState(false);

  const count = /^\d+$/.test(days.trim()) ? Number(days.trim()) : NaN;
  const errors = {
    person: person ? undefined : t('common.form.required'),
    days:
      Number.isInteger(count) && count >= 1 && count <= 365
        ? undefined
        : t('restrictions.invalidDays'),
    note: note.trim() ? undefined : t('common.form.required'),
  };
  const shown: Partial<typeof errors> = tried ? errors : {};

  const submit = async () => {
    setTried(true);
    if (!person || errors.days || errors.note) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      await restrict.mutateAsync({ userId: person.id, days: count, note: note.trim() });
      toast.success(t('restrictions.restricted'));
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !restrict.isPending) onClose();
      }}
      title={t('restrictions.restrictTitle')}
      description={t('restrictions.restrictBody')}
      footer={
        <>
          <Button variant="ghost" disabled={restrict.isPending} onClick={onClose}>
            {t('common.actions.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="danger" loading={restrict.isPending}>
            {t('restrictions.create')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        ref={form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!restrict.isPending) void submit();
        }}
        className="flex flex-col gap-4"
      >
        <Field label={t('restrictions.person')} required error={shown.person}>
          {(control) =>
            person ? (
              <div
                id={control.id}
                className="flex h-10 min-w-0 items-center gap-2 rounded-lg border border-line-strong bg-surface pr-1 pl-3 text-sm"
              >
                <span className="min-w-0 flex-1 truncate">
                  {person.name}
                  <span className="ml-2 font-mono text-xs text-muted">{person.username}</span>
                </span>
                {given ? null : (
                  <button
                    type="button"
                    onClick={() => setPerson(null)}
                    aria-label={t('common.actions.remove')}
                    title={t('common.actions.remove')}
                    className="rounded p-1 text-muted hover:bg-pale hover:text-ink"
                  >
                    <X className="size-4" aria-hidden />
                  </button>
                )}
              </div>
            ) : (
              <UserCombobox
                id={control.id}
                invalid={control['aria-invalid']}
                onChoose={(u) => setPerson({ id: u.id, name: u.name, username: u.username })}
              />
            )
          }
        </Field>
        <Field
          label={t('restrictions.days')}
          hint={t('restrictions.daysHint')}
          required
          error={shown.days}
        >
          {(control) => (
            <Input
              {...control}
              inputMode="numeric"
              className="w-28"
              value={days}
              onChange={(e) => setDays(e.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('restrictions.note')}
          hint={t('restrictions.noteHint')}
          required
          error={shown.note}
        >
          {(control) => (
            <Textarea
              {...control}
              value={note}
              maxLength={MAX_NOTE}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Field>
      </form>
    </Modal>
  );
}

/** Asks for the reason, then lifts a restriction in force. */
export function LiftDialog({
  restriction,
  onClose,
}: {
  restriction: Restriction;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const lift = useLiftRestriction();
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('restrictions.liftTitle', { name: restriction.user.name })}
      description={t('restrictions.liftBody')}
      confirmLabel={t('restrictions.lift')}
      reason={{ label: t('restrictions.note'), required: true, maxLength: MAX_NOTE }}
      onConfirm={async (note) => {
        try {
          await lift.mutateAsync({ id: restriction.id, note });
          toast.success(t('restrictions.liftDone'));
        } catch (err) {
          toast.error(errorMessage(err));
          throw err;
        }
      }}
    />
  );
}
