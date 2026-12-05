/**
 * Calendar and timetable arithmetic shared by the API and the web client.
 *
 * Days are ISO dates ("2026-09-07"); times of day are minutes since local midnight
 * (0–1440). Nothing here assumes a fixed UTC offset: conversions to instants take an
 * IANA time zone explicitly and mirror PostgreSQL's `timestamp AT TIME ZONE` rules.
 */

export const DAY_MINUTES = 1440;
export const MAX_BATCH_ROWS = 300;
export const MAX_SLOTS_PER_DAY = 144;
export const MAX_SLOT_LABEL = 45;
export const MAX_REPEAT_SPAN_DAYS = 366;
const DAY_MS = 86_400_000;

export interface Span {
  start: number;
  end: number;
}

export interface Slot extends Span {
  label: string;
  labelEn?: string | undefined;
}

/** Seven slot lists, index 0 = Monday … 6 = Sunday. */
export type WeeklySlots = Slot[][];

export interface Candidate extends Span {
  roomId: string;
  day: string;
}

export type ScheduleErrorCode =
  | 'INVALID_DAY'
  | 'INVALID_RANGE'
  | 'INVALID_STEP'
  | 'INVALID_SLOTS'
  | 'INVALID_ROWS'
  | 'TOO_MANY_ROWS'
  | 'CSV_UNCLOSED_QUOTE';

export class ScheduleError extends Error {
  override name = 'ScheduleError';
  readonly code: ScheduleErrorCode;
  constructor(code: ScheduleErrorCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

/** Code-point comparison (stable across locales and runtimes, unlike localeCompare). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Days

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function dayToUtcMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function utcMsToDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isValidDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const ms = dayToUtcMs(value);
  return Number.isFinite(ms) && utcMsToDay(ms) === value;
}

export function addDays(day: string, days: number): string {
  return utcMsToDay(dayToUtcMs(day) + days * DAY_MS);
}

/** Whole days from `a` to `b` (positive when b is later). */
export function diffDays(a: string, b: string): number {
  return Math.round((dayToUtcMs(b) - dayToUtcMs(a)) / DAY_MS);
}

/** ISO weekday: Monday = 1 … Sunday = 7. */
export function weekday(day: string): number {
  return new Date(dayToUtcMs(day)).getUTCDay() || 7;
}

export function mondayOf(day: string): string {
  return addDays(day, 1 - weekday(day));
}

/** Teaching week number of `day` in a term whose first week contains `termFirst` (week 1). */
export function weekNumber(termFirst: string, day: string): number {
  return Math.floor(diffDays(mondayOf(termFirst), day) / 7) + 1;
}

export function eachDay(first: string, last: string): string[] {
  const out: string[] = [];
  for (let d = first; d <= last; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------------------
// Minutes of the day

export function clock(minute: number): string {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** "08:30" → 510; "24:00" → 1440; anything else → NaN. */
export function parseClock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return Number.NaN;
  const h = Number(match[1]);
  const m = Number(match[2]);
  return h <= 24 && m < 60 && (h < 24 || m === 0) ? h * 60 + m : Number.NaN;
}

export function formatSpan(span: Span): string {
  return `${clock(span.start)}–${clock(span.end)}`;
}

export function isValidSpan(span: Span): boolean {
  return (
    Number.isInteger(span.start) &&
    Number.isInteger(span.end) &&
    span.start >= 0 &&
    span.end <= DAY_MINUTES &&
    span.start < span.end
  );
}

export function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

export function slotLabel(slot: Slot, locale: string): string {
  if (locale.startsWith('en') && slot.labelEn) return slot.labelEn;
  return slot.label || formatSpan(slot);
}

// ---------------------------------------------------------------------------
// Slots

/** Consecutive fixed-length slots covering [start, end). */
export function blocks(start: number, end: number, step: number): Slot[] {
  if (!Number.isInteger(step) || step <= 0) throw new ScheduleError('INVALID_STEP');
  const list: Slot[] = [];
  for (let s = start; s + step <= end; s += step) {
    list.push({ start: s, end: s + step, label: formatSpan({ start: s, end: s + step }) });
  }
  return list;
}

/** Validates, trims labels and sorts one day's slots; slots must not overlap. */
export function cleanSlots(slots: readonly Slot[]): Slot[] {
  if (slots.length > MAX_SLOTS_PER_DAY) throw new ScheduleError('INVALID_SLOTS');
  const sorted = slots
    .map((s): Slot => {
      const label = String(s.label ?? '')
        .trim()
        .slice(0, MAX_SLOT_LABEL);
      const labelEn = String(s.labelEn ?? '')
        .trim()
        .slice(0, MAX_SLOT_LABEL);
      const slot: Slot = { start: s.start, end: s.end, label: label || formatSpan(s) };
      if (labelEn) slot.labelEn = labelEn;
      return slot;
    })
    .sort((a, b) => a.start - b.start);
  sorted.forEach((s, i) => {
    const prev = sorted[i - 1];
    if (!isValidSpan(s) || (prev !== undefined && s.start < prev.end)) {
      throw new ScheduleError('INVALID_SLOTS');
    }
  });
  return sorted;
}

export function cleanWeekly(weekly: readonly (readonly Slot[])[]): WeeklySlots {
  if (weekly.length !== 7) throw new ScheduleError('INVALID_SLOTS');
  return weekly.map((day) => cleanSlots(day));
}

/**
 * True when [start, end) is exactly covered by a run of back-to-back slots beginning
 * at `start`. `slots` must be sorted (see {@link cleanSlots}).
 */
export function aligned(slots: readonly Span[], start: number, end: number): boolean {
  let cursor = start;
  for (const s of slots) {
    if (s.start === cursor && s.end <= end) {
      cursor = s.end;
      if (cursor === end) return true;
    }
  }
  return false;
}

/**
 * True when every minute of [start, end) lies in back-to-back slots: the room is open
 * throughout, though booking it still takes whole slots ({@link aligned}). `slots` must be
 * sorted (see {@link cleanSlots}).
 */
export function covered(slots: readonly Span[], start: number, end: number): boolean {
  let cursor = start;
  for (const s of slots) {
    if (s.end <= cursor) continue;
    if (s.start > cursor) return false;
    cursor = s.end;
    if (cursor >= end) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Booking rows

export function candidateKey(c: Candidate): string {
  return `${c.roomId}|${c.day}|${c.start}|${c.end}`;
}

/**
 * Sorts rows by room, day and start, and merges overlapping or touching rows of the
 * same room and day (two adjacent 30-minute blocks become one 60-minute booking).
 */
export function normalizeRows(input: readonly Candidate[]): Candidate[] {
  if (input.length === 0) throw new ScheduleError('INVALID_ROWS');
  if (input.length > MAX_BATCH_ROWS) throw new ScheduleError('TOO_MANY_ROWS');
  const sorted = [...input].sort(
    (a, b) =>
      compareStrings(a.roomId, b.roomId) ||
      compareStrings(a.day, b.day) ||
      a.start - b.start ||
      a.end - b.end,
  );
  const out: Candidate[] = [];
  for (const r of sorted) {
    if (!r.roomId || !isValidDay(r.day) || !isValidSpan(r)) {
      throw new ScheduleError('INVALID_ROWS');
    }
    const last = out.at(-1);
    if (last && last.roomId === r.roomId && last.day === r.day && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      out.push({ roomId: r.roomId, day: r.day, start: r.start, end: r.end });
    }
  }
  return out;
}

export type WeekParity = 'all' | 'odd' | 'even';

export interface RepeatPattern {
  first: string;
  last: string;
  /** ISO weekdays (1–7). */
  weekdays: readonly number[];
  parity: WeekParity;
  /** Teaching weeks to keep; empty = all weeks. */
  weeks: readonly number[];
  /** Days to skip (holidays). */
  omit: readonly string[];
  /** First day of the term (week 1); use `first` when no term applies. */
  termFirst: string;
}

export function repeatDays(p: RepeatPattern): string[] {
  if (
    !isValidDay(p.first) ||
    !isValidDay(p.last) ||
    !isValidDay(p.termFirst) ||
    p.last < p.first ||
    diffDays(p.first, p.last) > MAX_REPEAT_SPAN_DAYS
  ) {
    throw new ScheduleError('INVALID_RANGE');
  }
  const omit = new Set(p.omit);
  const result: string[] = [];
  for (let d = p.first; d <= p.last; d = addDays(d, 1)) {
    const n = weekNumber(p.termFirst, d);
    if (
      p.weekdays.includes(weekday(d)) &&
      !omit.has(d) &&
      (p.weeks.length === 0 || p.weeks.includes(n)) &&
      (p.parity === 'all' || (p.parity === 'odd' ? n % 2 === 1 : n % 2 === 0))
    ) {
      result.push(d);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// CSV

export interface CsvRecord {
  /** Line of the file the record starts on (1-based; the spreadsheet row for plain files). */
  line: number;
  cells: string[];
}

/**
 * RFC 4180-style parser: quoted fields, doubled quotes, CRLF/LF; drops blank lines; trims
 * cells. Each record keeps the line it starts on, for messages about it.
 */
export function parseCsvRecords(text: string, delimiter: ',' | '\t' | ';' = ','): CsvRecord[] {
  const records: CsvRecord[] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const s = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      if (quoted && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && (c === delimiter || c === '\n')) {
      row.push(cell.trim());
      cell = '';
      if (c === '\n') {
        if (row.some(Boolean)) records.push({ line: start, cells: row });
        row = [];
        line++;
        start = line;
      }
    } else {
      if (c === '\n') line++;
      cell += c;
    }
  }
  if (quoted) throw new ScheduleError('CSV_UNCLOSED_QUOTE');
  row.push(cell.trim());
  if (row.some(Boolean)) records.push({ line: start, cells: row });
  return records;
}

/** Cells of each non-blank record (see parseCsvRecords). */
export function parseCsv(text: string): string[][] {
  return parseCsvRecords(text).map((r) => r.cells);
}

/** The delimiter of a delimited text file, judged from its first line: comma, tab or semicolon. */
export function sniffDelimiter(text: string): ',' | '\t' | ';' {
  const first = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/, 1)[0] ?? '';
  const count = (d: string) => first.split(d).length - 1;
  const [commas, tabs, semicolons] = [count(','), count('\t'), count(';')];
  if (tabs > commas && tabs >= semicolons) return '\t';
  if (semicolons > commas) return ';';
  return ',';
}

/** Quotes a CSV cell and neutralises spreadsheet formula prefixes. */
export type CsvValue = string | number | boolean | null | undefined;

export function csvCell(value: CsvValue): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r']/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: readonly (readonly CsvValue[])[]): string {
  return `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------
// Time zones

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Wall-clock time of instant `ms` in `tz`, expressed as if it were UTC milliseconds. */
function wallClockMs(ms: number, tz: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(tz).formatToParts(ms)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return Date.UTC(
    parts.year ?? 1970,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
}

/** Local day and minute of an instant in `tz`. */
export function zonedClock(ms: number, tz: string): { day: string; minute: number } {
  const wall = wallClockMs(Math.floor(ms / 1000) * 1000, tz);
  const day = utcMsToDay(wall);
  return { day, minute: Math.floor((wall - dayToUtcMs(day)) / 60_000) };
}

/**
 * Instant (epoch ms) of local `day` + `minute` in `tz`, or null when that local time
 * does not exist (skipped by a DST transition). Ambiguous times resolve to the later
 * instant, matching PostgreSQL.
 */
export function zonedInstant(day: string, minute: number, tz: string): number | null {
  const wall = dayToUtcMs(day) + minute * 60_000;
  const offsets = new Set(
    [wall - DAY_MS, wall, wall + DAY_MS].map((probe) => wallClockMs(probe, tz) - probe),
  );
  let best: number | null = null;
  for (const offset of offsets) {
    const t = wall - offset;
    if (wallClockMs(t, tz) === wall && (best === null || t > best)) best = t;
  }
  return best;
}
