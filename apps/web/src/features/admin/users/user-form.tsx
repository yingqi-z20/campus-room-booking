import { MAX_PHONE, Phone, type AdminUser, type NamedRef } from '@rooms/shared/contracts';
import { useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { isApiError } from '../../../lib/api.ts';
import { errorMessage } from '../../../lib/errors.ts';
import { Button } from '../../../ui/button.tsx';
import { Modal } from '../../../ui/dialog.tsx';
import { Checkbox, Field, Input, Select, Switch } from '../../../ui/field.tsx';
import { ErrorState, Loading } from '../../../ui/layout.tsx';
import { useCatalog } from '../../rooms/api.ts';
import { focusFirstInvalid } from '../rooms/room-form.tsx';
import { useCreateUser, useSetRoles, useUpdateUser } from './api.ts';

interface Draft {
  username: string;
  name: string;
  email: string;
  phone: string;
  departmentId: string;
}
type Errors = Partial<Record<keyof Draft, string>>;

/** Same rule as the server (identity provider usernames, lower-cased). */
const USERNAME = /^[\p{L}\p{N}._@+-]{1,64}$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FIELDS = new Set<string>(['username', 'name', 'email', 'phone', 'departmentId']);

function useUserValidation() {
  const { t } = useI18n();
  return (d: Draft, creating: boolean): Errors => {
    const errors: Errors = {};
    if (creating) {
      const username = d.username.trim().toLowerCase();
      if (!username) errors.username = t('common.form.required');
      else if (!USERNAME.test(username)) errors.username = t('users.form.invalidUsername');
    }
    if (!d.name.trim()) errors.name = t('common.form.required');
    const email = d.email.trim();
    if (email && !EMAIL.test(email)) errors.email = t('users.form.invalidEmail');
    if (!Phone.safeParse(d.phone).success) errors.phone = t('users.form.invalidPhone');
    return errors;
  };
}

/** Field errors from a rejected save, or null when the error is not about a field. */
function useServerErrors() {
  const { t } = useI18n();
  return (err: unknown): Errors | null => {
    if (isApiError(err, 'DUPLICATE') && err.params.field === 'username') {
      return { username: t('users.form.duplicateUsername') };
    }
    if (isApiError(err, 'VALIDATION_FAILED')) {
      const out: Errors = {};
      for (const issue of err.issues) {
        const key = issue.path.split('.')[0] ?? '';
        if (FIELDS.has(key)) out[key as keyof Draft] ??= t('common.form.invalid');
      }
      if (Object.keys(out).length > 0) return out;
    }
    return null;
  };
}

/** All departments, plus the person's own when the catalog no longer lists it. */
function useDepartments(current: NamedRef | null): NamedRef[] | undefined {
  const catalog = useCatalog();
  const all = catalog.data?.departments;
  if (!all) return undefined;
  return current && !all.some((d) => d.id === current.id) ? [current, ...all] : all;
}

function UserFields({
  draft,
  onChange,
  errors,
  creating,
  departments,
}: {
  draft: Draft;
  onChange: (draft: Draft) => void;
  errors: Errors;
  creating: boolean;
  departments: readonly NamedRef[];
}) {
  const { t } = useI18n();
  const format = useFormat();
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {creating ? (
        <Field
          label={t('users.form.username')}
          hint={t('users.form.usernameHint')}
          required
          error={errors.username}
          className="sm:col-span-2"
        >
          {(control) => (
            <Input
              {...control}
              value={draft.username}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(e) => set({ username: e.target.value })}
            />
          )}
        </Field>
      ) : null}
      <Field label={t('users.form.name')} required error={errors.name}>
        {(control) => (
          <Input
            {...control}
            value={draft.name}
            maxLength={80}
            autoComplete="off"
            onChange={(e) => set({ name: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('users.form.email')} error={errors.email}>
        {(control) => (
          <Input
            {...control}
            type="email"
            value={draft.email}
            maxLength={254}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => set({ email: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('users.form.phone')} hint={t('users.form.phoneHint')} error={errors.phone}>
        {(control) => (
          <Input
            {...control}
            type="tel"
            value={draft.phone}
            maxLength={MAX_PHONE}
            autoComplete="off"
            onChange={(e) => set({ phone: e.target.value })}
          />
        )}
      </Field>
      <Field label={t('users.form.department')} error={errors.departmentId}>
        {(control) => (
          <Select
            {...control}
            value={draft.departmentId}
            onChange={(e) => set({ departmentId: e.target.value })}
          >
            <option value="">{t('users.form.noDepartment')}</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {format.name(d)}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </div>
  );
}

const EMPTY: Draft = { username: '', name: '', email: '', phone: '', departmentId: '' };

/** Adds a person ahead of their first sign-in, then opens their page. */
export function CreateUserDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const create = useCreateUser();
  const departments = useDepartments(null);
  const catalog = useCatalog();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(EMPTY);
  const [errors, setErrors] = useState<Errors>({});
  const validate = useUserValidation();
  const serverErrors = useServerErrors();

  const submit = async () => {
    const problems = validate(draft, true);
    setErrors(problems);
    if (Object.keys(problems).length > 0) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      const user = await create.mutateAsync({
        username: draft.username.trim(),
        name: draft.name.trim(),
        email: draft.email.trim() || null,
        phone: draft.phone.trim() || null,
        departmentId: draft.departmentId || null,
      });
      toast.success(t('users.form.created'));
      onClose();
      void navigate(`/admin/users/${user.id}`);
    } catch (err) {
      const fields = serverErrors(err);
      if (fields) {
        setErrors(fields);
        focusFirstInvalid(form.current);
      } else toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) onClose();
      }}
      title={t('users.form.newTitle')}
      description={t('users.form.newHint')}
      footer={
        <>
          <Button variant="ghost" disabled={create.isPending} onClick={onClose}>
            {t('users.form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={create.isPending}
            disabled={!departments}
          >
            {t('users.form.create')}
          </Button>
        </>
      }
    >
      {departments ? (
        <form
          id={formId}
          ref={form}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!create.isPending) void submit();
          }}
        >
          <UserFields
            draft={draft}
            onChange={setDraft}
            errors={errors}
            creating
            departments={departments}
          />
        </form>
      ) : catalog.isError ? (
        <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
      ) : (
        <Loading />
      )}
    </Modal>
  );
}

/** Edits name, e-mail and department, and enables or disables the account. */
export function EditUserDialog({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const { t } = useI18n();
  const update = useUpdateUser(user.id);
  const departments = useDepartments(user.department);
  const catalog = useCatalog();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<Draft>({
    username: user.username,
    name: user.name,
    email: user.email ?? '',
    phone: user.phone ?? '',
    departmentId: user.department?.id ?? '',
  });
  const [enabled, setEnabled] = useState(user.enabled);
  const [errors, setErrors] = useState<Errors>({});
  const validate = useUserValidation();
  const serverErrors = useServerErrors();

  const submit = async () => {
    const problems = validate(draft, false);
    setErrors(problems);
    if (Object.keys(problems).length > 0) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      const res = await update.mutateAsync({
        name: draft.name.trim(),
        email: draft.email.trim() || null,
        phone: draft.phone.trim() || null,
        departmentId: draft.departmentId || null,
        enabled,
      });
      toast.success(
        t('users.form.saved'),
        res.withdrawn > 0
          ? { description: t('users.form.withdrawn', { count: res.withdrawn }) }
          : undefined,
      );
      onClose();
    } catch (err) {
      const fields = serverErrors(err);
      if (fields) {
        setErrors(fields);
        focusFirstInvalid(form.current);
      } else toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !update.isPending) onClose();
      }}
      title={t('users.form.editTitle')}
      description={
        <>
          {user.name} <span className="font-mono text-xs">{user.username}</span>
        </>
      }
      footer={
        <>
          <Button variant="ghost" disabled={update.isPending} onClick={onClose}>
            {t('users.form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant={user.enabled && !enabled ? 'danger' : 'primary'}
            loading={update.isPending}
            disabled={!departments}
          >
            {t('users.form.save')}
          </Button>
        </>
      }
    >
      {departments ? (
        <form
          id={formId}
          ref={form}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!update.isPending) void submit();
          }}
          className="flex flex-col gap-5"
        >
          <UserFields
            draft={draft}
            onChange={setDraft}
            errors={errors}
            creating={false}
            departments={departments}
          />
          <div className="border-t border-line pt-4">
            <Switch
              checked={enabled}
              onChange={setEnabled}
              label={t('users.form.enabled')}
              description={t('users.form.enabledHint')}
            />
          </div>
        </form>
      ) : catalog.isError ? (
        <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
      ) : (
        <Loading />
      )}
    </Modal>
  );
}

/** University administrator, and the departments administered. */
export function RolesDialog({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const setRoles = useSetRoles(user.id);
  const catalog = useCatalog();
  const formId = useId();
  const [schoolAdmin, setSchoolAdmin] = useState(user.roles.schoolAdmin);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(
    () => new Set(user.roles.departments.map((d) => d.id)),
  );
  const listed = catalog.data?.departments ?? [];
  // Roles in departments the catalog no longer lists stay visible, so they can be removed.
  const departments = [
    ...listed,
    ...user.roles.departments.filter((d) => !listed.some((l) => l.id === d.id)),
  ];

  const submit = async () => {
    try {
      await setRoles.mutateAsync({ schoolAdmin, departmentIds: [...chosen] });
      toast.success(t('users.roles.saved'));
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !setRoles.isPending) onClose();
      }}
      title={t('users.roles.title')}
      description={
        <>
          {user.name} <span className="font-mono text-xs">{user.username}</span>
        </>
      }
      footer={
        <>
          <Button variant="ghost" disabled={setRoles.isPending} onClick={onClose}>
            {t('users.form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={setRoles.isPending}
            disabled={!catalog.data}
          >
            {t('users.form.save')}
          </Button>
        </>
      }
    >
      {catalog.data ? (
        <form
          id={formId}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!setRoles.isPending) void submit();
          }}
          className="flex flex-col gap-5"
        >
          <Switch
            checked={schoolAdmin}
            onChange={setSchoolAdmin}
            label={t('users.roles.schoolAdmin')}
            description={t('users.roles.schoolAdminHint')}
          />
          <fieldset className="border-t border-line pt-4">
            <legend className="float-left w-full text-sm font-medium text-ink">
              {t('users.roles.departments')}
            </legend>
            <p className="clear-left pt-0.5 text-xs leading-relaxed text-muted">
              {t('users.roles.departmentsHint')}
            </p>
            <div className="mt-3 grid max-h-72 gap-2 overflow-y-auto sm:grid-cols-2">
              {departments.map((d) => (
                <Checkbox
                  key={d.id}
                  checked={chosen.has(d.id)}
                  onChange={(on) =>
                    setChosen((prev) => {
                      const next = new Set(prev);
                      if (on) next.add(d.id);
                      else next.delete(d.id);
                      return next;
                    })
                  }
                  label={format.name(d)}
                />
              ))}
            </div>
          </fieldset>
        </form>
      ) : catalog.isError ? (
        <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
      ) : (
        <Loading />
      )}
    </Modal>
  );
}
