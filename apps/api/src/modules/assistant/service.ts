import { addDays, clock, weekday, zonedClock, type Candidate, type Span } from '@rooms/shared';
import {
  Day,
  MAX_KEYWORDS,
  type AssistantOption,
  type AssistantQuery,
  type AssistantReply,
  type AssistantRequest,
} from '@rooms/shared/contracts';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { rateCount, rateHit } from '../auth/rate-limit.ts';
import { loadEvalContext } from '../bookings/context.ts';
import { evaluateRows } from '../bookings/evaluate.ts';
import { keyedRoomCodes, roomCodeKey } from '../rooms/codes.ts';
import { hasAllTags } from '../rooms/queries.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import { chatWithTools, TIMEOUT_MS, type ChatMessage, type ToolSpec } from './llm.ts';

const HOUR_MS = 3_600_000;
/** Requests per person and for the whole site per hour (the provider is paid per use). */
export const ASSISTANT_LIMITS = { user: 20, site: 300 };
const SITE_KEY = 'assistant:site';
const MAX_CANDIDATE_ROOMS = 300;
const MAX_OPTIONS = 6;
/** Options the model reads (with the rooms' descriptions) to pick its MAX_OPTIONS from. */
const MAX_CANDIDATES = 12;
const MAX_CATALOG = 200;
/** Characters of a room description the model reads per room and language. */
const DESCRIPTION_CHARS = 280;
const HISTORY_DESCRIPTION_CHARS = 160;
/** Both model rounds together; the second is skipped when too little is left. */
const TOTAL_BUDGET_MS = 45_000;
const MIN_PICK_ROUND_MS = 5_000;

interface Entry {
  id: string;
  code: string;
  name: string;
  name_en: string | null;
}

const ref = (e: Entry) => ({ id: e.id, code: e.code, name: e.name, nameEn: e.name_en });

const SEARCH_TOOL = 'find_rooms';
const PICK_TOOL = 'show_options';

const HHMM = z
  .string()
  .regex(/^([01]?\d|2[0-4]):([0-5]\d)$/)
  .transform((s) => {
    const [h, m] = s.split(':').map(Number) as [number, number];
    return h * 60 + m;
  })
  .pipe(z.number().max(1440));

/** What the model may send; everything is checked again before use. */
const ToolArgs = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  attendees: z.coerce.number().int().min(1).max(100_000).optional(),
  earliest: HHMM.optional(),
  latest: HHMM.optional(),
  duration: z.coerce.number().int().min(1).max(1440).optional(),
  tags: z.array(z.string().max(64)).max(20).optional(),
  campus: z.string().max(64).optional(),
  keywords: z.array(z.string().max(200)).max(50).optional(),
});

const PickArgs = z.object({
  options: z.array(z.coerce.number().int()).max(50),
  message: z.string().max(5000).optional(),
});

/** The model's keywords as searched: trimmed, single-line, short, distinct, a few. */
export function cleanKeywords(words: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const word of words ?? []) {
    const w = word
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim()
      .slice(0, 30);
    if (w && !out.some((o) => o.toLowerCase() === w.toLowerCase())) out.push(w);
    if (out.length === MAX_KEYWORDS) break;
  }
  return out;
}

function searchSpec(tags: readonly Entry[], campuses: readonly Entry[]): ToolSpec {
  const codes = (list: readonly Entry[]) =>
    list.length > 0 ? { type: 'string', enum: list.map((e) => e.code) } : { type: 'string' };
  return {
    name: SEARCH_TOOL,
    description:
      'Finds rooms that are open and free for the whole span, using the real opening hours, ' +
      "bookings and booking rules. Returns numbered options with each room's description.",
    parameters: {
      type: 'object',
      properties: {
        day: { type: 'string', description: 'Date in campus time, YYYY-MM-DD' },
        attendees: { type: 'integer', minimum: 1, description: 'Number of people (seats)' },
        earliest: { type: 'string', description: 'Earliest start, 24-hour HH:MM' },
        latest: { type: 'string', description: 'Latest end, 24-hour HH:MM' },
        duration: {
          type: 'integer',
          minimum: 1,
          description: 'Minutes needed in one go; omit for a single period',
        },
        tags: { type: 'array', items: codes(tags), description: 'Required equipment codes' },
        campus: { ...codes(campuses), description: 'Campus code, only if the person named one' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_KEYWORDS,
          description:
            'Short words for needs the equipment list does not cover (piano, quiet, ' +
            'wheelchair access), in the language of the room descriptions (usually Chinese). ' +
            'Rooms whose name or description mentions them come first.',
        },
      },
      required: ['day'],
    },
  };
}

const PICK_SPEC: ToolSpec = {
  name: PICK_TOOL,
  description: 'Shows the person the options from find_rooms that fit their request best.',
  parameters: {
    type: 'object',
    properties: {
      options: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        maxItems: MAX_OPTIONS,
        description: 'Numbers (n) of the chosen options, best fit first; empty if none fits',
      },
      message: {
        type: 'string',
        description:
          'One or two sentences for the person, in their language: why these fit, or why none does',
      },
    },
    required: ['options', 'message'],
  },
};

const WEEKDAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

function systemPrompt(today: string, tags: readonly Entry[], campuses: readonly Entry[]): string {
  const monday = addDays(today, 1 - weekday(today));
  const list = (entries: readonly Entry[]) =>
    entries.length > 0
      ? entries.map((e) => `${e.code} = ${e.name}${e.name_en ? ` / ${e.name_en}` : ''}`).join('; ')
      : '(none)';
  return [
    'You help people at a university find a room to book. Turn their request into one call',
    'of the find_rooms tool. Dates and times are campus local time.',
    `Today is ${today} (${WEEKDAY_NAMES[weekday(today) - 1] ?? ''}); this week's Monday is`,
    `${monday}, next Monday is ${addDays(monday, 7)}. Resolve relative dates against today.`,
    'If no date can be worked out, ask one short question instead of calling the tool.',
    'Defaults: 1 person; morning 08:00-12:00, afternoon 13:00-18:00, evening 18:00-22:00;',
    'without a time of day search the whole day. Only use equipment and campus codes from',
    'the lists below, and only when the person asks for them. For other needs (a piano,',
    'quiet, step-free access) pass keywords instead.',
    `Equipment: ${list(tags)}.`,
    `Campuses: ${list(campuses)}.`,
    "find_rooms returns numbered options, each with the room's description. Then call",
    'show_options with the numbers of up to 6 options that fit best, best first, and a',
    'message of one or two sentences. Judge the fit by the descriptions (equipment,',
    'atmosphere, access, house rules), but state only what they say. Leave out options whose',
    'description goes against the request; if none fits, show none and say why. Among equal',
    'fits prefer different rooms, then earlier times. The options are shown to the person',
    'as cards with room, time and seats, so the message need not list them.',
    'Only find_rooms knows which rooms are free: never name rooms or times it did not return.',
    'Never claim that anything was booked. Reply in the language the person writes in.',
  ].join(' ');
}

/**
 * Consecutive periods starting within [earliest, latest] that cover `duration` minutes
 * (or one period), ending by `latest`.
 */
export function spans(
  slots: readonly Span[],
  earliest: number,
  latest: number,
  duration: number | null,
): { start: number; end: number }[] {
  const sorted = [...slots].sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i] as Span;
    if (first.start < earliest) continue;
    let end = first.end;
    for (let j = i + 1; duration !== null && end - first.start < duration; j++) {
      const next = sorted[j];
      if (!next || next.start !== end) break;
      end = next.end;
    }
    if ((duration === null || end - first.start >= duration) && end <= latest) {
      out.push({ start: first.start, end });
    }
  }
  return out;
}

interface CandidateRoom {
  id: string;
  code: string;
  name: string;
  name_en: string | null;
  capacity: number;
  floor: string | null;
  description: string;
  description_en: string | null;
  campus: ReturnType<typeof ref>;
  building: ReturnType<typeof ref>;
  tags: { name: string; nameEn: string | null }[];
  /** How many of the keywords the room's name or description mentions. */
  matches: number;
}

interface Found {
  /** Best first: one option per room, then further times of the same rooms. */
  ranked: AssistantOption[];
  rooms: Map<string, CandidateRoom>;
}

const byTime = (order: ReadonlyMap<string, number>) => (a: AssistantOption, b: AssistantOption) =>
  a.start - b.start || (order.get(a.room.id) ?? 0) - (order.get(b.room.id) ?? 0);

/**
 * Bookable options for one applicant, judged exactly like a booking preview. Rooms that
 * mention more of the keywords come first, then smaller rooms.
 */
async function search(
  q: Queryable,
  ctx: AppContext,
  userId: string,
  query: AssistantQuery,
  limit: number,
): Promise<Found> {
  const tagIds = query.tags.map((t) => t.id);
  const keywords = query.keywords.map((k) => k.toLowerCase());
  const rooms = await q.query<CandidateRoom>(sql`
    select r.id, r.code, r.name, r.name_en, r.capacity, r.floor, r.description,
           r.description_en,
           json_build_object('id', c.id, 'code', c.code, 'name', c.name, 'nameEn', c.name_en)
             as campus,
           json_build_object('id', b.id, 'code', b.code, 'name', b.name, 'nameEn', b.name_en)
             as building,
           coalesce((select json_agg(json_build_object('name', t.name, 'nameEn', t.name_en)
                                     order by t.sort, t.code)
                       from room_tags rt join tags t on t.id = rt.tag_id
                      where rt.room_id = r.id), '[]') as tags,
           (select count(*)::int from unnest(${sql.param(keywords)}::text[]) k
             where strpos(lower(r.name || ' ' || coalesce(r.name_en, '') || ' ' || r.description
                                || ' ' || coalesce(r.description_en, '')), k) > 0) as matches
    from rooms r join campuses c on c.id = r.campus_id join buildings b on b.id = r.building_id
    where r.enabled and r.capacity >= ${query.attendees}
      ${query.campus ? sql`and r.campus_id = ${query.campus.id}` : sql``}
      ${tagIds.length > 0 ? sql`and ${hasAllTags(tagIds)}` : sql``}
    order by matches desc, r.capacity, c.sort, c.code, b.sort, b.code, r.code, r.id
    limit ${MAX_CANDIDATE_ROOMS}`);
  const byId = new Map(rooms.map((r) => [r.id, r]));
  if (rooms.length === 0) return { ranked: [], rooms: byId };
  const book = await loadScheduleBook(
    q,
    rooms.map((r) => r.id),
    query.day,
    query.day,
  );
  const rows: Candidate[] = rooms.flatMap((r) =>
    spans(book.day(r.id, query.day).slots, query.earliest, query.latest, query.duration).map(
      (s) => ({ roomId: r.id, day: query.day, start: s.start, end: s.end }),
    ),
  );
  if (rows.length === 0) return { ranked: [], rooms: byId };
  const now = (await q.one<{ now: Date }>(sql`select app_now() as now`))?.now ?? new Date();
  const c = await loadEvalContext(q, ctx.config.campusTz, userId, rows, query.attendees, now);
  // Each row is an alternative, not part of one batch: judge them one by one.
  const open = rows.flatMap((row) => evaluateRows([row], c)).filter((r) => r.class !== 'blocked');
  const order = new Map(rooms.map((r, i) => [r.id, i]));
  const matches = (id: string) => byId.get(id)?.matches ?? 0;
  open.sort(
    (a, b) =>
      matches(b.roomId) - matches(a.roomId) ||
      a.start - b.start ||
      (order.get(a.roomId) ?? 0) - (order.get(b.roomId) ?? 0),
  );
  // One option per room first, then further times.
  const picked: typeof open = [];
  for (const r of open) {
    if (picked.length < limit && !picked.some((p) => p.roomId === r.roomId)) picked.push(r);
  }
  for (const r of open) {
    if (picked.length < limit && !picked.includes(r)) picked.push(r);
  }
  const ranked = picked.flatMap((r): AssistantOption[] => {
    const room = byId.get(r.roomId);
    if (!room || r.class === 'blocked') return [];
    return [
      {
        room: {
          id: room.id,
          code: room.code,
          name: room.name,
          nameEn: room.name_en,
          capacity: room.capacity,
          floor: room.floor,
          campus: room.campus,
          building: room.building,
        },
        day: r.day,
        start: r.start,
        end: r.end,
        class: r.class,
        competing: r.competing,
      },
    ];
  });
  return { ranked, rooms: byId };
}

/** The options the server would show on its own: the best few, by time. */
function defaultOptions(found: Found): AssistantOption[] {
  const order = new Map([...found.rooms.keys()].map((id, i) => [id, i]));
  return found.ranked.slice(0, MAX_OPTIONS).sort(byTime(order));
}

/** Bookable options for one applicant (at most `limit`), by time. */
export async function findOptions(
  q: Queryable,
  ctx: AppContext,
  userId: string,
  query: AssistantQuery,
  limit = MAX_OPTIONS,
): Promise<AssistantOption[]> {
  const found = await search(q, ctx, userId, query, limit);
  const order = new Map([...found.rooms.keys()].map((id, i) => [id, i]));
  return found.ranked.sort(byTime(order));
}

const cut = (text: string | null | undefined, max: number): string | undefined => {
  const t = text?.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const bilingual = (name: string, en: string | null) => (en ? `${name} / ${en}` : name);

/** What the model reads about the candidates: numbered, with the rooms' descriptions. */
function candidatesText(candidates: readonly AssistantOption[], found: Found): string {
  return JSON.stringify({
    options: candidates.map((o, i) => {
      const room = found.rooms.get(o.room.id);
      return {
        n: i + 1,
        room: o.room.code,
        name: bilingual(o.room.name, o.room.nameEn),
        place: [o.room.campus.name, o.room.building.name, o.room.floor].filter(Boolean).join(', '),
        seats: o.room.capacity,
        time: `${clock(o.start)}-${clock(o.end)}`,
        approval: o.class === 'auto' ? 'confirmed at once' : 'needs approval',
        ...(o.competing > 0 ? { othersWaiting: o.competing } : {}),
        ...(room && room.tags.length > 0
          ? { equipment: room.tags.map((t) => bilingual(t.name, t.nameEn)) }
          : {}),
        description: cut(room?.description, DESCRIPTION_CHARS),
        descriptionEn: cut(room?.description_en, DESCRIPTION_CHARS),
      };
    }),
  });
}

type PickResult = { options: AssistantOption[]; message: string | null };

/**
 * The model's choice among the candidates, or null when it made none that can be used (the
 * server's own options are shown then). Numbers outside the list are ignored.
 */
export function readPick(
  call: { name: string; args: unknown } | null,
  text: string | null,
  candidates: readonly AssistantOption[],
): PickResult | null {
  const message = (s: string | null | undefined) => s?.trim().slice(0, 1000) || null;
  if (!call) return text ? { options: [], message: message(text) } : null;
  if (call.name !== PICK_TOOL) return null;
  const args = PickArgs.safeParse(call.args);
  if (!args.success) return null;
  const numbers = [...new Set(args.data.options)].filter((n) => n >= 1 && n <= candidates.length);
  // An empty list is the model's answer ("none fits"); a list of unknown numbers is not.
  if (numbers.length === 0 && args.data.options.length > 0) return null;
  return {
    options: numbers.slice(0, MAX_OPTIONS).flatMap((n) => {
      const o = candidates[n - 1];
      return o ? [o] : [];
    }),
    message: message(args.data.message ?? text),
  };
}

type Turn = z.output<typeof AssistantRequest>['history'][number];

interface RoomNote {
  code: string;
  name: string;
  name_en: string | null;
  capacity: number;
  description: string;
  description_en: string | null;
}

/** Name, seats and description of rooms shown earlier, so follow-up questions can use them. */
async function shownRooms(q: Queryable, history: readonly Turn[]): Promise<Map<string, RoomNote>> {
  const codes = history.flatMap((t) => (t.role === 'search' ? t.shown.map((o) => o.room) : []));
  if (codes.length === 0) return new Map();
  const rows = await q.query<RoomNote & { requested: string }>(sql`
    select requested, code, name, name_en, capacity, description, description_en from (
      select input.code as requested, r.code, r.name, r.name_en, r.capacity,
             r.description, r.description_en, count(*) over (partition by input.code) as matches
      from (${keyedRoomCodes(codes)}) as input
      join rooms r on ${roomCodeKey(sql`r.code`)} = input.code_key
    ) candidates where requested = code or matches = 1`);
  return new Map(rows.map((r) => [r.requested, r]));
}

/**
 * Earlier turns as the model would have produced them: its questions as text, its searches
 * as calls of the tool followed by what was shown (with the rooms' descriptions) and what
 * it said about them.
 */
function historyMessages(
  history: readonly Turn[],
  rooms: ReadonlyMap<string, RoomNote>,
): ChatMessage[] {
  return history.flatMap((turn, i): ChatMessage[] => {
    if (turn.role !== 'search') return [{ role: turn.role, content: turn.content }];
    const q = turn.query;
    const args = {
      day: q.day,
      attendees: q.attendees,
      earliest: clock(q.earliest),
      latest: clock(q.latest),
      ...(q.duration === null ? {} : { duration: q.duration }),
      ...(q.tags.length > 0 ? { tags: q.tags } : {}),
      ...(q.campus === null ? {} : { campus: q.campus }),
      ...(q.keywords.length > 0 ? { keywords: q.keywords } : {}),
    };
    const id = `call_${i + 1}`;
    const described = new Set<string>();
    const shown = turn.shown.map((o) => {
      const slot = `${o.room} ${clock(o.start)}-${clock(o.end)}`;
      const room = rooms.get(o.room);
      if (!room || described.has(room.code)) return slot;
      described.add(room.code);
      const about = cut(room.description || room.description_en, HISTORY_DESCRIPTION_CHARS);
      return `${slot} (${bilingual(room.name, room.name_en)}, ${room.capacity} seats${about ? `: ${about}` : ''})`;
    });
    return [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id,
            type: 'function',
            function: { name: SEARCH_TOOL, arguments: JSON.stringify(args) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: id,
        content:
          shown.length > 0
            ? `Options shown to the person: ${shown.join('; ')}.`
            : 'No room was free for that search.',
      },
      ...(turn.note ? [{ role: 'assistant' as const, content: turn.note }] : []),
    ];
  });
}

/**
 * Counts one request against the person's allowance and the site's in one transaction, and
 * turns it away without counting it at all when either is used up: someone over their own
 * limit cannot use up everyone's by asking again, and a full site costs nobody a request,
 * also when several people ask for the last one together. The person's count comes first,
 * so every request takes the two row locks in the same order.
 */
async function limitUse(ctx: AppContext, userId: string): Promise<void> {
  // Once the site is full, reject without taking either counter's write lock.
  if ((await rateCount(ctx.db, SITE_KEY, HOUR_MS)) >= ASSISTANT_LIMITS.site) {
    throw new AppError('RATE_LIMITED');
  }
  await ctx.db.tx(async (tx) => {
    if ((await rateHit(tx, `assistant:user:${userId}`, HOUR_MS)) > ASSISTANT_LIMITS.user) {
      throw new AppError('RATE_LIMITED');
    }
    if ((await rateHit(tx, SITE_KEY, HOUR_MS)) > ASSISTANT_LIMITS.site) {
      throw new AppError('RATE_LIMITED');
    }
  });
}

/**
 * Answers one assistant message: a question back, or rooms that fit. The model first turns
 * the request into a search; the server finds what is free; the model then reads those
 * rooms' descriptions and picks the best. If that second round fails, the server's own
 * choice is shown.
 */
export async function advise(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof AssistantRequest>,
): Promise<AssistantReply> {
  const cfg = ctx.config.assistant;
  if (!cfg) throw new AppError('FEATURE_DISABLED');
  await limitUse(ctx, actor.userId);
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const history = input.history.slice(-6);
  const [tags, campuses, clockRow, rooms] = await Promise.all([
    ctx.db.query<Entry>(sql`
      select id, code, name, name_en from tags order by sort, code limit ${MAX_CATALOG}`),
    ctx.db.query<Entry>(sql`
      select id, code, name, name_en from campuses order by sort, code limit ${MAX_CATALOG}`),
    ctx.db.one<{ now: Date }>(sql`select app_now() as now`),
    shownRooms(ctx.db, history),
  ]);
  const today = zonedClock((clockRow?.now ?? new Date()).getTime(), ctx.config.campusTz).day;
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(today, tags, campuses) },
    ...historyMessages(history, rooms),
    { role: 'user', content: input.message },
  ];
  const log = ctx.log.child({ module: 'assistant' });
  const tools = [searchSpec(tags, campuses)];
  const result = await chatWithTools(cfg, log, messages, tools, TIMEOUT_MS);
  if (result.call?.name !== SEARCH_TOOL) {
    return { kind: 'clarify', message: result.text?.slice(0, 1000) ?? null };
  }

  const args = ToolArgs.safeParse(result.call.args);
  if (!args.success) return { kind: 'clarify', message: null };
  const a = args.data;
  const tagByCode = new Map(tags.map((t) => [t.code.toLowerCase(), t]));
  const wanted = [...new Set((a.tags ?? []).map((t) => t.toLowerCase()))];
  const pickedTags = wanted.flatMap((code) => {
    const tag = tagByCode.get(code);
    return tag ? [tag] : [];
  });
  const campus = a.campus
    ? campuses.find((c) => c.code.toLowerCase() === a.campus?.toLowerCase())
    : undefined;
  const earliest = a.earliest ?? 0;
  const latest = a.latest ?? 1440;
  const day = Day.safeParse(a.day);
  if (
    !day.success ||
    pickedTags.length !== wanted.length ||
    (a.campus && !campus) ||
    earliest >= latest
  ) {
    return { kind: 'clarify', message: null };
  }
  const query: AssistantQuery = {
    day: day.data,
    attendees: a.attendees ?? 1,
    earliest,
    latest,
    duration: a.duration ?? null,
    tags: pickedTags.map(ref),
    campus: campus ? ref(campus) : null,
    keywords: cleanKeywords(a.keywords),
  };
  const found = await search(ctx.db, ctx, actor.userId, query, MAX_CANDIDATES);
  const order = new Map([...found.rooms.keys()].map((id, i) => [id, i]));
  const candidates = [...found.ranked].sort(byTime(order));
  const logged = { day: query.day, from: clock(earliest), to: clock(latest) };
  if (candidates.length === 0) {
    log.debug({ ...logged, options: 0 }, 'assistant search');
    return { kind: 'results', query, options: [], message: null };
  }

  let pick: PickResult | null = null;
  const left = deadline - Date.now();
  if (left >= MIN_PICK_ROUND_MS) {
    try {
      const second = await chatWithTools(
        cfg,
        log,
        [
          ...messages,
          {
            role: 'assistant',
            content: result.text ?? '',
            tool_calls: [
              {
                id: result.call.id,
                type: 'function',
                function: { name: SEARCH_TOOL, arguments: result.call.raw },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: result.call.id,
            content: candidatesText(candidates, found),
          },
        ],
        [...tools, PICK_SPEC],
        Math.min(TIMEOUT_MS, left),
      );
      pick = readPick(second.call, second.text, candidates);
      // A plain-text answer comments on the server's choice.
      if (pick && !second.call) pick = { options: defaultOptions(found), message: pick.message };
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'UPSTREAM_FAILED') throw err;
    }
  }
  if (!pick) log.info({ ...logged }, 'assistant pick round failed, showing the default options');
  const options = pick?.options ?? defaultOptions(found);
  log.debug(
    { ...logged, candidates: candidates.length, options: options.length, picked: pick !== null },
    'assistant search',
  );
  return { kind: 'results', query, options, message: pick?.message ?? null };
}
