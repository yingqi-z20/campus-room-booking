import { parseCsvRecords, ScheduleError, sniffDelimiter } from '@rooms/shared';
import {
  IMPORT_HEADERS,
  IMPORT_KEY_COLUMN,
  MAX_IMPORT_ROWS,
  type ImportIssue,
  type ImportKind,
} from '@rooms/shared/contracts';
import { BOOKING_CSV_HEADER, STATS_CSV_HEADER } from '../stats/csv-headers.ts';

export interface SheetRow<C extends string> {
  line: number;
  /** Trimmed cell per recognised column; '' when empty or absent. */
  values: Record<C, string>;
}

export interface Sheet<C extends string> {
  /** Recognised columns, in file order. */
  columns: C[];
  ignored: string[];
  /** Problems with the file as a whole; rows are empty when there are any. */
  problems: ImportIssue[];
  rows: SheetRow<C>[];
}

/**
 * Text of an uploaded file: UTF-8 (with or without BOM), UTF-16 with BOM, or GB18030 as
 * saved by spreadsheet programs on Chinese systems. Null for binary or undecodable data.
 */
export function decodeText(buffer: Buffer): string | null {
  const decode = (encoding: string) => {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(buffer);
    } catch {
      return null;
    }
  };
  let text: string | null;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) text = decode('utf-16le');
  else if (buffer[0] === 0xfe && buffer[1] === 0xff) text = decode('utf-16be');
  else text = decode('utf-8') ?? decode('gb18030');
  return text === null || text.includes('\u0000') ? null : text;
}

/** Header comparison key: case, spaces, `_`/`-`, `*` markers and bracketed notes ignored. */
export function headerKey(header: string): string {
  return header
    .replace(/[(（[【].*?[)）\]】]/gu, '')
    .replace(/[\s_\-*:：]/gu, '')
    .toLowerCase();
}

// The two identifying columns can also be labelled "Room code" and "Room name".
const reportColumns = [BOOKING_CSV_HEADER.en, STATS_CSV_HEADER.en].map((header) =>
  header.map(headerKey).filter((key) => key !== 'resourcecode' && key !== 'resourcename'),
);

/** Undoes the spreadsheet formula guard added on export ('=…). */
function cellValue(raw: string | undefined): string {
  const s = raw ?? '';
  return /^'[=+\-@]/.test(s) ? s.slice(1) : s;
}

const issue = (
  code: ImportIssue['code'],
  column: string | null = null,
  value: string | null = null,
) => ({ code, column, value }) satisfies ImportIssue;

/** Reads a delimited text file whose first non-blank line names the columns. */
export function readSheet<K extends ImportKind>(
  kind: K,
  buffer: Buffer,
): Sheet<keyof (typeof IMPORT_HEADERS)[K] & string> {
  type C = keyof (typeof IMPORT_HEADERS)[K] & string;
  const headers = IMPORT_HEADERS[kind] as Record<C, readonly string[]>;
  const empty: Sheet<C> = { columns: [], ignored: [], problems: [], rows: [] };
  const text = decodeText(buffer);
  if (text === null) return { ...empty, problems: [issue('UNREADABLE')] };
  let records;
  try {
    records = parseCsvRecords(text, sniffDelimiter(text));
  } catch (error) {
    if (error instanceof ScheduleError) return { ...empty, problems: [issue('UNREADABLE')] };
    throw error;
  }
  const [header, ...data] = records;
  if (!header) return { ...empty, problems: [issue('EMPTY_FILE')] };

  const lookup = new Map<string, C>();
  for (const [column, names] of Object.entries(headers) as [C, readonly string[]][]) {
    for (const name of names) lookup.set(headerKey(name), column);
  }
  const index = new Map<string, number>();
  const columns: C[] = [];
  const ignored: string[] = [];
  const problems: ImportIssue[] = [];
  const fields = header.cells.map((label) => {
    const key = headerKey(label);
    return { label, key, column: lookup.get(key) };
  });
  // Appending an editable column to a complete report doesn't change its display name.
  // A partial sheet uses the template meaning only with an English-name or location column.
  const keys = new Set(fields.map(({ key }) => key));
  const skipDisplayName =
    kind === 'rooms' &&
    (!fields.some(({ column }) => column === 'nameEn' || column === 'building') ||
      reportColumns.some((report) => report.every((key) => keys.has(key))));
  fields.forEach(({ label, key, column }, i) => {
    const displayName = key === 'resourcename' || key === 'roomname';
    if (!column || (skipDisplayName && displayName)) {
      if (label) ignored.push(label);
    } else if (index.has(column)) {
      problems.push(issue('DUPLICATE_COLUMN', column));
    } else {
      index.set(column, i);
      columns.push(column);
    }
  });
  const key: string = IMPORT_KEY_COLUMN[kind];
  if (!index.has(key)) problems.push(issue('MISSING_COLUMN', key));
  if (data.length === 0) problems.push(issue('EMPTY_FILE'));
  if (data.length > MAX_IMPORT_ROWS) {
    problems.push(issue('TOO_MANY_ROWS', null, String(MAX_IMPORT_ROWS)));
  }
  if (problems.length > 0) return { columns, ignored, problems, rows: [] };

  const all = Object.keys(headers) as C[];
  const rows = data.map((record) => {
    const values = {} as Record<C, string>;
    for (const column of all) {
      const i = index.get(column);
      values[column] = i === undefined ? '' : cellValue(record.cells[i]);
    }
    return { line: record.line, values };
  });
  return { columns, ignored, problems, rows };
}

/** Catalog entry lookup by code (any case), Chinese name or English name (any case). */
export interface Named {
  id: string;
  code?: string | null;
  name: string;
  name_en: string | null;
}

export type Resolved<T> = { ok: T } | { issue: 'UNKNOWN' | 'AMBIGUOUS' };

export function resolveNamed<T extends Named>(entries: readonly T[], value: string): Resolved<T> {
  const lower = value.toLowerCase();
  const tiers = [
    entries.filter((e) => e.code?.toLowerCase() === lower),
    entries.filter((e) => e.name === value),
    entries.filter((e) => e.name_en?.toLowerCase() === lower),
  ];
  for (const found of tiers) {
    if (found.length === 1) return { ok: found[0] as T };
    if (found.length > 1) return { issue: 'AMBIGUOUS' };
  }
  return { issue: 'UNKNOWN' };
}

export { issue };
