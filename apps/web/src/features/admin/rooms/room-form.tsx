import type {
  AdminRoomDetail,
  CatalogResponse,
  NamedRef,
  UpdateRoomRequest,
} from '@rooms/shared/contracts';
import { useUser } from '../../../app/session.tsx';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { isApiError } from '../../../lib/api.ts';
import { cn } from '../../../ui/button.tsx';
import { Field, Input, Select, Textarea } from '../../../ui/field.tsx';

/** The editable record of a room, as typed. */
export interface RoomDraft {
  code: string;
  name: string;
  nameEn: string;
  campusId: string;
  buildingId: string;
  floor: string;
  departmentId: string;
  capacity: string;
  tagIds: string[];
  description: string;
  descriptionEn: string;
}
export type RoomErrors = Partial<Record<keyof RoomDraft | 'templateId', string>>;
export type RoomFieldsValue = Omit<UpdateRoomRequest, 'revision' | 'enabled' | 'approvedPolicy'>;

export const blankRoom = (departmentId = ''): RoomDraft => ({
  code: '',
  name: '',
  nameEn: '',
  campusId: '',
  buildingId: '',
  floor: '',
  departmentId,
  capacity: '',
  tagIds: [],
  description: '',
  descriptionEn: '',
});

export const draftOfRoom = (r: AdminRoomDetail): RoomDraft => ({
  code: r.code,
  name: r.name,
  nameEn: r.nameEn ?? '',
  campusId: r.campus.id,
  buildingId: r.building.id,
  floor: r.floor ?? '',
  departmentId: r.department.id,
  capacity: String(r.capacity),
  tagIds: r.tags.map((t) => t.id),
  description: r.description,
  descriptionEn: r.descriptionEn ?? '',
});

/** The room's current record, to send back unchanged with another change (enabling). */
export const fieldsOf = (r: AdminRoomDetail): RoomFieldsValue => ({
  code: r.code,
  name: r.name,
  nameEn: r.nameEn,
  campusId: r.campus.id,
  buildingId: r.building.id,
  departmentId: r.department.id,
  floor: r.floor,
  capacity: r.capacity,
  description: r.description,
  descriptionEn: r.descriptionEn,
  tagIds: r.tags.map((t) => t.id),
});

/** Codes of rooms and catalog entries, as the server checks them. */
export const CODE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;
export const MAX_CAPACITY = 100_000;

/** Checks a draft the way the server will; returns the request fields or the problems. */
export function useRoomValidation() {
  const { t } = useI18n();
  return (d: RoomDraft): { value: RoomFieldsValue | null; errors: RoomErrors } => {
    const errors: RoomErrors = {};
    const required = t('common.form.required');
    const code = d.code.trim();
    if (!code) errors.code = required;
    else if (!CODE.test(code)) errors.code = t('roomAdmin.form.invalidCode');
    if (!d.name.trim()) errors.name = required;
    if (!d.campusId) errors.campusId = required;
    if (!d.buildingId) errors.buildingId = required;
    if (!d.departmentId) errors.departmentId = required;
    const capacity = Number(d.capacity.trim());
    if (!d.capacity.trim()) errors.capacity = required;
    else if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
      errors.capacity = t('roomAdmin.form.invalidNumber', { min: 1, max: MAX_CAPACITY });
    }
    if (Object.keys(errors).length > 0) return { value: null, errors };
    return {
      errors,
      value: {
        code,
        name: d.name.trim(),
        nameEn: d.nameEn.trim() || null,
        campusId: d.campusId,
        buildingId: d.buildingId,
        departmentId: d.departmentId,
        floor: d.floor.trim() || null,
        capacity,
        description: d.description.trim(),
        descriptionEn: d.descriptionEn.trim() || null,
        tagIds: d.tagIds,
      },
    };
  };
}

/** Field problems the server reported, or null when the error is not about a field. */
export function useServerFieldErrors() {
  const { t } = useI18n();
  return (err: unknown): RoomErrors | null => {
    if (isApiError(err, 'DUPLICATE') && err.params.field === 'code') {
      return { code: t('roomAdmin.form.duplicateCode') };
    }
    if (isApiError(err, 'VALIDATION_FAILED') && err.issues.length > 0) {
      const out: RoomErrors = {};
      for (const issue of err.issues) {
        const key = issue.path.split('.')[0] as keyof RoomErrors;
        out[key] ??= t('common.form.invalid');
      }
      return out;
    }
    return null;
  };
}

/** Departments the viewer may put rooms in. */
export function useDepartmentChoices(catalog: CatalogResponse | undefined): NamedRef[] {
  const roles = useUser()?.roles;
  if (!roles) return [];
  return roles.schoolAdmin ? (catalog?.departments ?? []) : roles.departments;
}

/** Moves focus to the first field marked invalid inside `root`. */
export function focusFirstInvalid(root: HTMLElement | null) {
  requestAnimationFrame(() => {
    root?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  });
}

export function RoomFieldsEditor({
  draft,
  onChange,
  errors,
  catalog,
  departments,
}: {
  draft: RoomDraft;
  onChange: (draft: RoomDraft) => void;
  errors: RoomErrors;
  catalog: CatalogResponse;
  departments: readonly NamedRef[];
}) {
  const { t } = useI18n();
  const format = useFormat();
  const set = (patch: Partial<RoomDraft>) => onChange({ ...draft, ...patch });
  const buildings = catalog.buildings.filter((b) => b.campusId === draft.campusId);
  const choose = <option value="">{t('roomAdmin.form.choose')}</option>;

  return (
    <div className="grid gap-x-4 gap-y-4 sm:grid-cols-2">
      <Field
        label={t('roomAdmin.form.code')}
        hint={t('roomAdmin.form.codeHint')}
        error={errors.code}
        required
      >
        {(control) => (
          <Input
            {...control}
            value={draft.code}
            maxLength={64}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
            onChange={(e) => set({ code: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('roomAdmin.form.capacity')} error={errors.capacity} required>
        {(control) => (
          <div className="flex items-center gap-2">
            <Input
              {...control}
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_CAPACITY}
              step={1}
              value={draft.capacity}
              onChange={(e) => set({ capacity: e.target.value })}
              className="w-32"
            />
            <span className="text-sm text-muted">{t('roomAdmin.form.people')}</span>
          </div>
        )}
      </Field>
      <Field label={t('roomAdmin.form.name')} error={errors.name} required>
        {(control) => (
          <Input
            {...control}
            value={draft.name}
            maxLength={80}
            onChange={(e) => set({ name: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('roomAdmin.form.nameEn')} hint={t('roomAdmin.form.nameEnHint')}>
        {(control) => (
          <Input
            {...control}
            value={draft.nameEn}
            maxLength={120}
            lang="en"
            onChange={(e) => set({ nameEn: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('roomAdmin.form.campus')} error={errors.campusId} required>
        {(control) => (
          <Select
            {...control}
            value={draft.campusId}
            onChange={(e) => {
              const campusId = e.target.value;
              const keep = catalog.buildings.some(
                (b) => b.id === draft.buildingId && b.campusId === campusId,
              );
              set({ campusId, buildingId: keep ? draft.buildingId : '' });
            }}
          >
            {choose}
            {catalog.campuses.map((c) => (
              <option key={c.id} value={c.id}>
                {format.name(c)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label={t('roomAdmin.form.building')} error={errors.buildingId} required>
        {(control) => (
          <Select
            {...control}
            value={draft.buildingId}
            disabled={!draft.campusId}
            onChange={(e) => set({ buildingId: e.target.value })}
          >
            {choose}
            {buildings.map((b) => (
              <option key={b.id} value={b.id}>
                {format.name(b)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label={t('roomAdmin.form.floor')} hint={t('roomAdmin.form.floorHint')}>
        {(control) => (
          <Input
            {...control}
            value={draft.floor}
            maxLength={20}
            onChange={(e) => set({ floor: e.target.value })}
            className="w-32"
          />
        )}
      </Field>
      <Field
        label={t('roomAdmin.form.department')}
        hint={t('roomAdmin.form.departmentHint')}
        error={errors.departmentId}
        required
      >
        {(control) => (
          <Select
            {...control}
            value={draft.departmentId}
            onChange={(e) => set({ departmentId: e.target.value })}
          >
            {departments.length === 1 ? null : choose}
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {format.name(d)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <fieldset className="sm:col-span-2">
        <legend className="mb-1.5 text-sm font-medium text-ink">{t('roomAdmin.form.tags')}</legend>
        {catalog.tags.length === 0 ? (
          <p className="text-sm text-muted">{t('roomAdmin.form.tagsNone')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {catalog.tags.map((tag) => {
              const on = draft.tagIds.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    set({
                      tagIds: on
                        ? draft.tagIds.filter((id) => id !== tag.id)
                        : [...draft.tagIds, tag.id],
                    })
                  }
                  className={cn(
                    'rounded-full border px-3 py-1 text-sm transition-colors',
                    on
                      ? 'border-brand bg-pale font-medium text-brand'
                      : 'border-line-strong text-muted hover:border-muted hover:text-ink',
                  )}
                >
                  {format.name(tag)}
                </button>
              );
            })}
          </div>
        )}
      </fieldset>
      <Field label={t('roomAdmin.form.description')} className="sm:col-span-2">
        {(control) => (
          <Textarea
            {...control}
            rows={4}
            value={draft.description}
            maxLength={2500}
            onChange={(e) => set({ description: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('roomAdmin.form.descriptionEn')} className="sm:col-span-2">
        {(control) => (
          <Textarea
            {...control}
            rows={3}
            lang="en"
            value={draft.descriptionEn}
            maxLength={2500}
            onChange={(e) => set({ descriptionEn: e.target.value })}
          />
        )}
      </Field>
    </div>
  );
}
