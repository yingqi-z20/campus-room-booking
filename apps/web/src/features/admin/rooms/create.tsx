import type { CatalogResponse, TemplateFamily } from '@rooms/shared/contracts';
import { ArrowLeft } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { isApiError } from '../../../lib/api.ts';
import { errorMessage } from '../../../lib/errors.ts';
import { useTitle } from '../../../lib/hooks.ts';
import { Button, LinkButton } from '../../../ui/button.tsx';
import { Field, Select, Switch } from '../../../ui/field.tsx';
import { Card, ErrorState, Loading, Notice, PageHeader } from '../../../ui/layout.tsx';
import { useCatalog } from '../../rooms/api.ts';
import { useCreateRoom, useTemplates } from './api.ts';
import {
  blankRoom,
  focusFirstInvalid,
  RoomFieldsEditor,
  useDepartmentChoices,
  useRoomValidation,
  useServerFieldErrors,
  type RoomErrors,
} from './room-form.tsx';

export function NewRoomPage() {
  const { t } = useI18n();
  useTitle(t('roomAdmin.form.newTitle'));
  const catalog = useCatalog();
  const templates = useTemplates();
  const failed = catalog.error ?? templates.error;
  return (
    <>
      <PageHeader
        back={<BackLink />}
        title={t('roomAdmin.form.newTitle')}
        description={t('roomAdmin.form.newDescription')}
      />
      {failed ? (
        <ErrorState
          error={failed}
          onRetry={() => {
            void catalog.refetch();
            void templates.refetch();
          }}
        />
      ) : catalog.data && templates.data ? (
        <NewRoomForm catalog={catalog.data} templates={templates.data} />
      ) : (
        <Loading />
      )}
    </>
  );
}

export function BackLink({ to = '/admin/rooms', label }: { to?: string; label?: string }) {
  const { t } = useI18n();
  return (
    <Link
      to={to}
      className="mb-2 inline-flex items-center gap-1 text-sm text-muted hover:text-brand"
    >
      <ArrowLeft className="size-4" aria-hidden />
      {label ?? t('roomAdmin.detail.back')}
    </Link>
  );
}

function NewRoomForm({
  catalog,
  templates,
}: {
  catalog: CatalogResponse;
  templates: TemplateFamily[];
}) {
  const { t } = useI18n();
  const format = useFormat();
  const navigate = useNavigate();
  const form = useRef<HTMLFormElement>(null);
  const departments = useDepartmentChoices(catalog);
  const [draft, setDraft] = useState(() =>
    blankRoom(departments.length === 1 ? departments[0]?.id : ''),
  );
  const [templateId, setTemplateId] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [errors, setErrors] = useState<RoomErrors>({});
  const validate = useRoomValidation();
  const serverErrors = useServerFieldErrors();
  const create = useCreateRoom();

  // Public templates, and those of the room's department.
  const usable = templates.filter(
    (f) => f.latest.departmentId === null || f.latest.departmentId === draft.departmentId,
  );
  const template = usable.some((f) => f.latest.id === templateId) ? templateId : '';
  const publicOnes = usable.filter((f) => f.latest.departmentId === null);
  const ownOnes = usable.filter((f) => f.latest.departmentId !== null);
  const label = (f: TemplateFamily) =>
    f.latest.version > 1
      ? `${format.name(f.latest)} · ${t('roomAdmin.detail.scheduleVersion', { version: f.latest.version })}`
      : format.name(f.latest);

  const submit = async () => {
    const { value, errors: problems } = validate(draft);
    if (!template) problems.templateId = t('common.form.required');
    setErrors(problems);
    if (!value || Object.keys(problems).length > 0) {
      focusFirstInvalid(form.current);
      return;
    }
    try {
      const { id } = await create.mutateAsync({ ...value, templateId: template, enabled });
      toast.success(t('roomAdmin.form.created'));
      void navigate(`/admin/rooms/${id}`);
    } catch (err) {
      const fields = isApiError(err, 'TEMPLATE_NOT_APPLICABLE')
        ? { templateId: errorMessage(err) }
        : serverErrors(err);
      if (fields) {
        setErrors(fields);
        focusFirstInvalid(form.current);
      } else toast.error(errorMessage(err));
    }
  };

  return (
    <form
      ref={form}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!create.isPending) void submit();
      }}
      className="flex flex-col gap-5"
    >
      <Card title={t('roomAdmin.detail.basics')}>
        <RoomFieldsEditor
          draft={draft}
          onChange={setDraft}
          errors={errors}
          catalog={catalog}
          departments={departments}
        />
      </Card>
      <Card title={t('roomAdmin.detail.schedule')}>
        <div className="flex flex-col gap-4">
          {draft.departmentId && usable.length === 0 ? (
            <Notice
              tone="warm"
              action={
                <LinkButton to="/admin/templates" size="sm">
                  {t('roomAdmin.form.templateCreate')}
                </LinkButton>
              }
            >
              {t('roomAdmin.form.templateNone')}
            </Notice>
          ) : (
            <Field
              label={t('roomAdmin.form.template')}
              hint={t('roomAdmin.form.templateHint')}
              error={errors.templateId}
              required
              className="sm:max-w-md"
            >
              {(control) => (
                <Select
                  {...control}
                  value={template}
                  onChange={(e) => setTemplateId(e.target.value)}
                >
                  <option value="">{t('roomAdmin.form.choose')}</option>
                  {ownOnes.length > 0 ? (
                    <optgroup label={t('roomAdmin.form.department')}>
                      {ownOnes.map((f) => (
                        <option key={f.familyId} value={f.latest.id}>
                          {label(f)}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  {publicOnes.length > 0 ? (
                    <optgroup label={t('roomAdmin.form.templatePublic')}>
                      {publicOnes.map((f) => (
                        <option key={f.familyId} value={f.latest.id}>
                          {label(f)}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                </Select>
              )}
            </Field>
          )}
          <div className="sm:max-w-md">
            <Switch
              checked={enabled}
              onChange={setEnabled}
              label={t('roomAdmin.form.enabled')}
              description={t('roomAdmin.form.enabledHint')}
            />
          </div>
        </div>
      </Card>
      <div className="flex justify-end gap-2">
        <LinkButton to="/admin/rooms" variant="ghost">
          {t('roomAdmin.form.cancel')}
        </LinkButton>
        <Button type="submit" variant="primary" loading={create.isPending}>
          {t('roomAdmin.form.create')}
        </Button>
      </div>
    </form>
  );
}
