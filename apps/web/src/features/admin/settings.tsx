import {
  DEFAULT_SETTINGS,
  type NoShowPolicy,
  type SettingKey,
  type SettingsResponse,
} from '@rooms/shared/contracts';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useCapabilities } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { Button } from '../../ui/button.tsx';
import { Input } from '../../ui/field.tsx';
import { Card, Facts, Notice, PageHeader, QueryView } from '../../ui/layout.tsx';
import { useSystemSettings, useUpdateSettings } from './api.ts';
import {
  changedKeys,
  draftOf,
  parseDraft,
  RulesFields,
  type RuleErrors,
  type RuleSet,
  type RulesDraft,
} from './rooms/rules-form.tsx';

export function SettingsPage() {
  const { t } = useI18n();
  useTitle(t('systemSettings.title'));
  const caps = useCapabilities();
  const settings = useSystemSettings();
  return (
    <>
      <PageHeader title={t('systemSettings.title')} description={t('systemSettings.description')} />
      {caps.schoolAdmin ? null : (
        <Notice tone="info" className="mb-5">
          {t('systemSettings.readOnly')}
        </Notice>
      )}
      <QueryView query={settings}>
        {(data) => (
          <div className="flex flex-col gap-5">
            <NoShowCard data={data} editable={caps.schoolAdmin} />
            <DefaultsCard data={data} editable={caps.schoolAdmin} />
          </div>
        )}
      </QueryView>
    </>
  );
}

/** "最近修改：张三，2026年12月4日（周五） 10:20", or that the defaults apply. */
function LastChange({ data, section }: { data: SettingsResponse; section: SettingKey }) {
  const { t } = useI18n();
  const format = useFormat();
  const change = data.changes[section];
  const text = !change
    ? t('systemSettings.neverChanged')
    : change.by
      ? t('systemSettings.lastChange', { name: change.by.name, time: format.instant(change.at) })
      : t('systemSettings.lastChangeSystem', { time: format.instant(change.at) });
  return <p className="text-xs text-muted">{text}</p>;
}

/** Save, discard and "defaults" buttons under an editable section. */
function SectionFooter({
  data,
  section,
  formId,
  dirty,
  saving,
  onDiscard,
  onDefaults,
}: {
  data: SettingsResponse;
  section: SettingKey;
  formId: string;
  dirty: boolean;
  saving: boolean;
  onDiscard: () => void;
  /** Absent when the form already shows the built-in defaults. */
  onDefaults: (() => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 sm:px-5">
      <LastChange data={data} section={section} />
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {onDefaults ? (
          <Button variant="quiet" size="sm" disabled={saving} onClick={onDefaults}>
            {t('systemSettings.useDefaults')}
          </Button>
        ) : null}
        {dirty ? (
          <Button variant="ghost" disabled={saving} onClick={onDiscard}>
            {t('systemSettings.discard')}
          </Button>
        ) : null}
        <Button type="submit" form={formId} variant="primary" loading={saving} disabled={!dirty}>
          {t('systemSettings.save')}
        </Button>
      </div>
    </div>
  );
}

// No-show policy ------------------------------------------------------------------------------

type NoShowKey = keyof NoShowPolicy;
const NO_SHOW_FIELDS: readonly {
  key: NoShowKey;
  min: number;
  max: number;
  unit: 'days' | 'times';
}[] = [
  { key: 'windowDays', min: 1, max: 365, unit: 'days' },
  { key: 'threshold', min: 1, max: 100, unit: 'times' },
  { key: 'restrictDays', min: 1, max: 365, unit: 'days' },
];
type NoShowDraft = Record<NoShowKey, string>;

const noShowDraft = (p: NoShowPolicy): NoShowDraft => ({
  windowDays: String(p.windowDays),
  threshold: String(p.threshold),
  restrictDays: String(p.restrictDays),
});

/** The policy the draft describes, or null while a field does not parse. */
function parseNoShow(draft: NoShowDraft): NoShowPolicy | null {
  const out: Partial<NoShowPolicy> = {};
  for (const { key, min, max } of NO_SHOW_FIELDS) {
    const raw = draft[key].trim();
    const value = Number(raw);
    if (raw === '' || !Number.isInteger(value) || value < min || value > max) return null;
    out[key] = value;
  }
  return out as NoShowPolicy;
}

const samePolicy = (a: NoShowPolicy, b: NoShowPolicy) =>
  a.windowDays === b.windowDays && a.threshold === b.threshold && a.restrictDays === b.restrictDays;

function usePolicySentence() {
  const { t } = useI18n();
  return (p: NoShowPolicy) =>
    t('systemSettings.noShow.summary', {
      window: t('common.units.days', { count: p.windowDays }),
      strikes: t('systemSettings.noShow.strikes', { count: p.threshold }),
      restrict: t('common.units.days', { count: p.restrictDays }),
    });
}

function NoShowCard({ data, editable }: { data: SettingsResponse; editable: boolean }) {
  const { t } = useI18n();
  const sentence = usePolicySentence();
  const formId = useId();
  const update = useUpdateSettings();
  const saved = data.noShow;
  const [draft, setDraft] = useState(() => noShowDraft(saved));
  const [errors, setErrors] = useState<Partial<Record<NoShowKey, string>>>({});
  const differs = (from: NoShowPolicy) =>
    (Object.keys(draft) as NoShowKey[]).some((k) => draft[k].trim() !== String(from[k]));
  // An untouched form follows changes saved elsewhere (another tab, another administrator).
  const [base, setBase] = useState(saved);
  if (base !== saved) {
    setBase(saved);
    if (!differs(base)) setDraft(noShowDraft(saved));
  }
  const parsed = parseNoShow(draft);
  const dirty = differs(saved);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (update.isPending || !dirty) return;
    const problems: Partial<Record<NoShowKey, string>> = {};
    for (const { key, min, max } of NO_SHOW_FIELDS) {
      const raw = draft[key].trim();
      const value = Number(raw);
      if (raw === '' || !Number.isInteger(value) || value < min || value > max) {
        problems[key] = t('systemSettings.noShow.invalid', { min, max });
      }
    }
    setErrors(problems);
    if (!parsed) return;
    try {
      const next = await update.mutateAsync({ noShow: parsed });
      setDraft(noShowDraft(next.noShow));
      toast.success(t('systemSettings.saved'));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Card
      title={t('systemSettings.noShow.title')}
      description={t('systemSettings.noShow.description')}
      padded={false}
    >
      {editable ? (
        <form id={formId} noValidate onSubmit={(e) => void submit(e)}>
          <div className="divide-y divide-line px-4 py-4 sm:px-5">
            {NO_SHOW_FIELDS.map(({ key, min, max, unit }) => (
              <SettingRow
                key={key}
                label={t(`systemSettings.noShow.${key}`)}
                hint={t(`systemSettings.noShow.${key}Hint`)}
                error={errors[key]}
              >
                {(id, described) => (
                  <div className="flex items-center gap-2">
                    <Input
                      id={id}
                      type="number"
                      inputMode="numeric"
                      min={min}
                      max={max}
                      step={1}
                      className="w-28"
                      value={draft[key]}
                      aria-describedby={described}
                      aria-invalid={errors[key] ? true : undefined}
                      onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
                    />
                    <span className="text-sm text-muted">{t(`systemSettings.noShow.${unit}`)}</span>
                  </div>
                )}
              </SettingRow>
            ))}
          </div>
          <div className="space-y-1 px-4 pb-4 sm:px-5">
            <p className="text-sm font-medium text-ink" aria-live="polite">
              {sentence(parsed ?? saved)}
            </p>
            <p className="text-xs text-muted">{t('systemSettings.noShow.effect')}</p>
          </div>
          <SectionFooter
            data={data}
            section="noShow"
            formId={formId}
            dirty={dirty}
            saving={update.isPending}
            onDiscard={() => {
              setDraft(noShowDraft(saved));
              setErrors({});
            }}
            onDefaults={
              parsed && samePolicy(parsed, DEFAULT_SETTINGS.noShow)
                ? undefined
                : () => {
                    setDraft(noShowDraft(DEFAULT_SETTINGS.noShow));
                    setErrors({});
                  }
            }
          />
        </form>
      ) : (
        <div className="space-y-3 px-4 py-4 sm:px-5">
          <p className="text-sm font-medium text-ink">{sentence(saved)}</p>
          <LastChange data={data} section="noShow" />
        </div>
      )}
    </Card>
  );
}

/** Label and hint beside the control, as the room rules form lays them out. */
function SettingRow({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint: string;
  error: string | undefined;
  children: (id: string, describedBy: string) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  return (
    <div className="grid gap-x-6 gap-y-2 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[12rem_minmax(0,1fr)]">
      <label htmlFor={id} className="pt-2 text-sm font-medium text-ink">
        {label}
      </label>
      <div className="min-w-0">
        {children(id, error ? `${hintId} ${errorId}` : hintId)}
        <p id={hintId} className="mt-1.5 text-xs leading-relaxed text-muted">
          {hint}
        </p>
        {error ? (
          <p id={errorId} className="mt-1 text-xs text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

// Rules of new rooms --------------------------------------------------------------------------

function DefaultsCard({ data, editable }: { data: SettingsResponse; editable: boolean }) {
  const { t } = useI18n();
  const formId = useId();
  const update = useUpdateSettings();
  const saved: RuleSet = data.roomDefaults;
  const [draft, setDraft] = useState<RulesDraft>(() => draftOf(saved));
  const [errors, setErrors] = useState<RuleErrors>({});
  // An untouched form follows changes saved elsewhere (another tab, another administrator).
  const [base, setBase] = useState(saved);
  if (base !== saved) {
    setBase(saved);
    if (changedKeys(draft, base).length === 0) setDraft(draftOf(saved));
  }
  const changed = changedKeys(draft, saved);
  const atDefaults = changedKeys(draft, DEFAULT_SETTINGS.roomDefaults).length === 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (update.isPending || changed.length === 0) return;
    const { rules, checkin, errors: problems } = parseDraft(draft, changed);
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    try {
      const next = await update.mutateAsync({ roomDefaults: { rules, checkin } });
      setDraft(draftOf(next.roomDefaults));
      toast.success(t('systemSettings.saved'));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Card
      title={t('systemSettings.defaults.title')}
      description={t('systemSettings.defaults.description')}
      padded={false}
    >
      {editable ? (
        <form id={formId} noValidate onSubmit={(e) => void submit(e)}>
          <div className="px-4 py-4 sm:px-5">
            <RulesFields
              draft={draft}
              onChange={setDraft}
              errors={errors}
              hints={{
                approvalMode: t('systemSettings.defaults.approvalHint'),
                checkinMode: t('systemSettings.defaults.checkinHint'),
              }}
            />
          </div>
          <SectionFooter
            data={data}
            section="roomDefaults"
            formId={formId}
            dirty={changed.length > 0}
            saving={update.isPending}
            onDiscard={() => {
              setDraft(draftOf(saved));
              setErrors({});
            }}
            onDefaults={
              atDefaults
                ? undefined
                : () => {
                    setDraft(draftOf(DEFAULT_SETTINGS.roomDefaults));
                    setErrors({});
                  }
            }
          />
        </form>
      ) : (
        <div className="space-y-3 px-4 py-4 sm:px-5">
          <RuleFacts rules={saved} />
          <LastChange data={data} section="roomDefaults" />
        </div>
      )}
    </Card>
  );
}

/** The rules in words, for people who may read but not change them. */
function RuleFacts({ rules: { rules, checkin } }: { rules: RuleSet }) {
  const { t } = useI18n();
  const limit = (value: number | null, words: (n: number) => string) =>
    value === null ? t('roomAdmin.rules.unlimited') : words(value);
  const minutes = (count: number) => t('common.units.minutes', { count });
  const items: [string, string][] = [
    [
      t('roomAdmin.rules.approval'),
      rules.approvalMode === 'auto'
        ? t('roomAdmin.rules.approvalAuto')
        : t('roomAdmin.rules.approvalManual'),
    ],
    [
      t('roomAdmin.rules.maxAdvance'),
      limit(rules.maxAdvanceDays, (count) => t('common.units.days', { count })),
    ],
    [t('roomAdmin.rules.minLead'), limit(rules.minLeadMinutes, minutes)],
    [t('roomAdmin.rules.maxDuration'), limit(rules.maxDurationMinutes, minutes)],
    [
      t('roomAdmin.rules.maxActive'),
      limit(rules.maxActiveBookings, (count) => t('common.units.sessions', { count })),
    ],
    [
      t('roomAdmin.rules.departmentOnly'),
      rules.departmentOnly ? t('common.yesNo.yes') : t('common.yesNo.no'),
    ],
    [
      t('roomAdmin.rules.checkin'),
      checkin.mode === 'qr'
        ? t('roomAdmin.rules.checkinQr')
        : checkin.mode === 'app'
          ? t('roomAdmin.rules.checkinApp')
          : t('roomAdmin.rules.checkinNone'),
    ],
  ];
  if (checkin.mode !== 'none') {
    items.push([
      t('roomAdmin.rules.window'),
      t('systemSettings.defaults.window', {
        before: minutes(checkin.openBefore),
        after: minutes(checkin.closeAfter),
      }),
    ]);
  }
  return <Facts items={items} />;
}
