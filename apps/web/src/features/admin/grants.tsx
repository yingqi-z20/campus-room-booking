import {
  MAX_GRANT_PAIRS,
  type CatalogResponse,
  type GrantPlan,
  type Person,
  type RoomSummary,
} from '@rooms/shared/contracts';
import { useQueries } from '@tanstack/react-query';
import { Check, Plus, X } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { Badge, type Tone } from '../../ui/badge.tsx';
import { Button, cn } from '../../ui/button.tsx';
import { Segmented } from '../../ui/field.tsx';
import { Card, ErrorState, Loading, Notice, PageHeader } from '../../ui/layout.tsx';
import { useCatalog, useRooms } from '../rooms/api.ts';
import { RoomPicker } from './room-picker.tsx';
import { adminRoomQuery } from './rooms/api.ts';
import { UserCombobox } from './user-combobox.tsx';
import { useAdminUser, useApplyGrants, usePlanGrants } from './users/api.ts';

// Limits of one change; the server checks the same.
const MAX_ROOMS = 150;
const MAX_PEOPLE = 100;
/** Current managers are looked up room by room, so only for a few rooms. */
const MAX_LOOKUP = 12;

type Action = 'grant' | 'revoke';
type Chosen = Person & { enabled?: boolean };
interface Planned {
  key: string;
  action: Action;
  roomIds: string[];
  userIds: string[];
  plan: GrantPlan;
}

export function GrantsPage() {
  const { t } = useI18n();
  useTitle(t('grants.title'));
  const [params] = useSearchParams();
  // Links from a room or a person bring them along.
  const rooms = [...new Set(params.getAll('roomId').filter(isId))].slice(0, 100).join(',');
  const user = params.get('userId');
  const userId = user && isId(user) ? user : '';
  return (
    <>
      <PageHeader title={t('grants.title')} description={t('grants.description')} />
      <Loader key={`${rooms}|${userId}`} roomIds={rooms ? rooms.split(',') : []} userId={userId} />
    </>
  );
}

function Loader({ roomIds, userId }: { roomIds: string[]; userId: string }) {
  const seedRooms = useRooms(
    { page: 1, pageSize: 100, scope: 'editable', ids: roomIds },
    { enabled: roomIds.length > 0 },
  );
  const seedUser = useAdminUser(userId, { enabled: userId !== '' });
  const catalog = useCatalog();
  if (seedRooms.isError) {
    return <ErrorState error={seedRooms.error} onRetry={() => void seedRooms.refetch()} />;
  }
  if (catalog.isError) {
    return <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />;
  }
  // A person link that no longer resolves just starts with nobody.
  const waiting =
    (roomIds.length > 0 && !seedRooms.data) ||
    (userId !== '' && seedUser.isPending) ||
    !catalog.data;
  if (waiting || !catalog.data) return <Loading />;
  const u = seedUser.data;
  return (
    <GrantForm
      initialRooms={roomIds.length > 0 ? (seedRooms.data?.items ?? []) : []}
      initialPeople={
        u ? [{ id: u.id, name: u.name, username: u.username, enabled: u.enabled }] : []
      }
      catalog={catalog.data}
    />
  );
}

function GrantForm({
  initialRooms,
  initialPeople,
  catalog,
}: {
  initialRooms: readonly RoomSummary[];
  initialPeople: readonly Chosen[];
  catalog: CatalogResponse;
}) {
  const { t } = useI18n();
  const latest = useRef(0);
  const [rooms, setRooms] = useState(initialRooms);
  const [people, setPeople] = useState(initialPeople);
  const [action, setAction] = useState<Action>('grant');
  const [tried, setTried] = useState(false);
  const [planned, setPlanned] = useState<Planned | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const plan = usePlanGrants();
  const apply = useApplyGrants();
  const chosenPeople = useMemo(() => new Set(people.map((p) => p.id)), [people]);

  const roomIds = rooms.map((r) => r.id);
  const userIds = people.map((p) => p.id);
  const pairs = roomIds.length * userIds.length;
  const roomsError = rooms.length === 0 ? t('grants.needRooms') : undefined;
  const peopleError =
    people.length === 0
      ? t('grants.needPeople')
      : pairs > MAX_GRANT_PAIRS
        ? t('grants.tooManyPairs', { max: MAX_GRANT_PAIRS })
        : action === 'grant' && people.some((p) => p.enabled === false)
          ? t('grants.disabledPeople')
          : undefined;
  const ready = !roomsError && !peopleError;
  const key = ready ? JSON.stringify([action, roomIds, userIds]) : null;
  const current = planned && planned.key === key ? planned : null;
  const failed = failure && failure.key === key ? failure.error : null;

  const addPeople = (more: readonly Chosen[]) => {
    const fresh = more.filter((p) => !chosenPeople.has(p.id));
    const room = Math.max(MAX_PEOPLE - people.length, 0);
    if (fresh.length > room) toast.warning(t('grants.tooManyPeople', { max: MAX_PEOPLE }));
    if (fresh.length > 0 && room > 0) setPeople([...people, ...fresh.slice(0, room)]);
  };

  /** Asks for a preview; only the latest answer counts. */
  const runPlan = async (request: Omit<Planned, 'key' | 'plan'>) => {
    const k = JSON.stringify([request.action, request.roomIds, request.userIds]);
    latest.current += 1;
    const mine = latest.current;
    try {
      const result = await plan.mutateAsync(request);
      if (mine !== latest.current) return null;
      setPlanned({ ...request, key: k, plan: result });
      setFailure(null);
      return result;
    } catch (error) {
      if (mine === latest.current) setFailure({ key: k, error });
      return null;
    }
  };

  const preview = () => {
    setTried(true);
    if (ready) void runPlan({ action, roomIds, userIds });
  };

  const confirm = async () => {
    if (!current) return;
    try {
      const { changed } = await apply.mutateAsync({
        action: current.action,
        roomIds: current.roomIds,
        userIds: current.userIds,
        token: current.plan.token,
      });
      toast.success(
        current.action === 'grant'
          ? t('grants.granted', { count: changed })
          : t('grants.revoked', { count: changed }),
      );
      setPlanned(null);
      setPeople([]);
      setTried(false);
    } catch (err) {
      if (isApiError(err, 'STALE_PLAN')) {
        if (await runPlan(current)) toast.warning(t('grants.replanned'));
      } else toast.error(problemText(err));
    }
  };

  const problemText = (err: unknown) =>
    isApiError(err, 'INVALID_REFERENCE') && err.params.field === 'userIds'
      ? t('grants.invalidPeople')
      : errorMessage(err);

  return (
    <div className="flex flex-col gap-5">
      <RoomPicker
        rooms={rooms}
        onChange={setRooms}
        catalog={catalog}
        max={MAX_ROOMS}
        error={tried ? roomsError : undefined}
      />

      <Card
        title={t('grants.people')}
        description={t('grants.peopleHint', { max: MAX_PEOPLE })}
        actions={
          people.length > 0 ? (
            <>
              <span className="text-sm text-muted">
                {t('grants.personCount', { count: people.length })}
              </span>
              <Button size="sm" variant="quiet" onClick={() => setPeople([])}>
                {t('grants.clearPeople')}
              </Button>
            </>
          ) : null
        }
      >
        <div className="flex flex-col gap-3">
          <div className="sm:max-w-md">
            <UserCombobox
              exclude={chosenPeople}
              enabledOnly={action === 'grant'}
              invalid={tried && peopleError !== undefined}
              placeholder={t('grants.addPerson')}
              onChoose={(u) =>
                addPeople([{ id: u.id, name: u.name, username: u.username, enabled: u.enabled }])
              }
            />
            {tried && peopleError ? (
              <p className="mt-1.5 text-xs text-danger" role="alert">
                {peopleError}
              </p>
            ) : null}
          </div>
          {people.length === 0 ? (
            <p className="text-sm text-muted">{t('grants.noPeople')}</p>
          ) : (
            <ul
              aria-label={t('grants.people')}
              className="flex max-h-56 flex-wrap gap-1.5 overflow-y-auto"
            >
              {people.map((p) => (
                <li
                  key={p.id}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-paper py-1 pr-1 pl-2 text-sm"
                >
                  <span className="min-w-0 truncate text-ink">{p.name}</span>
                  <span className="font-mono text-xs text-muted">{p.username}</span>
                  {p.enabled === false ? (
                    <span className="text-xs text-danger">{t('admin.common.disabled')}</span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setPeople(people.filter((x) => x.id !== p.id))}
                    aria-label={t('grants.removePerson', { name: `${p.name} ${p.username}` })}
                    className="rounded p-0.5 text-muted hover:bg-pale hover:text-ink"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      {rooms.length > 0 ? (
        <CurrentManagers rooms={rooms} chosen={chosenPeople} onAdd={(p) => addPeople([p])} />
      ) : null}

      <Card title={t('grants.action')}>
        <div className="flex flex-col items-start gap-3">
          <Segmented
            label={t('grants.action')}
            value={action}
            onChange={setAction}
            options={[
              { value: 'grant', label: t('grants.grant') },
              { value: 'revoke', label: t('grants.revoke') },
            ]}
          />
          <p className="text-sm leading-relaxed text-muted">
            {action === 'grant' ? t('grants.grantHint') : t('grants.revokeHint')}
          </p>
          {pairs > 0 ? (
            <p className={cn('text-sm', pairs > MAX_GRANT_PAIRS ? 'text-danger' : 'text-muted')}>
              {t('grants.pairs', { count: pairs })}
            </p>
          ) : null}
        </div>
      </Card>

      {failed ? <Notice tone="danger">{problemText(failed)}</Notice> : null}
      {current ? (
        <PlanCard
          planned={current}
          busy={plan.isPending}
          applying={apply.isPending}
          onApply={() => void confirm()}
          onCancel={() => setPlanned(null)}
        />
      ) : (
        <div>
          <Button variant="primary" loading={plan.isPending} onClick={preview}>
            {t('grants.preview')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** What a grant change would do, pair by pair, with the button that applies it. */
function PlanCard({
  planned: p,
  busy,
  applying,
  onApply,
  onCancel,
}: {
  planned: Planned;
  busy: boolean;
  applying: boolean;
  onApply: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const { changes, rows } = p.plan;
  const same = rows.length - changes;
  // Pairs that change first, each group in the server's order (room code, username).
  const ordered = [...rows.filter((r) => r.changes), ...rows.filter((r) => !r.changes)];
  const status = (r: GrantPlan['rows'][number]): [Tone, string] =>
    p.action === 'grant'
      ? r.changes
        ? ['brand', t('grants.willGrant')]
        : ['muted', t('grants.alreadyGranted')]
      : r.changes
        ? ['danger', t('grants.willRevoke')]
        : ['muted', t('grants.notGranted')];
  return (
    <Card title={t('grants.planTitle')} description={t('grants.planHint')}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-ink">
          {[
            t('grants.changeCount', { count: changes }),
            same > 0 ? t('grants.unchanged', { count: same }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {changes === 0 ? <Notice tone="brand">{t('grants.nothing')}</Notice> : null}
        <ul
          aria-label={t('grants.planTitle')}
          className="max-h-96 divide-y divide-line overflow-y-auto rounded-lg border border-line"
        >
          {ordered.map((r) => {
            const [tone, label] = status(r);
            return (
              <li
                key={`${r.room.id}|${r.user.id}`}
                className="grid gap-x-4 gap-y-1 px-3 py-2 text-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-center"
              >
                <p className="min-w-0 truncate text-ink">
                  <span className="mr-1.5 font-mono text-xs text-muted">{r.room.code}</span>
                  {format.name(r.room)}
                </p>
                <p className="min-w-0 truncate text-ink">
                  {r.user.name}
                  <span className="ml-1.5 font-mono text-xs text-muted">{r.user.username}</span>
                </p>
                <div>
                  <Badge tone={tone}>{label}</Badge>
                </div>
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={p.action === 'revoke' ? 'danger' : 'primary'}
            disabled={changes === 0 || busy}
            loading={applying}
            onClick={onApply}
          >
            {p.action === 'grant' ? t('grants.applyGrant') : t('grants.applyRevoke')}
          </Button>
          <Button variant="quiet" disabled={applying} onClick={onCancel}>
            {t('common.actions.cancel')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** Who already manages the chosen rooms; a click adds the person to the list. */
function CurrentManagers({
  rooms,
  chosen,
  onAdd,
}: {
  rooms: readonly RoomSummary[];
  chosen: ReadonlySet<string>;
  onAdd: (person: Person) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const shown = rooms.slice(0, MAX_LOOKUP);
  const details = useQueries({ queries: shown.map((r) => adminRoomQuery(r.id)) });
  return (
    <Card title={t('grants.current')} description={t('grants.currentHint')}>
      {rooms.length > MAX_LOOKUP ? (
        <p className="text-sm text-muted">{t('grants.currentTooMany', { max: MAX_LOOKUP })}</p>
      ) : (
        <ul aria-label={t('grants.current')} className="-my-2 divide-y divide-line">
          {shown.map((room, i) => {
            const detail = details[i];
            const managers = detail?.data?.managers;
            return (
              <li
                key={room.id}
                className="flex flex-col gap-1.5 py-2.5 sm:flex-row sm:items-start sm:gap-4"
              >
                <p className="min-w-0 text-sm text-ink sm:w-56 sm:shrink-0 sm:pt-1">
                  <span className="mr-1.5 font-mono text-xs text-muted">{room.code}</span>
                  {format.name(room)}
                </p>
                <div className="flex min-w-0 flex-wrap gap-1.5">
                  {detail?.isError ? (
                    <span className="pt-1 text-sm text-danger">{errorMessage(detail.error)}</span>
                  ) : !managers ? (
                    <span className="pt-1 text-sm text-faint">…</span>
                  ) : managers.length === 0 ? (
                    <span className="pt-1 text-sm text-faint">{t('grants.currentNone')}</span>
                  ) : (
                    managers.map((m) => {
                      const added = chosen.has(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          disabled={added}
                          onClick={() => onAdd(m)}
                          aria-label={
                            added
                              ? `${m.name} ${m.username}`
                              : t('grants.addFromCurrent', { name: `${m.name} ${m.username}` })
                          }
                          className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink transition-colors hover:border-brand disabled:cursor-default disabled:border-brand/40 disabled:bg-pale"
                        >
                          <span className="min-w-0 truncate">{m.name}</span>
                          <span className="font-mono text-xs text-muted">{m.username}</span>
                          {added ? (
                            <Check className="size-3.5 text-brand" aria-hidden />
                          ) : (
                            <Plus className="size-3.5 text-muted" aria-hidden />
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
