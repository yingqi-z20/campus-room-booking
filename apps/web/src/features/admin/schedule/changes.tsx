import { diffDays, eachDay, isValidDay, weekday, type Slot } from '@rooms/shared';
import type {
  AffectedBooking,
  CatalogResponse,
  RoomSummary,
  ScheduleChangeRequest,
  SchedulePlan,
  ScheduleOp,
  TemplateFamily,
} from '@rooms/shared/contracts';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { isApiError } from '../../../lib/api.ts';
import { errorMessage } from '../../../lib/errors.ts';
import { useTitle } from '../../../lib/hooks.ts';
import { isId } from '../../../lib/ids.ts';
import { useCampusNow } from '../../../lib/now.ts';
import { Button, cn, LinkButton } from '../../../ui/button.tsx';
import { Field, Input, Segmented, Select } from '../../../ui/field.tsx';
import { Card, ErrorState, Facts, Loading, Notice, PageHeader } from '../../../ui/layout.tsx';
import { useCatalog, useRooms } from '../../rooms/api.ts';
import { RoomPicker } from '../room-picker.tsx';
import { useTemplates, type Impact } from '../rooms/api.ts';
import { focusFirstInvalid } from '../rooms/room-form.tsx';
import { useApplySchedule, usePlanSchedule } from './api.ts';
import { draftsOf, parseDay, SlotsEditor, type SlotDraft } from './slots-editor.tsx';
import { ranges, WeekSummary } from './week-summary.tsx';

// Limits of one change; the server checks the same.
const MAX_ROOMS = 300;
const MAX_DAYS = 366;
const MAX_ROOM_DAYS = 10_000;
const MAX_NOTE = 160;
const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const NO_PROBLEMS = new Map<number, never>();

type Kind = ScheduleOp['kind'];
type Policy = 'keep' | 'revoke';
type Change = Omit<ScheduleChangeRequest, 'approvedPolicy'>;
type FieldKey = 'rooms' | 'first' | 'last' | 'template' | 'effectiveFrom';

/** A preview, valid while the form still describes the same change. */
interface Planned {
  key: string;
  change: Change;
  policy: Policy;
  plan: SchedulePlan;
}

export function ScheduleChangesPage() {
  const { t } = useI18n();
  useTitle(t('schedule.changes.title'));
  const [params] = useSearchParams();
  // Links from a room or the room list bring their rooms along.
  const seed = [...new Set(params.getAll('roomId').filter(isId))].slice(0, 100).join(',');
  return (
    <>
      <PageHeader
        title={t('schedule.changes.title')}
        description={t('schedule.changes.description')}
      />
      <Loader key={seed} ids={seed ? seed.split(',') : []} />
    </>
  );
}

function Loader({ ids }: { ids: string[] }) {
  const seed = useRooms(
    { page: 1, pageSize: 100, scope: 'editable', ids },
    { enabled: ids.length > 0 },
  );
  const catalog = useCatalog();
  const templates = useTemplates();
  for (const q of [seed, catalog, templates]) {
    if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if ((ids.length > 0 && !seed.data) || !catalog.data || !templates.data) return <Loading />;
  return (
    <ChangeForm
      initialRooms={ids.length > 0 ? (seed.data?.items ?? []) : []}
      catalog={catalog.data}
      templates={templates.data}
    />
  );
}

function ChangeForm({
  initialRooms,
  catalog,
  templates,
}: {
  initialRooms: readonly RoomSummary[];
  catalog: CatalogResponse;
  templates: readonly TemplateFamily[];
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const today = useCampusNow().day;
  const form = useRef<HTMLDivElement>(null);
  const reveal = useRef(false);
  const latest = useRef(0);
  const [rooms, setRooms] = useState(initialRooms);
  const [kind, setKind] = useState<Kind>('exception');
  const [first, setFirst] = useState(today);
  const [last, setLast] = useState(today);
  const [weekdays, setWeekdays] = useState<readonly number[]>(ALL_WEEKDAYS);
  const [hours, setHours] = useState<'closed' | 'custom'>('closed');
  const [rows, setRows] = useState<SlotDraft[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [note, setNote] = useState('');
  const [tried, setTried] = useState(false);
  const [planned, setPlanned] = useState<Planned | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [policyMissing, setPolicyMissing] = useState(false);
  const plan = usePlanSchedule();
  const apply = useApplySchedule();
  const sep = locale === 'en' ? ', ' : '、';

  // Templates for these rooms: public ones, and their department's when they share one.
  const departmentIds = new Set(rooms.map((r) => r.department.id));
  const department = departmentIds.size === 1 ? rooms[0]?.department : undefined;
  const usable = templates.filter(
    (f) => f.latest.departmentId === null || f.latest.departmentId === department?.id,
  );
  const family = usable.find((f) => f.latest.id === templateId);

  // ---- The change the form describes, or why it is not complete ----
  const errors: Partial<Record<FieldKey, string>> = {};
  let daysError: string | undefined;
  let slotsError: string | undefined;
  let days: string[] = [];
  let slots: Slot[] = [];
  let problems: ReturnType<typeof parseDay>['problems'] = NO_PROBLEMS;
  if (rooms.length === 0) errors.rooms = t('schedule.changes.needRooms');
  if (kind === 'template') {
    if (!family) errors.template = t('common.form.required');
    if (!isValidDay(effectiveFrom)) errors.effectiveFrom = t('common.form.required');
    else if (effectiveFrom < today) errors.effectiveFrom = t('schedule.changes.past');
  } else {
    if (!isValidDay(first)) errors.first = t('common.form.required');
    else if (first < today) errors.first = t('schedule.changes.past');
    if (!isValidDay(last)) errors.last = t('common.form.required');
    else if (isValidDay(first) && last < first) errors.last = t('schedule.changes.order');
    else if (isValidDay(first) && diffDays(first, last) >= MAX_DAYS) {
      errors.last = t('schedule.changes.span', { max: MAX_DAYS });
    }
    if (!errors.first && !errors.last) {
      days = eachDay(first, last).filter((d) => weekdays.includes(weekday(d)));
      if (days.length === 0) daysError = t('schedule.changes.noDays');
      else if (days.length * rooms.length > MAX_ROOM_DAYS) {
        daysError = t('schedule.changes.roomDays', { max: format.number(MAX_ROOM_DAYS) });
      }
    }
    if (kind === 'exception' && hours === 'custom') {
      const parsed = parseDay(rows);
      slots = parsed.slots;
      problems = parsed.problems;
      if (rows.length === 0) slotsError = t('schedule.changes.needSlots');
    }
  }
  const complete =
    Object.keys(errors).length === 0 && !daysError && !slotsError && problems.size === 0;
  const op: ScheduleOp | null = !complete
    ? null
    : kind === 'template'
      ? { kind, templateId, effectiveFrom }
      : kind === 'exception'
        ? { kind, days, slots: hours === 'closed' ? [] : slots }
        : { kind, days };
  const change: Change | null = op
    ? { roomIds: rooms.map((r) => r.id), op, note: note.trim() || undefined }
    : null;
  const key = change ? JSON.stringify(change) : null;
  const current = planned && planned.key === key ? planned : null;
  const failed = failure && failure.key === key ? failure.error : null;
  const shown = (field: FieldKey) => (tried ? errors[field] : undefined);

  /** Asks for a preview; only the latest answer counts. */
  const runPlan = async (next: Change, approvedPolicy: Policy) => {
    const k = JSON.stringify(next);
    latest.current += 1;
    const mine = latest.current;
    try {
      const result = await plan.mutateAsync({ ...next, approvedPolicy });
      if (mine !== latest.current) return null;
      setPlanned({ key: k, change: next, policy: approvedPolicy, plan: result });
      setFailure(null);
      return result;
    } catch (error) {
      if (mine === latest.current) setFailure({ key: k, error });
      return null;
    }
  };

  const preview = async () => {
    setTried(true);
    if (!change) {
      focusFirstInvalid(form.current);
      return;
    }
    reveal.current = true;
    await runPlan(change, policy ?? 'keep');
  };

  const choosePolicy = (next: Policy) => {
    setPolicy(next);
    setPolicyMissing(false);
    // The preview's token covers the policy, so ask again for one that matches.
    if (current && current.policy !== next) void runPlan(current.change, next);
  };

  const reset = () => {
    setFirst(today);
    setLast(today);
    setWeekdays(ALL_WEEKDAYS);
    setHours('closed');
    setRows([]);
    setTemplateId('');
    setEffectiveFrom('');
    setNote('');
    setTried(false);
    setPlanned(null);
    setFailure(null);
    setPolicy(null);
    setPolicyMissing(false);
  };

  const impactText = (impact: Impact) => {
    const parts = [
      impact.rejected > 0 ? t('schedule.changes.impactRejected', { count: impact.rejected }) : null,
      impact.revoked > 0 ? t('schedule.changes.impactRevoked', { count: impact.revoked }) : null,
      impact.kept > 0 ? t('schedule.changes.impactKept', { count: impact.kept }) : null,
    ].filter(Boolean);
    return parts.length > 0
      ? parts.join(locale === 'en' ? ', ' : '，')
      : t('schedule.changes.impactNone');
  };

  const confirm = async () => {
    if (!current) return;
    if (current.plan.approvedCount > 0) {
      if (policy === null) {
        setPolicyMissing(true);
        return;
      }
      if (policy !== current.policy) {
        // The preview for this choice failed earlier: ask again, then confirm again.
        await runPlan(current.change, policy);
        return;
      }
    }
    try {
      const impact = await apply.mutateAsync({
        ...current.change,
        approvedPolicy: current.policy,
        token: current.plan.token,
      });
      toast.success(t('schedule.changes.applied'), { description: impactText(impact) });
      reset();
    } catch (err) {
      if (isApiError(err, 'STALE_PLAN')) {
        if (await runPlan(current.change, current.policy)) {
          toast.warning(t('schedule.changes.replanned'));
        }
      } else toast.error(errorMessage(err));
    }
  };

  const roomMap = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);
  const dayText = (day: string) =>
    day.slice(0, 4) === today.slice(0, 4) ? format.shortDay(day) : format.day(day);

  const templateLabel = (f: TemplateFamily) =>
    f.latest.version > 1
      ? `${format.name(f.latest)} · ${t('schedule.templates.version', { version: f.latest.version })}`
      : format.name(f.latest);

  // What the preview is about; while it is shown, the form describes exactly that change.
  const summary: [ReactNode, ReactNode][] = [];
  if (current && op) {
    const codes = rooms.slice(0, 8).map((r) => r.code);
    summary.push([
      t('schedule.changes.summaryRooms'),
      <>
        {t('admin.picker.roomCount', { count: rooms.length })}
        <span className="ml-2 font-mono text-xs text-muted">
          {codes.join(sep)}
          {rooms.length > codes.length ? ' …' : ''}
        </span>
      </>,
    ]);
    if (op.kind === 'template') {
      summary.push([t('schedule.changes.summaryTemplate'), family ? templateLabel(family) : '']);
      summary.push([
        t('schedule.changes.summaryFrom'),
        t('schedule.changes.fromDay', { day: format.day(op.effectiveFrom) }),
      ]);
    } else {
      const firstDay = op.days[0] ?? '';
      const lastDay = op.days.at(-1) ?? '';
      summary.push([
        t('schedule.changes.summaryDays'),
        [
          firstDay === lastDay
            ? dayText(firstDay)
            : t('schedule.changes.range', { first: dayText(firstDay), last: dayText(lastDay) }),
          op.days.length > 1 ? t('schedule.changes.dayCount', { count: op.days.length }) : null,
          op.days.length > 1 && weekdays.length < 7
            ? t('schedule.changes.onlyWeekdays', {
                days: [...weekdays]
                  .sort()
                  .map((n) => format.weekdayAt(n - 1))
                  .join(sep),
              })
            : null,
        ]
          .filter(Boolean)
          .join(' · '),
      ]);
      summary.push([
        t('schedule.changes.summaryHours'),
        op.kind === 'restore'
          ? t('schedule.changes.followTemplate')
          : op.slots.length === 0
            ? t('schedule.changes.hoursClosed')
            : `${ranges(op.slots).join(sep)} · ${t('schedule.slots.count', { count: op.slots.length })}`,
      ]);
    }
    if (current.change.note) {
      summary.push([t('schedule.changes.summaryNote'), current.change.note]);
    }
  }

  const kindHint = {
    exception: t('schedule.changes.hintException'),
    restore: t('schedule.changes.hintRestore'),
    template: t('schedule.changes.hintTemplate'),
  }[kind];
  const ownOnes = usable.filter((f) => f.latest.departmentId !== null);
  const publicOnes = usable.filter((f) => f.latest.departmentId === null);
  const affected = current ? current.plan.pendingCount + current.plan.approvedCount : 0;
  const closing =
    current !== null &&
    (current.plan.pendingCount > 0 || (current.plan.approvedCount > 0 && policy === 'revoke'));

  return (
    <div className="flex flex-col gap-5">
      <div ref={form} className="flex flex-col gap-5">
        <RoomPicker
          rooms={rooms}
          onChange={setRooms}
          catalog={catalog}
          max={MAX_ROOMS}
          error={shown('rooms')}
        />

        <Card title={t('schedule.changes.what')}>
          <div className="flex flex-col gap-5">
            <div className="flex flex-col items-start gap-2">
              <Segmented
                label={t('schedule.changes.kind')}
                value={kind}
                onChange={setKind}
                options={[
                  { value: 'exception', label: t('schedule.changes.kindException') },
                  { value: 'restore', label: t('schedule.changes.kindRestore') },
                  { value: 'template', label: t('schedule.changes.kindTemplate') },
                ]}
              />
              <p className="text-sm leading-relaxed text-muted">{kindHint}</p>
            </div>

            {kind === 'template' ? (
              usable.length === 0 ? (
                <Notice
                  tone="warm"
                  action={
                    <LinkButton to="/admin/templates" size="sm">
                      {t('roomAdmin.form.templateCreate')}
                    </LinkButton>
                  }
                >
                  {t('schedule.changes.templateNone')}
                </Notice>
              ) : (
                <div className="flex flex-col gap-4">
                  <div className="grid gap-4 sm:max-w-2xl sm:grid-cols-[minmax(0,1fr)_11rem]">
                    <Field
                      label={t('schedule.changes.template')}
                      hint={
                        departmentIds.size > 1
                          ? t('schedule.changes.templateMixed')
                          : t('schedule.changes.templateHint')
                      }
                      error={shown('template')}
                      required
                    >
                      {(control) => (
                        <Select
                          {...control}
                          value={family ? templateId : ''}
                          onChange={(e) => setTemplateId(e.target.value)}
                        >
                          <option value="">{t('roomAdmin.form.choose')}</option>
                          {ownOnes.length > 0 && department ? (
                            <optgroup label={format.name(department)}>
                              {ownOnes.map((f) => (
                                <option key={f.familyId} value={f.latest.id}>
                                  {templateLabel(f)}
                                </option>
                              ))}
                            </optgroup>
                          ) : null}
                          {publicOnes.length > 0 ? (
                            <optgroup label={t('roomAdmin.form.templatePublic')}>
                              {publicOnes.map((f) => (
                                <option key={f.familyId} value={f.latest.id}>
                                  {templateLabel(f)}
                                </option>
                              ))}
                            </optgroup>
                          ) : null}
                        </Select>
                      )}
                    </Field>
                    <Field
                      label={t('schedule.changes.effectiveFrom')}
                      error={shown('effectiveFrom')}
                      required
                    >
                      {(control) => (
                        <Input
                          {...control}
                          type="date"
                          min={today}
                          value={effectiveFrom}
                          onChange={(e) => setEffectiveFrom(e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                  {family ? (
                    <div className="rounded-lg border border-line bg-paper p-3 sm:max-w-2xl">
                      <WeekSummary weekly={family.latest.weekly} />
                    </div>
                  ) : null}
                </div>
              )
            ) : (
              <div className="flex flex-col gap-4">
                <div className="grid grid-cols-2 gap-3 sm:max-w-md">
                  <Field label={t('schedule.changes.first')} error={shown('first')} required>
                    {(control) => (
                      <Input
                        {...control}
                        type="date"
                        min={today}
                        value={first}
                        onChange={(e) => {
                          const next = e.target.value;
                          setFirst(next);
                          // Moving the start past the end moves the end along.
                          if (isValidDay(next) && (!isValidDay(last) || last < next)) setLast(next);
                        }}
                      />
                    )}
                  </Field>
                  <Field label={t('schedule.changes.last')} error={shown('last')} required>
                    {(control) => (
                      <Input
                        {...control}
                        type="date"
                        min={isValidDay(first) && first > today ? first : today}
                        value={last}
                        onChange={(e) => setLast(e.target.value)}
                      />
                    )}
                  </Field>
                </div>
                <fieldset>
                  <legend className="mb-1.5 text-sm font-medium text-ink">
                    {t('schedule.changes.weekdays')}
                  </legend>
                  <div className="flex flex-wrap gap-1.5">
                    {ALL_WEEKDAYS.map((n) => {
                      const on = weekdays.includes(n);
                      return (
                        <button
                          key={n}
                          type="button"
                          aria-pressed={on}
                          onClick={() =>
                            setWeekdays(
                              on ? weekdays.filter((d) => d !== n) : [...weekdays, n].sort(),
                            )
                          }
                          className={cn(
                            'h-9 min-w-12 rounded-lg border px-2.5 text-sm transition-colors',
                            on
                              ? 'border-brand bg-brand text-on-brand hover:bg-brand-deep'
                              : 'border-line-strong bg-surface text-ink hover:border-brand',
                          )}
                        >
                          {format.weekdayAt(n - 1)}
                        </button>
                      );
                    })}
                  </div>
                  <p
                    className={cn('mt-2 text-sm', daysError ? 'text-danger' : 'text-muted')}
                    role={daysError ? 'alert' : undefined}
                  >
                    {daysError ??
                      (days.length > 0
                        ? t('schedule.changes.dayCount', { count: days.length })
                        : ' ')}
                  </p>
                </fieldset>

                {kind === 'exception' ? (
                  <div className="flex flex-col gap-3">
                    <div className="flex flex-col items-start gap-1.5">
                      <span className="text-sm font-medium text-ink" aria-hidden>
                        {t('schedule.changes.hours')}
                      </span>
                      <Segmented
                        label={t('schedule.changes.hours')}
                        value={hours}
                        onChange={setHours}
                        options={[
                          { value: 'closed', label: t('schedule.changes.hoursClosed') },
                          { value: 'custom', label: t('schedule.changes.hoursCustom') },
                        ]}
                      />
                    </div>
                    {hours === 'custom' ? (
                      <div className="flex flex-col gap-2 sm:max-w-2xl">
                        {tried && slotsError ? (
                          <p className="text-xs text-danger" role="alert">
                            {slotsError}
                          </p>
                        ) : null}
                        <SlotsEditor
                          rows={rows}
                          onChange={setRows}
                          problems={tried ? problems : NO_PROBLEMS}
                          emptyText={t('schedule.changes.noSlots')}
                          tools={
                            usable.length > 0 ? (
                              <CopyFromTemplate
                                templates={usable}
                                weekday={isValidDay(first) ? weekday(first) : 1}
                                label={templateLabel}
                                onCopy={(copied) => setRows(draftsOf(copied))}
                              />
                            ) : null
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}

            <Field
              label={t('schedule.changes.note')}
              hint={t('schedule.changes.noteHint')}
              className="sm:max-w-2xl"
            >
              {(control) => (
                <Input
                  {...control}
                  value={note}
                  maxLength={MAX_NOTE}
                  placeholder={t('schedule.changes.notePlaceholder')}
                  onChange={(e) => setNote(e.target.value)}
                />
              )}
            </Field>
          </div>
        </Card>

        {failed ? <Notice tone="danger">{errorMessage(failed)}</Notice> : null}
        {current ? null : (
          <div>
            <Button variant="primary" loading={plan.isPending} onClick={() => void preview()}>
              {t('schedule.changes.preview')}
            </Button>
          </div>
        )}
      </div>

      {current ? (
        <div
          className="scroll-mt-20"
          ref={(el) => {
            if (el && reveal.current) {
              reveal.current = false;
              el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }}
        >
          <Card
            title={t('schedule.changes.planTitle')}
            description={t('schedule.changes.planHint')}
          >
            <div className="flex flex-col gap-5">
              <Facts items={summary} />
              {affected === 0 ? (
                <Notice tone="brand">{t('schedule.changes.nothing')}</Notice>
              ) : null}
              {current.plan.pendingCount > 0 ? (
                <AffectedList
                  title={t('schedule.changes.pendingTitle', { count: current.plan.pendingCount })}
                  items={current.plan.pending}
                  total={current.plan.pendingCount}
                  rooms={roomMap}
                  dayText={dayText}
                />
              ) : null}
              {current.plan.approvedCount > 0 ? (
                <>
                  <AffectedList
                    title={t('schedule.changes.approvedTitle', {
                      count: current.plan.approvedCount,
                    })}
                    items={current.plan.approved}
                    total={current.plan.approvedCount}
                    rooms={roomMap}
                    dayText={dayText}
                  />
                  <PolicyChoice value={policy} onChange={choosePolicy} missing={policyMissing} />
                </>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={closing ? 'danger' : 'primary'}
                  loading={apply.isPending}
                  disabled={plan.isPending}
                  onClick={() => void confirm()}
                >
                  {t('schedule.changes.apply')}
                </Button>
                <Button variant="quiet" disabled={apply.isPending} onClick={() => setPlanned(null)}>
                  {t('common.actions.cancel')}
                </Button>
              </div>
            </div>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

/** Fills the slots with those of a template on one weekday, to start from. */
function CopyFromTemplate({
  templates,
  weekday: initialDay,
  label,
  onCopy,
}: {
  templates: readonly TemplateFamily[];
  weekday: number;
  label: (family: TemplateFamily) => string;
  onCopy: (slots: Slot[]) => void;
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const [familyId, setFamilyId] = useState('');
  const [day, setDay] = useState(initialDay);
  const family = templates.find((f) => f.familyId === familyId) ?? templates[0];
  if (!family) return null;
  const slots = family.latest.weekly[day - 1] ?? [];
  return (
    <details className="rounded-lg bg-paper px-3 py-2">
      <summary className="cursor-pointer text-sm text-muted select-none hover:text-ink">
        {t('schedule.changes.copyFrom')}
      </summary>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <Select
          aria-label={t('schedule.changes.copyTemplate')}
          value={family.familyId}
          onChange={(e) => setFamilyId(e.target.value)}
          className="w-auto min-w-0 flex-1 sm:max-w-64"
        >
          {templates.map((f) => (
            <option key={f.familyId} value={f.familyId}>
              {label(f)}
            </option>
          ))}
        </Select>
        <Select
          aria-label={t('schedule.changes.weekdays')}
          value={String(day)}
          onChange={(e) => setDay(Number(e.target.value))}
          className="w-24"
        >
          {ALL_WEEKDAYS.map((n) => (
            <option key={n} value={n}>
              {format.weekdayAt(n - 1)}
            </option>
          ))}
        </Select>
        <Button size="sm" onClick={() => onCopy(slots)}>
          {t('schedule.changes.copyApply')}
        </Button>
      </div>
      <p className="mt-1.5 text-xs text-muted">
        {slots.length === 0
          ? t('schedule.templates.closed')
          : ranges(slots).join(locale === 'en' ? ', ' : '、')}
        {' · '}
        {t('schedule.slots.generateHint')}
      </p>
    </details>
  );
}

function PolicyChoice({
  value,
  onChange,
  missing,
}: {
  value: Policy | null;
  onChange: (policy: Policy) => void;
  missing: boolean;
}) {
  const { t } = useI18n();
  const group = useId();
  return (
    <fieldset aria-describedby={missing ? `${group}-error` : undefined}>
      <legend className="mb-2 text-sm font-medium text-ink">{t('schedule.changes.policy')}</legend>
      <div className="flex flex-col gap-2 text-sm text-ink">
        {(['keep', 'revoke'] as const).map((option) => (
          <label key={option} className="flex items-center gap-2">
            <input
              type="radio"
              name={group}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              className="size-4 accent-brand"
            />
            {option === 'keep'
              ? t('schedule.changes.policyKeep')
              : t('schedule.changes.policyRevoke')}
          </label>
        ))}
      </div>
      {missing ? (
        <p id={`${group}-error`} className="mt-2 text-xs text-danger" role="alert">
          {t('schedule.changes.policyRequired')}
        </p>
      ) : null}
    </fieldset>
  );
}

function AffectedList({
  title,
  items,
  total,
  rooms,
  dayText,
}: {
  title: string;
  items: readonly AffectedBooking[];
  total: number;
  rooms: ReadonlyMap<string, RoomSummary>;
  dayText: (day: string) => string;
}) {
  const { t } = useI18n();
  const format = useFormat();
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium text-ink">{title}</h3>
      <ul
        aria-label={title}
        className="max-h-80 divide-y divide-line overflow-y-auto rounded-lg border border-line"
      >
        {items.map((b) => {
          const room = rooms.get(b.roomId);
          return (
            <li
              key={b.id}
              className="grid gap-x-4 gap-y-0.5 px-3 py-2 text-sm sm:grid-cols-[9.5rem_minmax(0,1fr)_minmax(0,1fr)]"
            >
              <p className="flex flex-wrap gap-x-2">
                <span className="text-ink">{dayText(b.day)}</span>
                <span className="text-muted tabular-nums">{format.span(b)}</span>
              </p>
              <p className="min-w-0 truncate text-ink">
                {room ? (
                  <>
                    <span className="mr-1.5 font-mono text-xs text-muted">{room.code}</span>
                    {format.name(room)}
                  </>
                ) : null}
              </p>
              <p className="min-w-0 truncate text-muted">
                {b.applicant.name}
                <span className="ml-1.5 font-mono text-xs">{b.applicant.username}</span>
              </p>
            </li>
          );
        })}
      </ul>
      {total > items.length ? (
        <p className="mt-1.5 text-xs text-muted">
          {t('schedule.changes.more', { count: total - items.length })}
        </p>
      ) : null}
    </section>
  );
}
