import { parseCsvRecords, ScheduleError, sniffDelimiter } from '@rooms/shared';
import {
  IMPORT_HEADERS,
  IMPORT_KEY_COLUMN,
  MAX_IMPORT_ROWS,
  type ImportIssue,
  type ImportKind,
} from '@rooms/shared/contracts';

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

// The previously downloaded English import template used the report's display-name label.
// Recognize that complete template only. In edited sheets "name" is the writable column.
const legacyRoomTemplate = [
  'Resource code',
  'Resource name',
  'name_en',
  'campus',
  'Location',
  'department',
  'floor',
  'capacity',
  'description',
  'tags',
  'template',
].map(headerKey);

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
  const keys = new Set(header.cells.map(headerKey));
  // In Chinese booking exports 人数 is the attendance for one booking. Ordinary
  // resource lists also use that header for capacity. Look for booking-specific
  // columns or the session's date and time columns, even in a reordered export.
  if (
    kind === 'rooms' &&
    (['预约编号', '申请人', '签到', '处理原因', '处理说明', '申请时间', '处理时间'].some((key) =>
      keys.has(key),
    ) ||
      ['日期', '开始', '结束'].every((key) => keys.has(key)))
  ) {
    lookup.delete('人数');
  }
  const legacyTemplate =
    kind === 'rooms' &&
    header.cells.length === legacyRoomTemplate.length &&
    legacyRoomTemplate.every((key) => keys.has(key));
  header.cells.forEach((label, i) => {
    const key = headerKey(label);
    const column = lookup.get(legacyTemplate && key === 'resourcename' ? 'name' : key);
    if (!column) {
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
