import type { CheckinMode, CheckinRules, RoomRules } from '@rooms/shared/contracts';
import { useId, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useI18n } from '../../../i18n/index.ts';
import { Button, cn } from '../../../ui/button.tsx';
import { Modal } from '../../../ui/dialog.tsx';
import { Checkbox, Input, Segmented, Switch } from '../../../ui/field.tsx';
import { Notice } from '../../../ui/layout.tsx';
import { useUpdateRules } from './api.ts';

/** Form state of the rules: numbers as typed, '' meaning "no limit". */
export interface RulesDraft {
  approvalMode: RoomRules['approvalMode'];
  maxAdvanceDays: string;
  minLeadMinutes: string;
  maxDurationMinutes: string;
  maxActiveBookings: string;
  departmentOnly: boolean;
  checkinMode: CheckinMode;
  openBefore: string;
  closeAfter: string;
}
export type DraftKey = keyof RulesDraft;
const KEYS = [
  'approvalMode',
  'maxAdvanceDays',
  'minLeadMinutes',
  'maxDurationMinutes',
  'maxActiveBookings',
  'departmentOnly',
  'checkinMode',
  'openBefore',
  'closeAfter',
] as const satisfies readonly DraftKey[];

/** Whole-number fields: [min, max, may be empty]. Mirrors the server's schema. */
const LIMITS = {
  maxAdvanceDays: [0, 3650, true],
  minLeadMinutes: [0, 43_200, true],
  maxDurationMinutes: [1, 1440, true],
  maxActiveBookings: [1, 10_000, true],
  openBefore: [0, 1440, false],
  closeAfter: [1, 1440, false],
} as const;
type NumberKey = keyof typeof LIMITS;

export interface RuleSet {
  rules: RoomRules;
  checkin: CheckinRules;
}

const text = (v: number | null) => (v === null ? '' : String(v));

export function draftOf({ rules, checkin }: RuleSet): RulesDraft {
  return {
    approvalMode: rules.approvalMode,
    maxAdvanceDays: text(rules.maxAdvanceDays),
    minLeadMinutes: text(rules.minLeadMinutes),
    maxDurationMinutes: text(rules.maxDurationMinutes),
    maxActiveBookings: text(rules.maxActiveBookings),
    departmentOnly: rules.departmentOnly,
    checkinMode: checkin.mode,
    openBefore: String(checkin.openBefore),
    closeAfter: String(checkin.closeAfter),
  };
}

export type RuleErrors = Partial<Record<DraftKey, { min: number; max: number }>>;

/** The changes to send for `keys`, or the fields that do not parse. */
export function parseDraft(
  draft: RulesDraft,
  keys: Iterable<DraftKey>,
): { rules: Partial<RoomRules>; checkin: Partial<CheckinRules>; errors: RuleErrors } {
  const rules: Partial<RoomRules> = {};
  const checkin: Partial<CheckinRules> = {};
  const errors: RuleErrors = {};
  const number = (key: NumberKey): number | null | undefined => {
    const [min, max, optional] = LIMITS[key];
    const raw = draft[key].trim();
    if (raw === '' && optional) return null;
    const value = Number(raw);
    if (raw === '' || !Number.isInteger(value) || value < min || value > max) {
      errors[key] = { min, max };
      return undefined;
    }
    return value;
  };
  for (const key of keys) {
    switch (key) {
      case 'approvalMode':
        rules.approvalMode = draft.approvalMode;
        break;
      case 'departmentOnly':
        rules.departmentOnly = draft.departmentOnly;
        break;
      case 'checkinMode':
        checkin.mode = draft.checkinMode;
        break;
      case 'openBefore':
      case 'closeAfter': {
        const value = number(key);
        if (typeof value === 'number') checkin[key] = value;
        break;
      }
      default: {
        const value = number(key);
        if (value !== undefined) rules[key] = value;
      }
    }
  }
  return { rules, checkin, errors };
}

/** Keys whose value in `draft` differs from `current`. */
export function changedKeys(draft: RulesDraft, current: RuleSet): DraftKey[] {
  const base = draftOf(current);
  return KEYS.filter((k) => {
    const a = draft[k];
    const b = base[k];
    return typeof a === 'string' && typeof b === 'string' ? a.trim() !== b : a !== b;
  });
}

/**
 * The rules as form rows. In bulk mode every row has a "change" box and only ticked rows
 * are editable; otherwise the check-in window is hidden while check-in is off.
 */
export function RulesFields({
  draft,
  onChange,
  errors,
  bulk,
  hints,
}: {
  draft: RulesDraft;
  onChange: (draft: RulesDraft) => void;
  errors: RuleErrors;
  bulk?: { include: ReadonlySet<DraftKey>; onToggle: (key: DraftKey, on: boolean) => void };
  /** Hints in place of the ones written for existing rooms. */
  hints?: Partial<Record<'approvalMode' | 'checkinMode', ReactNode>>;
}) {
  const { t } = useI18n();
  const set = <K extends DraftKey>(key: K, value: RulesDraft[K]) =>
    onChange({ ...draft, [key]: value });
  const off = (key: DraftKey) => bulk !== undefined && !bulk.include.has(key);
  const error = (key: DraftKey) => {
    const e = errors[key];
    return e ? t('roomAdmin.form.invalidNumber', e) : undefined;
  };
  const number = (key: NumberKey, unit: string, id: string) => (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={LIMITS[key][0]}
        max={LIMITS[key][1]}
        step={1}
        value={draft[key]}
        disabled={off(key)}
        placeholder={LIMITS[key][2] ? t('roomAdmin.rules.unlimited') : undefined}
        aria-invalid={errors[key] ? true : undefined}
        onChange={(e) => set(key, e.target.value)}
        className="w-28"
      />
      <span className="text-sm text-muted">{unit}</span>
    </div>
  );
  const showWindow = bulk !== undefined || draft.checkinMode !== 'none';

  return (
    <div className="divide-y divide-line">
      <RuleRow
        label={t('roomAdmin.rules.approval')}
        hint={hints?.approvalMode ?? t('roomAdmin.rules.approvalHint')}
        field="approvalMode"
        bulk={bulk}
        labelled={false}
      >
        {() => (
          <fieldset disabled={off('approvalMode')} className="disabled:opacity-50">
            <Segmented
              label={t('roomAdmin.rules.approval')}
              value={draft.approvalMode}
              onChange={(v) => set('approvalMode', v)}
              options={[
                { value: 'manual', label: t('roomAdmin.rules.approvalManual') },
                { value: 'auto', label: t('roomAdmin.rules.approvalAuto') },
              ]}
            />
          </fieldset>
        )}
      </RuleRow>
      <RuleRow
        label={t('roomAdmin.rules.maxAdvance')}
        hint={t('roomAdmin.rules.maxAdvanceHint')}
        error={error('maxAdvanceDays')}
        field="maxAdvanceDays"
        bulk={bulk}
      >
        {(id) => number('maxAdvanceDays', t('roomAdmin.rules.days'), id)}
      </RuleRow>
      <RuleRow
        label={t('roomAdmin.rules.minLead')}
        hint={t('roomAdmin.rules.minLeadHint')}
        error={error('minLeadMinutes')}
        field="minLeadMinutes"
        bulk={bulk}
      >
        {(id) => number('minLeadMinutes', t('roomAdmin.rules.minutes'), id)}
      </RuleRow>
      <RuleRow
        label={t('roomAdmin.rules.maxDuration')}
        hint={t('roomAdmin.rules.maxDurationHint')}
        error={error('maxDurationMinutes')}
        field="maxDurationMinutes"
        bulk={bulk}
      >
        {(id) => number('maxDurationMinutes', t('roomAdmin.rules.minutes'), id)}
      </RuleRow>
      <RuleRow
        label={t('roomAdmin.rules.maxActive')}
        hint={t('roomAdmin.rules.maxActiveHint')}
        error={error('maxActiveBookings')}
        field="maxActiveBookings"
        bulk={bulk}
      >
        {(id) => number('maxActiveBookings', t('roomAdmin.rules.items'), id)}
      </RuleRow>
      <RuleRow
        label={t('roomAdmin.rules.departmentOnly')}
        field="departmentOnly"
        bulk={bulk}
        labelled={false}
      >
        {() => (
          <Switch
            checked={draft.departmentOnly}
            disabled={off('departmentOnly')}
            onChange={(v) => set('departmentOnly', v)}
            label={<span className="sr-only">{t('roomAdmin.rules.departmentOnly')}</span>}
            description={t('roomAdmin.rules.departmentOnlyHint')}
          />
        )}
      </RuleRow>
      <RuleRow
        label={t('roomAdmin.rules.checkin')}
        hint={hints?.checkinMode ?? t('roomAdmin.rules.checkinHint')}
        field="checkinMode"
        bulk={bulk}
        labelled={false}
      >
        {() => (
          <fieldset disabled={off('checkinMode')} className="disabled:opacity-50">
            <Segmented
              label={t('roomAdmin.rules.checkin')}
              value={draft.checkinMode}
              onChange={(v) => set('checkinMode', v)}
              options={[
                { value: 'none', label: t('roomAdmin.rules.checkinNone') },
                { value: 'app', label: t('roomAdmin.rules.checkinApp') },
                { value: 'qr', label: t('roomAdmin.rules.checkinQr') },
              ]}
            />
          </fieldset>
        )}
      </RuleRow>
      {showWindow ? (
        <>
          <RuleRow
            label={`${t('roomAdmin.rules.window')} · ${t('roomAdmin.rules.openBefore')}`}
            error={error('openBefore')}
            field="openBefore"
            bulk={bulk}
          >
            {(id) => number('openBefore', t('roomAdmin.rules.minutes'), id)}
          </RuleRow>
          <RuleRow
            label={`${t('roomAdmin.rules.window')} · ${t('roomAdmin.rules.closeAfter')}`}
            error={error('closeAfter')}
            field="closeAfter"
            bulk={bulk}
          >
            {(id) => number('closeAfter', t('roomAdmin.rules.minutes'), id)}
          </RuleRow>
        </>
      ) : null}
    </div>
  );
}

function RuleRow({
  label,
  hint,
  error,
  field,
  bulk,
  labelled = true,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  field: DraftKey;
  bulk?: { include: ReadonlySet<DraftKey>; onToggle: (key: DraftKey, on: boolean) => void };
  /** False when the control names itself (segmented control, switch). */
  labelled?: boolean;
  children: (id: string) => ReactNode;
}) {
  const { t } = useI18n();
  const id = useId();
  const included = bulk === undefined || bulk.include.has(field);
  return (
    <div className="grid gap-x-6 gap-y-2 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[12rem_minmax(0,1fr)]">
      <div className="flex items-start gap-2.5 pt-2">
        {bulk ? (
          <Checkbox
            checked={included}
            onChange={(on) => bulk.onToggle(field, on)}
            label={<span className="sr-only">{`${t('roomAdmin.rules.change')} ${label}`}</span>}
          />
        ) : null}
        {labelled ? (
          <label
            htmlFor={id}
            className={cn('text-sm font-medium', included ? 'text-ink' : 'text-muted')}
          >
            {label}
          </label>
        ) : (
          <span className={cn('text-sm font-medium', included ? 'text-ink' : 'text-muted')}>
            {label}
          </span>
        )}
      </div>
      <div className={cn('min-w-0', !included && 'opacity-60')}>
        {children(id)}
        {hint ? <p className="mt-1.5 text-xs leading-relaxed text-muted">{hint}</p> : null}
        {error ? (
          <p className="mt-1 text-xs text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Edits the rules of one room (only what changed is sent) or of several at once (only
 * the ticked rows are sent). Mount it while open.
 */
export function RulesDialog({
  roomIds,
  current,
  bulk,
  onClose,
}: {
  roomIds: readonly string[];
  /** The rules shown at first: the room's own, or the first selected room's. */
  current: RuleSet;
  bulk: boolean;
  onClose: (saved: boolean) => void;
}) {
  const { t } = useI18n();
  const formId = useId();
  const [draft, setDraft] = useState(() => draftOf(current));
  const [include, setInclude] = useState<ReadonlySet<DraftKey>>(new Set());
  const [errors, setErrors] = useState<RuleErrors>({});
  const [nothing, setNothing] = useState(false);
  const update = useUpdateRules();

  const save = async () => {
    const keys = bulk ? [...include] : changedKeys(draft, current);
    const parsed = parseDraft(draft, keys);
    setErrors(parsed.errors);
    if (Object.keys(parsed.errors).length > 0) return;
    if (keys.length === 0) {
      if (bulk) setNothing(true);
      else onClose(false);
      return;
    }
    const res = await update.mutateAsync({
      roomIds: [...roomIds],
      rules: parsed.rules,
      checkin: parsed.checkin,
    });
    toast.success(t('roomAdmin.rules.saved', { count: res.updated }));
    if (res.approved + res.rejected > 0) {
      toast.info(t('roomAdmin.rules.settled', { approved: res.approved, rejected: res.rejected }));
    }
    onClose(true);
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !update.isPending) onClose(false);
      }}
      size="lg"
      title={
        bulk
          ? t('roomAdmin.rules.bulkTitle', { count: roomIds.length })
          : t('roomAdmin.rules.title')
      }
      description={bulk ? t('roomAdmin.rules.bulkHint') : t('roomAdmin.rules.bypass')}
      footer={
        <>
          <Button variant="ghost" onClick={() => onClose(false)} disabled={update.isPending}>
            {t('roomAdmin.form.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={update.isPending}>
            {t('roomAdmin.rules.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!update.isPending) void save().catch(() => undefined);
        }}
      >
        <RulesFields
          draft={draft}
          onChange={setDraft}
          errors={errors}
          bulk={
            bulk
              ? {
                  include,
                  onToggle: (key, on) => {
                    setNothing(false);
                    setInclude((prev) => {
                      const next = new Set(prev);
                      if (on) next.add(key);
                      else next.delete(key);
                      return next;
                    });
                  },
                }
              : undefined
          }
        />
        {nothing ? (
          <Notice tone="warm" className="mt-4">
            {t('roomAdmin.rules.nothing')}
          </Notice>
        ) : null}
      </form>
    </Modal>
  );
}
