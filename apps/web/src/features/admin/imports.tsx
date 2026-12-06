import {
  CSV_UPLOAD_FIELD,
  IMPORT_HEADERS,
  IMPORT_KEY_COLUMN,
  MAX_IMPORT_ROWS,
  ROOM_IMPORT_COLUMNS,
  USER_IMPORT_COLUMNS,
  type ImportIssue,
  type ImportKind,
  type ImportPreview,
  type ImportResult,
  type ImportRow,
} from '@rooms/shared/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, FileUp } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { useCapabilities } from '../../app/session.tsx';
import { useI18n } from '../../i18n/index.ts';
import { api, isApiError } from '../../lib/api.ts';
import { apiUrl } from '../../lib/base.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useSearchPatch, useTitle } from '../../lib/hooks.ts';
import { Badge, type Tone } from '../../ui/badge.tsx';
import { Button, buttonClass, cn } from '../../ui/button.tsx';
import { ConfirmDialog } from '../../ui/dialog.tsx';
import { Segmented } from '../../ui/field.tsx';
import { Card, Notice, PageHeader } from '../../ui/layout.tsx';
import { Pager, Table, Td, Th } from '../../ui/table.tsx';
import { roomKeys } from '../rooms/api.ts';
import { adminKeys } from './api.ts';
import { userKeys } from './users/api.ts';

const PAGE_SIZE = 100;
const OUTCOMES = ['error', 'create', 'update', 'unchanged'] as const;
type Outcome = (typeof OUTCOMES)[number];
const TONE: Record<Outcome, Tone> = {
  create: 'brand',
  update: 'info',
  unchanged: 'muted',
  error: 'danger',
};
const COUNT_LABEL = {
  create: 'imports.countCreate',
  update: 'imports.countUpdate',
  unchanged: 'imports.countUnchanged',
  error: 'imports.countError',
} as const satisfies Record<Outcome, string>;

function upload(kind: ImportKind, step: 'preview' | 'apply', file: File, token?: string) {
  const form = new FormData();
  form.append(CSV_UPLOAD_FIELD, file);
  return api.post<ImportPreview | ImportResult>(
    `/admin/import/${kind}/${step}`,
    form,
    token ? { token } : undefined,
  );
}

function usePreviewImport(kind: ImportKind) {
  return useMutation({
    mutationFn: (file: File) => upload(kind, 'preview', file) as Promise<ImportPreview>,
    meta: { quietErrors: true },
  });
}

function useApplyImport(kind: ImportKind) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ file, token }: { file: File; token: string }) =>
      upload(kind, 'apply', file, token) as Promise<ImportResult>,
    meta: { quietErrors: true },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: kind === 'users' ? userKeys.all : roomKeys.all });
      void qc.invalidateQueries({ queryKey: adminKeys.audit });
    },
  });
}

/** Column names as people know them ("name" of a person is 姓名, not 名称). */
function useColumnLabel(kind: ImportKind) {
  const { t, tr } = useI18n();
  return (column: string) =>
    kind === 'users' && column === 'name' ? t('imports.personName') : tr(`importColumns.${column}`);
}

export function ImportsPage() {
  const { t } = useI18n();
  useTitle(t('imports.title'));
  const caps = useCapabilities();
  const [params, patch] = useSearchPatch();
  // People are imported by university administrators only.
  const kind: ImportKind = caps.schoolAdmin && params.get('kind') === 'users' ? 'users' : 'rooms';
  return (
    <>
      <PageHeader
        title={t('imports.title')}
        description={t('imports.description')}
        actions={
          caps.schoolAdmin ? (
            <Segmented
              label={t('imports.kind')}
              value={kind}
              onChange={(next) => patch({ kind: next === 'rooms' ? null : next })}
              options={[
                { value: 'rooms', label: t('imports.kindRooms') },
                { value: 'users', label: t('imports.kindUsers') },
              ]}
            />
          ) : null
        }
      />
      <div className="flex flex-col gap-5">
        <PrepareCard kind={kind} />
        <ImportFlow key={kind} kind={kind} />
      </div>
    </>
  );
}

function PrepareCard({ kind }: { kind: ImportKind }) {
  const { t } = useI18n();
  const caps = useCapabilities();
  const label = useColumnLabel(kind);
  const columns: readonly string[] = kind === 'users' ? USER_IMPORT_COLUMNS : ROOM_IMPORT_COLUMNS;
  const headers = IMPORT_HEADERS[kind] as Record<string, readonly string[]>;
  const rule = (column: string) => {
    if (column === 'code') return t('imports.ruleRoomCode');
    if (column === 'username') return t('imports.always');
    if (column === 'name')
      return kind === 'rooms' ? t('imports.ruleRoomName') : t('imports.onCreate');
    if (kind === 'users')
      return column === 'department' ? t('imports.ruleDepartment') : t('imports.optional');
    switch (column) {
      case 'campus':
        return t('imports.ruleCampus');
      case 'building':
        return t('imports.ruleBuilding');
      case 'department':
        return t('imports.ruleRoomDepartment');
      case 'capacity':
        return t('imports.ruleCapacity');
      case 'tags':
        return t('imports.ruleTags');
      case 'template':
        return t('imports.ruleTemplate');
      default:
        return t('imports.optional');
    }
  };
  return (
    <Card
      title={t('imports.prepare')}
      actions={
        <a
          href={apiUrl(`/admin/import/${kind}/template.csv`)}
          download
          className={buttonClass('secondary', 'md')}
        >
          <Download className="size-4" aria-hidden />
          {t('imports.template')}
        </a>
      }
      padded={false}
    >
      <div className="space-y-1.5 px-4 py-3 text-sm leading-relaxed text-muted sm:px-5">
        <p>{kind === 'users' ? t('imports.usersHint') : t('imports.roomsHint')}</p>
        {kind === 'rooms' && !caps.schoolAdmin ? <p>{t('imports.roomsScope')}</p> : null}
        <p>{t('imports.limits', { max: MAX_IMPORT_ROWS })}</p>
      </div>
      <Table className="border-t border-line">
        <thead>
          <tr>
            <Th>{t('imports.column')}</Th>
            <Th>{t('imports.headers')}</Th>
            <Th>{t('imports.rule')}</Th>
          </tr>
        </thead>
        <tbody>
          {columns.map((column) => (
            <tr key={column}>
              <Td className="font-medium whitespace-nowrap text-ink first-letter:uppercase">
                {label(column)}
              </Td>
              <Td className="text-muted">{(headers[column] ?? []).join(' / ')}</Td>
              <Td
                className={cn(
                  column === IMPORT_KEY_COLUMN[kind] ? 'text-ink' : 'text-muted',
                  'min-w-48',
                )}
              >
                {rule(column)}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

function ImportFlow({ kind }: { kind: ImportKind }) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [stale, setStale] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [dragging, setDragging] = useState(false);
  const check = usePreviewImport(kind);
  const apply = useApplyImport(kind);

  const choose = (next: File | undefined) => {
    if (!next) return;
    setFile(next);
    setPreview(null);
    setResult(null);
    setStale(false);
    check.mutate(next, {
      onSuccess: setPreview,
      onError: (err) => toast.error(errorMessage(err)),
    });
  };
  const reset = () => {
    setFile(null);
    setPreview(null);
    setResult(null);
    setStale(false);
    check.reset();
    if (input.current) input.current.value = '';
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    choose(e.dataTransfer.files[0]);
  };

  const confirm = async () => {
    if (!file || !preview?.token) return;
    try {
      const done = await apply.mutateAsync({ file, token: preview.token });
      setResult(done);
      setPreview(null);
      toast.success(t('imports.done'), { description: t('imports.doneDetail', done) });
    } catch (err) {
      if (isApiError(err, 'STALE_PLAN') || isApiError(err, 'IMPORT_INVALID')) {
        // Someone changed the data meanwhile: check the file again and show what it would do now.
        setConfirming(false);
        const again = await check.mutateAsync(file).catch(() => null);
        if (again) {
          setPreview(again);
          setStale(true);
        }
        return;
      }
      toast.error(errorMessage(err));
      throw err;
    }
  };

  if (result) {
    return (
      <Card title={t('imports.result')}>
        <Notice
          tone="brand"
          title={t('imports.done')}
          action={
            <div className="flex flex-wrap gap-2">
              <Link
                to={kind === 'users' ? '/admin/users' : '/admin/rooms'}
                className={buttonClass('secondary', 'sm')}
              >
                {kind === 'users' ? t('imports.viewUsers') : t('imports.viewRooms')}
              </Link>
              <Button size="sm" variant="ghost" onClick={reset}>
                {t('imports.another')}
              </Button>
            </div>
          }
        >
          {t('imports.doneDetail', result)}
        </Notice>
      </Card>
    );
  }

  const changes = preview ? preview.counts.create + preview.counts.update : 0;
  const canApply = preview?.token != null && changes > 0;
  return (
    <Card
      title={t('imports.upload')}
      padded={false}
      actions={
        canApply ? <Button onClick={() => setConfirming(true)}>{t('imports.apply')}</Button> : null
      }
    >
      <div className="px-4 py-4 sm:px-5">
        <input
          ref={input}
          type="file"
          accept=".csv,text/csv"
          className="sr-only"
          tabIndex={-1}
          aria-label={t('imports.file')}
          onChange={(e) => choose(e.target.files?.[0])}
        />
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            'flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center text-sm transition-colors sm:flex-row sm:justify-center sm:gap-3',
            dragging ? 'border-brand bg-pale' : 'border-line-strong bg-paper',
          )}
        >
          <FileUp className="size-5 shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 break-all text-muted">
            {file ? t('imports.fileName', { name: file.name }) : t('imports.file')}
          </span>
          <Button
            size="sm"
            variant={file ? 'ghost' : 'secondary'}
            loading={check.isPending}
            onClick={() => input.current?.click()}
          >
            {file ? t('imports.chooseAgain') : t('imports.choose')}
          </Button>
        </div>
        {check.isPending ? (
          <p className="mt-3 text-sm text-muted" role="status">
            {t('imports.checking')}
          </p>
        ) : null}
      </div>
      {preview ? <PreviewView kind={kind} preview={preview} stale={stale} /> : null}
      {preview && file && preview.token ? (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={t('imports.confirmTitle')}
          description={
            kind === 'users'
              ? t('imports.confirmUsers', preview.counts)
              : t('imports.confirmRooms', preview.counts)
          }
          confirmLabel={t('imports.apply')}
          onConfirm={confirm}
        >
          <p className="text-sm text-muted">{t('imports.confirmHint')}</p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

function PreviewView({
  kind,
  preview,
  stale,
}: {
  kind: ImportKind;
  preview: ImportPreview;
  stale: boolean;
}) {
  const { t } = useI18n();
  const label = useColumnLabel(kind);
  const describe = useIssueText(kind);
  const [show, setShow] = useState<Outcome | 'all'>(preview.counts.error > 0 ? 'error' : 'all');
  const [page, setPage] = useState(1);
  const { counts } = preview;
  const rows = show === 'all' ? preview.rows : preview.rows.filter((r) => r.action === show);
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const outcomes = OUTCOMES.filter((o) => counts[o] > 0);
  const filterOptions = [
    { value: 'all' as const, label: t('imports.showAll') },
    ...outcomes.map((o) => ({ value: o, label: `${t(COUNT_LABEL[o])} ${counts[o]}` })),
  ];

  return (
    <div className="border-t border-line">
      <div className="space-y-3 px-4 py-4 sm:px-5">
        {stale ? <Notice tone="warm">{t('imports.stale')}</Notice> : null}
        <dl className="flex flex-wrap gap-x-6 gap-y-2" aria-label={t('imports.result')}>
          {OUTCOMES.map((o) => (
            <div key={o} className="flex items-baseline gap-2">
              <dt className="text-sm text-muted">{t(COUNT_LABEL[o])}</dt>
              <dd
                className={cn(
                  'text-xl font-semibold',
                  o === 'error' && counts.error > 0 ? 'text-danger' : 'text-ink',
                )}
              >
                {counts[o]}
              </dd>
            </div>
          ))}
        </dl>
        {preview.problems.length > 0 ? (
          <Notice tone="danger" title={t('imports.problems')}>
            <ul className="list-disc pl-4">
              {preview.problems.map((p, i) => (
                <li key={i}>{describe(p)}</li>
              ))}
            </ul>
          </Notice>
        ) : counts.error > 0 ? (
          <Notice tone="danger">{t('imports.rowsWithErrors', { count: counts.error })}</Notice>
        ) : counts.create + counts.update === 0 ? (
          <Notice tone="info">{t('imports.nothingToDo')}</Notice>
        ) : (
          <Notice tone="brand">{t('imports.ready')}</Notice>
        )}
        {preview.ignored.length > 0 ? (
          <Notice tone="info">
            {t('imports.ignored', { columns: preview.ignored.join(', ') })}
          </Notice>
        ) : null}
      </div>
      {preview.rows.length > 0 ? (
        <>
          {outcomes.length > 1 ? (
            <div className="flex items-center gap-3 border-t border-line px-4 py-2.5 sm:px-5">
              <span className="text-xs text-muted" aria-hidden>
                {t('imports.show')}
              </span>
              <Segmented
                size="sm"
                label={t('imports.show')}
                value={show}
                onChange={(next) => {
                  setShow(next);
                  setPage(1);
                }}
                options={filterOptions}
              />
            </div>
          ) : null}
          <Table className="border-t border-line">
            <thead>
              <tr>
                <Th className="w-16 text-right">{t('imports.line')}</Th>
                <Th className="first-letter:uppercase">{label(IMPORT_KEY_COLUMN[kind])}</Th>
                <Th>{t('imports.outcome')}</Th>
                <Th>{t('imports.content')}</Th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <PreviewRow
                  key={row.line}
                  row={row}
                  keyColumn={IMPORT_KEY_COLUMN[kind]}
                  label={label}
                  describe={describe}
                />
              ))}
            </tbody>
          </Table>
          {rows.length > PAGE_SIZE ? (
            <div className="border-t border-line">
              <Pager page={page} pageSize={PAGE_SIZE} total={rows.length} onPage={setPage} />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function PreviewRow({
  row,
  keyColumn,
  label,
  describe,
}: {
  row: ImportRow;
  keyColumn: string;
  label: (column: string) => string;
  describe: (issue: ImportIssue) => string;
}) {
  const { t } = useI18n();
  // A new record's key column is set by definition; list the other columns.
  const columns = row.changes
    .filter((c) => row.action !== 'create' || c !== keyColumn)
    .map(label)
    .join(t('imports.separator'));
  return (
    <tr>
      <Td className="text-right text-muted tabular-nums">{row.line}</Td>
      <Td className="font-mono text-xs break-all text-ink">{row.key || '—'}</Td>
      <Td>
        <Badge tone={TONE[row.action]}>{t(COUNT_LABEL[row.action])}</Badge>
      </Td>
      <Td className="min-w-64">
        {row.issues.length > 0 ? (
          <ul className="space-y-0.5 text-danger">
            {row.issues.map((issue, i) => (
              <li key={i}>{describe(issue)}</li>
            ))}
          </ul>
        ) : row.action === 'create' && columns ? (
          <span className="text-muted">{t('imports.sets', { columns })}</span>
        ) : row.action === 'update' && columns ? (
          <span className="text-ink">{t('imports.changes', { columns })}</span>
        ) : (
          <span className="text-faint">—</span>
        )}
      </Td>
    </tr>
  );
}

/** An issue in words, naming the column as the file's reader knows it. */
function useIssueText(kind: ImportKind) {
  const { tr } = useI18n();
  const label = useColumnLabel(kind);
  return (issue: ImportIssue) =>
    tr(`importIssues.${issue.code}`, {
      column: issue.column ? label(issue.column) : '',
      value: issue.value ?? '',
    });
}
