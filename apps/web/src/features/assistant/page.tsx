import { mondayOf } from '@rooms/shared';
import { AssistantClarifyReply, AssistantInfoReply } from '@rooms/shared/contracts';
import type {
  AssistantOption,
  AssistantQuery,
  AssistantReply,
  AssistantRequest,
} from '@rooms/shared/contracts';
import {
  ArrowRight,
  Check,
  Clock,
  ListChecks,
  LoaderCircle,
  MapPin,
  MessagesSquare,
  Plus,
  SendHorizontal,
  SquarePen,
  Users,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { NotFound } from '../../app/guards.tsx';
import { useSite, useUser } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { assistantStorageKey, onTabStateReset, tabStateVersion } from '../../lib/tab-state.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, LinkButton, cn } from '../../ui/button.tsx';
import { Textarea } from '../../ui/field.tsx';
import { Notice, PageHeader } from '../../ui/layout.tsx';
import { Rating } from '../../ui/stars.tsx';
import {
  CART_LIMIT,
  coveringRow,
  loadDraft,
  saveDraft,
  toggleSlot,
  useCart,
} from '../booking/cart.ts';
import { useLocationOf, type RoomLinkState } from '../rooms/room-page.tsx';
import { useAskAssistant } from './api.ts';
import { conversationHistory, historyTurn } from './history.ts';
import { InfoCards } from './info-cards.tsx';

type Turn =
  | { id: number; role: 'user'; text: string }
  | { id: number; role: 'assistant'; reply: AssistantReply };

type SearchResult = Extract<AssistantReply, { kind: 'results' }>;

function resultHeading(t: ReturnType<typeof useI18n>['t'], reply: SearchResult): string {
  if (reply.options.length > 0) return t('assistant.results', { count: reply.options.length });
  return t(reply.unconfirmed ? 'assistant.unconfirmed' : 'assistant.noResults');
}

function clarifyMessage(t: ReturnType<typeof useI18n>['t'], reply: AssistantClarifyReply): string {
  if (reply.message) return reply.message;
  if (reply.detail?.reason === 'reversedBookingDates') {
    const { from, to } = reply.detail;
    return t('assistant.reversedBookingDates', { from, to });
  }
  if (reply.detail?.reason === 'endOfBookings') {
    return t('assistant.endOfBookings', { page: reply.detail.lastPage });
  }
  if (reply.detail?.reason === 'noMatchingBookings') return t('assistant.noMatchingBookings');
  if (reply.detail?.reason === 'endOfNotifications') return t('assistant.endOfNotifications');
  if (reply.detail?.reason === 'itemOutOfRange') {
    const { count } = reply.detail;
    return count ? t('assistant.itemOutOfRange', { count }) : t('assistant.emptyPreviousList');
  }
  return t('assistant.clarifyFallback');
}

/** Turns kept on screen and in this tab; the server reads only the last few. */
const MAX_TURNS = 20;
const MAX_MESSAGE = 1000;
const PENDING_ID = 'assistant-pending';

let lastId = 0;
const nextId = () => ++lastId;

const isReply = (value: unknown): value is AssistantReply => {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as { kind?: unknown; message?: unknown; query?: unknown; options?: unknown };
  if (r.kind === 'clarify') return AssistantClarifyReply.safeParse(value).success;
  if (r.kind === 'info') return AssistantInfoReply.safeParse(value).success;
  return (
    r.kind === 'results' &&
    typeof r.query === 'object' &&
    r.query !== null &&
    Array.isArray(r.options)
  );
};

/** Replies stored by an earlier version lack the explanation and the keywords. */
function upgrade(reply: AssistantReply): AssistantReply {
  if (reply.kind !== 'results') return reply;
  const old = reply as Partial<typeof reply>;
  return {
    ...reply,
    message: typeof old.message === 'string' ? old.message : null,
    query: {
      ...reply.query,
      keywords: Array.isArray(old.query?.keywords) ? reply.query.keywords : [],
    },
  };
}

/** The conversation survives a visit to a room page and a reload, in this tab only. */
function loadTurns(userId: string): Turn[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(assistantStorageKey(userId)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .flatMap((value): Turn[] => {
        const turn = value as { role?: unknown; text?: unknown; reply?: unknown } | null;
        if (turn?.role === 'user' && typeof turn.text === 'string' && turn.text) {
          return [{ id: nextId(), role: 'user', text: turn.text.slice(0, MAX_MESSAGE) }];
        }
        if (turn?.role === 'assistant' && isReply(turn.reply)) {
          return [{ id: nextId(), role: 'assistant', reply: upgrade(turn.reply) }];
        }
        return [];
      })
      .slice(-MAX_TURNS);
  } catch {
    return [];
  }
}

function saveTurns(userId: string, turns: readonly Turn[]) {
  try {
    const key = assistantStorageKey(userId);
    if (turns.length === 0) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(turns));
  } catch {
    // Storage full or unavailable: the conversation lasts until the page is left.
  }
}

function historyOf(
  turns: readonly Turn[],
  t: ReturnType<typeof useI18n>['t'],
): Pick<AssistantRequest, 'history' | 'earlierLists'> {
  return conversationHistory(
    turns.map((turn) => {
      if (turn.role === 'user') return { role: 'user', content: turn.text };
      const fallback =
        turn.reply.kind === 'clarify' ? clarifyMessage(t, turn.reply) : t('assistant.unconfirmed');
      return historyTurn(turn.reply, fallback);
    }),
  );
}

/** Carries the head count into the booking form, unless the person has filled it in. */
function prefillAttendees(attendees: number) {
  if (attendees <= 1) return;
  const draft = loadDraft();
  if (!draft.attendees.trim()) saveDraft({ ...draft, attendees: String(attendees) });
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function AssistantPage() {
  const site = useSite();
  const user = useUser();
  const version = useSyncExternalStore(onTabStateReset, tabStateVersion);
  return site.assistant && user ? (
    <Assistant key={`${user.id}:${version}`} userId={user.id} version={version} />
  ) : (
    <NotFound />
  );
}

function Assistant({ userId, version }: { userId: string; version: number }) {
  const { t } = useI18n();
  useTitle(t('assistant.title'));
  const ask = useAskAssistant();
  const [turns, setTurns] = useState<Turn[]>(() => loadTurns(userId));
  const [text, setText] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollTo = useRef<string | null>(null);

  useEffect(() => {
    if (version === tabStateVersion()) saveTurns(userId, turns);
  }, [turns, userId, version]);

  // The waiting message, then the new exchange from its question, comes into view.
  useEffect(() => {
    const id = scrollTo.current;
    if (!id) return;
    scrollTo.current = null;
    document.getElementById(id)?.scrollIntoView({
      block: id === PENDING_ID ? 'nearest' : 'start',
      behavior: reducedMotion() ? 'auto' : 'smooth',
    });
  }, [turns, pending]);

  const send = async (
    presetMessage?: string,
    lookup?: Pick<AssistantRequest, 'roomInfo' | 'bookingInfo'>,
    context: readonly Turn[] = turns,
  ) => {
    const message = (presetMessage ?? text).trim().slice(0, MAX_MESSAGE);
    if (!message || ask.isPending) return;
    setError(null);
    setPending(message);
    if (presetMessage === undefined) setText('');
    setAnnouncement(t('assistant.thinking'));
    scrollTo.current = PENDING_ID;
    try {
      const reply = await ask.mutateAsync({ message, ...lookup, ...historyOf(context, t) });
      if (version !== tabStateVersion()) return;
      const question: Turn = { id: nextId(), role: 'user', text: message };
      const answer: Turn = { id: nextId(), role: 'assistant', reply };
      setTurns((prev) => [...prev, question, answer].slice(-MAX_TURNS));
      setAnnouncement(
        reply.kind === 'clarify'
          ? clarifyMessage(t, reply)
          : [
              reply.message,
              reply.kind === 'info'
                ? t(`assistant.info.${reply.facts.topic}`)
                : resultHeading(t, reply),
            ]
              .filter(Boolean)
              .join(' '),
      );
      scrollTo.current = `turn-${question.id}`;
    } catch (err) {
      if (presetMessage === undefined) setText((current) => current || text);
      setError(t('assistant.failed', { message: errorMessage(err) }));
      setAnnouncement('');
    } finally {
      setPending(null);
    }
  };

  const restart = () => {
    setTurns([]);
    setError(null);
    setAnnouncement('');
    inputRef.current?.focus();
  };

  return (
    <div className="mx-auto w-full max-w-4xl">
      <PageHeader
        title={t('assistant.title')}
        description={t('assistant.description')}
        actions={
          turns.length > 0 ? (
            <Button
              icon={<SquarePen className="size-4" aria-hidden />}
              disabled={ask.isPending}
              onClick={restart}
            >
              {t('assistant.newChat')}
            </Button>
          ) : null
        }
      />
      <div role="status" className="sr-only">
        {announcement}
      </div>
      {turns.length === 0 && pending === null ? (
        <Intro busy={ask.isPending} onPick={(example) => void send(example)} />
      ) : (
        <ol className="flex flex-col gap-5" aria-label={t('assistant.conversation')}>
          {turns.map((turn, index) => {
            if (turn.role === 'user') {
              return <Question key={turn.id} id={`turn-${turn.id}`} text={turn.text} />;
            }
            const { reply } = turn;
            return (
              <Answer key={turn.id}>
                {reply.kind === 'clarify' ? (
                  <Bubble>{clarifyMessage(t, reply)}</Bubble>
                ) : reply.kind === 'info' ? (
                  <div className="flex flex-col gap-3">
                    {reply.message && <Bubble>{reply.message}</Bubble>}
                    <InfoCards
                      facts={reply.facts}
                      query={reply.query}
                      busy={ask.isPending}
                      onLookup={(message, lookup) =>
                        void send(message, lookup, turns.slice(0, index + 1))
                      }
                    />
                  </div>
                ) : (
                  <Results reply={reply} />
                )}
              </Answer>
            );
          })}
          {pending !== null ? (
            <>
              <Question text={pending} />
              <Answer id={PENDING_ID}>
                <Bubble>
                  <span className="inline-flex items-center gap-2 text-muted">
                    <LoaderCircle
                      className="size-4 animate-spin motion-reduce:animate-none"
                      aria-hidden
                    />
                    {t('assistant.thinking')}
                  </span>
                </Bubble>
              </Answer>
            </>
          ) : null}
        </ol>
      )}
      <Composer
        text={text}
        onText={setText}
        onSend={() => void send()}
        busy={ask.isPending}
        error={error}
        inputRef={inputRef}
      />
    </div>
  );
}

function Intro({ busy, onPick }: { busy: boolean; onPick: (example: string) => void }) {
  const { t } = useI18n();
  const id = useId();
  const examples = [
    t('assistant.intro.example1'),
    t('assistant.intro.example2'),
    t('assistant.intro.example3'),
    t('assistant.intro.example4'),
  ];
  return (
    <section
      aria-labelledby={id}
      className="rounded-xl border border-line bg-surface px-4 py-5 sm:px-6 sm:py-6"
    >
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-pale text-brand">
          <MessagesSquare className="size-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 id={id} className="text-base font-semibold text-ink">
            {t('assistant.intro.title')}
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">{t('assistant.intro.body')}</p>
        </div>
      </div>
      <p className="mt-5 text-xs font-medium text-muted">{t('assistant.intro.examples')}</p>
      <ul className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {examples.map((example) => (
          <li key={example}>
            <button
              type="button"
              disabled={busy}
              onClick={() => onPick(example)}
              className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-left text-sm text-ink transition-colors hover:border-brand/40 hover:bg-pale focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
            >
              {example}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Question({ id, text }: { id?: string; text: string }) {
  const { t } = useI18n();
  return (
    <li id={id} className="flex scroll-mt-32 justify-end pl-10 md:scroll-mt-20">
      <p className="max-w-xl rounded-2xl rounded-br-md bg-brand px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-on-brand">
        <span className="sr-only">{t('assistant.youSaid')}</span>
        {text}
      </p>
    </li>
  );
}

function Answer({ id, children }: { id?: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <li id={id} className="flex scroll-mb-48 gap-3">
      <span
        className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-pale text-brand"
        aria-hidden
      >
        <MessagesSquare className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <span className="sr-only">{t('assistant.botSaid')}</span>
        {children}
      </div>
    </li>
  );
}

function Bubble({ children }: { children: ReactNode }) {
  return (
    <div className="w-fit max-w-xl rounded-2xl rounded-tl-md border border-line bg-surface px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-ink">
      {children}
    </div>
  );
}

function Results({ reply }: { reply: SearchResult }) {
  const { t } = useI18n();
  const { query, options, message, unconfirmed } = reply;
  return (
    <div className="flex flex-col gap-3">
      {message ? <Bubble>{message}</Bubble> : null}
      <div className="rounded-2xl rounded-tl-md border border-line bg-surface px-4 py-3">
        {/* Each answer is a section of the page: the rooms in it are its subheadings. */}
        <h2 className="text-sm font-medium text-ink">{resultHeading(t, reply)}</h2>
        <QuerySummary query={query} />
        {options.length > 0 ? (
          <p className="mt-2 text-xs leading-relaxed text-muted">{t('assistant.resultsNote')}</p>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="text-sm leading-relaxed text-muted">
              {t(unconfirmed ? 'assistant.unconfirmedHint' : 'assistant.noResultsHint')}
            </p>
            <Link
              to={{ pathname: '/', search: directorySearch(query) }}
              className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline"
            >
              {t('assistant.browse')}
              <ArrowRight className="size-4" aria-hidden />
            </Link>
          </div>
        )}
      </div>
      {options.length > 0 ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {groupByRoom(options).map((group) => (
            <li key={group.room.id}>
              <RoomOptions group={group} day={query.day} attendees={query.attendees} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Carry the resource name or code and the supported filters over to the directory. */
function directorySearch(query: AssistantQuery): string {
  const params = new URLSearchParams();
  if (query.resource) params.set('q', query.resource);
  if (query.campus) params.set('campus', query.campus.id);
  if (query.attendees > 1) params.set('seats', String(query.attendees));
  if (query.tags.length > 0) params.set('tags', query.tags.map((tag) => tag.id).join(','));
  if (query.minRating !== undefined) params.set('minRating', String(query.minRating));
  if (query.highestRated || query.minRating !== undefined) params.set('sort', 'ratingDesc');
  const search = params.toString();
  return search ? `?${search}` : '';
}

function QuerySummary({ query }: { query: AssistantQuery }) {
  const { t } = useI18n();
  const format = useFormat();
  const terms = [
    format.shortDay(query.day),
    query.earliest === 0 && query.latest === 1440
      ? t('assistant.query.allDay')
      : format.span({ start: query.earliest, end: query.latest }),
    query.duration === null
      ? null
      : query.duration % 60 === 0
        ? t('assistant.query.hours', { count: query.duration / 60 })
        : t('assistant.query.minutes', { count: query.duration }),
    t('assistant.query.people', { count: query.attendees }),
    ...query.tags.map((tag) => format.name(tag)),
    query.campus ? format.name(query.campus) : null,
    query.resource ? t('assistant.query.keyword', { word: query.resource }) : null,
    query.highestRated ? t('assistant.query.highestRated') : null,
    query.minRating !== undefined
      ? t('assistant.query.minRating', { score: format.number(query.minRating) })
      : null,
    ...query.keywords.map((word) => t('assistant.query.keyword', { word })),
  ].filter((term) => term !== null);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-muted">{t('assistant.query.label')}</span>
      {terms.map((term, i) => (
        <Badge key={i} tone="muted">
          {term}
        </Badge>
      ))}
    </div>
  );
}

interface RoomGroup {
  room: AssistantOption['room'];
  options: AssistantOption[];
}

/** Options of the same room together, rooms in the order the server ranked them. */
function groupByRoom(options: readonly AssistantOption[]): RoomGroup[] {
  const groups = new Map<string, RoomGroup>();
  for (const option of options) {
    const group = groups.get(option.room.id);
    if (group) group.options.push(option);
    else groups.set(option.room.id, { room: option.room, options: [option] });
  }
  return [...groups.values()];
}

function ApprovalBadge({ auto }: { auto: boolean }) {
  const { t } = useI18n();
  return (
    <Badge tone={auto ? 'brand' : 'neutral'}>
      {auto ? t('rooms.card.auto') : t('rooms.card.manual')}
    </Badge>
  );
}

function RoomOptions({
  group: { room, options },
  day,
  attendees,
}: {
  group: RoomGroup;
  day: string;
  attendees: number;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const locate = useLocationOf();
  // Rooms decide approval, so all times usually agree; when not, each time says so.
  const shared = options.every((o) => o.class === options[0]?.class) ? options[0]?.class : null;
  const competing = options.filter((o) => o.competing > 0);
  return (
    <article className="flex h-full flex-col gap-2 rounded-xl border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-xs text-muted">{room.code}</p>
          <h3 className="mt-0.5 leading-snug font-semibold text-ink">
            <Link
              to={{ pathname: `/room/${room.id}`, search: `?week=${mondayOf(day)}` }}
              state={{ via: 'assistant' } satisfies RoomLinkState}
              className="hover:text-brand hover:underline"
            >
              {format.name(room)}
            </Link>
          </h3>
        </div>
        {shared ? <ApprovalBadge auto={shared === 'auto'} /> : null}
      </div>
      <p className="flex items-center gap-1.5 text-sm text-muted">
        <MapPin className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{locate(room)}</span>
      </p>
      <p className="flex items-center gap-1.5 text-sm text-muted">
        <Users className="size-4 shrink-0" aria-hidden />
        {t('rooms.card.capacity', { count: room.capacity })}
      </p>
      {room.rating && <Rating rating={room.rating} />}
      <div className="mt-auto border-t border-line pt-3">
        <p className="flex items-center gap-1.5 text-xs text-muted">
          <Clock className="size-3.5 shrink-0" aria-hidden />
          {t('assistant.option.pick', { day: format.shortDay(day) })}
        </p>
        <ul className="mt-2 flex flex-wrap gap-2">
          {options.map((option) => (
            <li key={option.start} className="flex items-center gap-1.5">
              <TimeToggle option={option} attendees={attendees} />
              {shared ? null : <ApprovalBadge auto={option.class === 'auto'} />}
            </li>
          ))}
        </ul>
        {competing.length > 0 ? (
          <ul className="mt-2 flex flex-col gap-1">
            {competing.map((option) => (
              <li key={option.start} className="text-xs text-warm-ink">
                {format.span(option)} · {t('rooms.card.competing', { count: option.competing })}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </article>
  );
}

/** One time of a room: pressed while the booking list holds it. */
function TimeToggle({ option, attendees }: { option: AssistantOption; attendees: number }) {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const { room } = option;
  const span = format.span(option);
  const inCart = coveringRow(cart.rows, room.id, option.day, option) !== undefined;

  const toggle = () => {
    const result = toggleSlot(
      { id: room.id, code: room.code, name: room.name, nameEn: room.nameEn },
      option.day,
      { start: option.start, end: option.end },
    );
    if (!result.ok) toast.error(t('rooms.calendar.full', { limit: CART_LIMIT }));
    else if (!inCart) prefillAttendees(attendees);
  };

  return (
    <button
      type="button"
      aria-pressed={inCart}
      aria-label={t('assistant.option.label', {
        room: format.name(room),
        time: `${format.shortDay(option.day)} ${span}`,
      })}
      onClick={toggle}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-sm tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
        inCart
          ? 'border-brand bg-brand text-on-brand hover:bg-brand-deep'
          : 'border-line-strong bg-surface text-ink hover:border-brand hover:bg-pale',
      )}
    >
      {inCart ? (
        <Check className="size-3.5" aria-hidden />
      ) : (
        <Plus className="size-3.5" aria-hidden />
      )}
      {span}
    </button>
  );
}

function Composer({
  text,
  onText,
  onSend,
  busy,
  error,
  inputRef,
}: {
  text: string;
  onText: (text: string) => void;
  onSend: () => void;
  busy: boolean;
  error: string | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useI18n();
  const id = useId();
  const [touch] = useState(() => window.matchMedia('(pointer: coarse)').matches);

  // Enter sends on a keyboard; on touch screens the button does, and Enter starts a new line.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || touch) return;
    e.preventDefault();
    onSend();
  };

  return (
    <div className="sticky bottom-3 z-20 mt-6 rounded-2xl border border-line bg-surface/95 p-3 shadow-lg backdrop-blur">
      {error ? (
        <Notice tone="danger" className="mb-3">
          {error}
        </Notice>
      ) : null}
      <CartLine />
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          onSend();
        }}
        className="flex items-end gap-2"
      >
        <label htmlFor={id} className="sr-only">
          {t('assistant.input')}
        </label>
        <Textarea
          id={id}
          ref={inputRef}
          rows={1}
          maxLength={MAX_MESSAGE}
          value={text}
          onChange={(e) => onText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('assistant.placeholder')}
          aria-describedby={`${id}-hint`}
          className="max-h-40 min-h-10 resize-none [field-sizing:content]"
        />
        <Button
          type="submit"
          variant="primary"
          className="shrink-0"
          loading={busy}
          disabled={!text.trim()}
          icon={<SendHorizontal className="size-4" aria-hidden />}
        >
          {t('assistant.send')}
        </Button>
      </form>
      <p id={`${id}-hint`} className="mt-2 px-1 text-xs leading-relaxed text-muted">
        {touch ? null : <span>{t('assistant.sendHint')} · </span>}
        {t('assistant.intro.privacy')}
      </p>
    </div>
  );
}

function CartLine() {
  const { t } = useI18n();
  const cart = useCart();
  if (cart.rows.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-pale px-3 py-2">
      <p className="flex items-center gap-2 text-sm text-ink">
        <ListChecks className="size-4 text-brand" aria-hidden />
        {t('rooms.calendar.cart', { count: cart.rows.length })}
      </p>
      <LinkButton to="/book" variant="primary" size="sm">
        {t('rooms.calendar.continue')}
        <ArrowRight className="size-4" aria-hidden />
      </LinkButton>
    </div>
  );
}
