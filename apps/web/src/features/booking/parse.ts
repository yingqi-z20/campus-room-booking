import {
  clock,
  isValidDay,
  parseClock,
  parseCsvRecords,
  sniffDelimiter,
  type Span,
} from '@rooms/shared';

const DASH = /\s*(?:-|–|—|~|～|至|到)\s*/;

/** "13:00" or "13：00" or "13:00:00" → minutes; NaN otherwise. */
export function parseTime(value: string): number {
  const v = value.trim().replace(/：/g, ':');
  const withSeconds = /^(\d{1,2}:\d{2}):00$/.exec(v);
  return parseClock(withSeconds?.[1] ?? v);
}

/**
 * Time spans typed as "13:00-14:00, 15:00-16:30" (commas, semicolons, 、 or new lines between
 * them; -, –, ~ or 至 inside). Returns them sorted and without duplicates, plus the parts that
 * could not be read.
 */
export function parseSpans(text: string): { spans: Span[]; invalid: string[] } {
  const spans = new Map<string, Span>();
  const invalid: string[] = [];
  for (const part of text.split(/[,，、;；\n]+/)) {
    const piece = part.trim();
    if (!piece) continue;
    const [a, b, extra] = piece.split(DASH);
    const start = a === undefined ? Number.NaN : parseTime(a);
    const end = b === undefined ? Number.NaN : parseTime(b);
    if (extra !== undefined || !Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
      invalid.push(piece);
      continue;
    }
    spans.set(`${start}-${end}`, { start, end });
  }
  return { spans: [...spans.values()].sort((x, y) => x.start - y.start || x.end - y.end), invalid };
}

export const formatSpans = (spans: readonly Span[]): string =>
  spans.map((s) => `${clock(s.start)}-${clock(s.end)}`).join(', ');

/** Adds the span if absent, removes it if present. */
export function toggleSpan(spans: readonly Span[], span: Span): Span[] {
  const has = spans.some((s) => s.start === span.start && s.end === span.end);
  const next = has
    ? spans.filter((s) => s.start !== span.start || s.end !== span.end)
    : [...spans, span];
  return next.sort((x, y) => x.start - y.start || x.end - y.end);
}

export const MAX_WEEK = 60;

/** "1-8, 10" → [1…8, 10]; empty text → []; null when unreadable. */
export function parseWeeks(text: string): number[] | null {
  const weeks = new Set<number>();
  for (const part of text.split(/[,，、;；\s]+/)) {
    if (!part) continue;
    const range = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part.replace(/[–—~～至到]/g, '-'));
    if (!range) return null;
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (from < 1 || to > MAX_WEEK || from > to) return null;
    for (let w = from; w <= to; w += 1) weeks.add(w);
  }
  return [...weeks].sort((a, b) => a - b);
}

/** "2026-12-21", "2026/12/21", "2026.1.5" or "2026年1月5日" → ISO day; null otherwise. */
export function parseDay(value: string): string | null {
  const m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/.exec(value.trim());
  if (!m) return null;
  const day = `${m[1]}-${m[2]?.padStart(2, '0')}-${m[3]?.padStart(2, '0')}`;
  return isValidDay(day) ? day : null;
}

export interface CsvSession {
  line: number;
  code: string;
  day: string;
  start: number;
  end: number;
}

export type CsvProblem =
  | { line: number; kind: 'columns' }
  | { line: number; kind: 'day' | 'time'; value: string }
  | { line: number; kind: 'span' }
  | { line: number; kind: 'room' | 'ambiguous'; value: string };

/**
 * Booking rows from CSV text: room code, day, start, end. A first line that is not a row
 * (a header) is skipped; extra columns are ignored.
 */
export function parseBookingCsv(text: string): { sessions: CsvSession[]; problems: CsvProblem[] } {
  const records = parseCsvRecords(text.replace(/^\uFEFF/, ''), sniffDelimiter(text));
  const sessions: CsvSession[] = [];
  const problems: CsvProblem[] = [];
  records.forEach((record, index) => {
    const [code = '', dayText = '', startText = '', endText = ''] = record.cells;
    // A header row: neither its day nor its start reads as one.
    if (index === 0 && parseDay(dayText) === null && Number.isNaN(parseTime(startText))) return;
    if (record.cells.length < 4 || !code) {
      problems.push({ line: record.line, kind: 'columns' });
      return;
    }
    const day = parseDay(dayText);
    const start = parseTime(startText);
    const end = parseTime(endText);
    if (day === null) problems.push({ line: record.line, kind: 'day', value: dayText });
    else if (!Number.isFinite(start))
      problems.push({ line: record.line, kind: 'time', value: startText });
    else if (!Number.isFinite(end))
      problems.push({ line: record.line, kind: 'time', value: endText });
    else if (start >= end) problems.push({ line: record.line, kind: 'span' });
    else sessions.push({ line: record.line, code, day, start, end });
  });
  return { sessions, problems };
}

/** Text of an uploaded file: UTF-8 when it decodes cleanly, else GBK (Excel on Chinese Windows). */
export async function readTextFile(file: Blob): Promise<string> {
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    return new TextDecoder('gbk').decode(bytes);
  }
}
