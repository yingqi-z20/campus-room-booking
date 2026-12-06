import { z } from 'zod';

/**
 * CSV imports: a file is previewed (every row checked against the current data) and then
 * applied as a whole with the preview's token. Empty cells keep the current value of
 * existing records.
 */
export const IMPORT_KINDS = ['users', 'rooms'] as const;
export const ImportKind = z.enum(IMPORT_KINDS);
export type ImportKind = z.infer<typeof ImportKind>;

export const CSV_UPLOAD_FIELD = 'file';
export const CsvUploadBody = z
  .object({ [CSV_UPLOAD_FIELD]: z.file().describe('CSV import file') })
  .catchall(z.string());

export const MAX_IMPORT_ROWS = 5000;

export const USER_IMPORT_COLUMNS = ['username', 'name', 'email', 'phone', 'department'] as const;
export const ROOM_IMPORT_COLUMNS = [
  'code',
  'name',
  'nameEn',
  'campus',
  'building',
  'department',
  'floor',
  'capacity',
  'description',
  'tags',
  'template',
] as const;
export type ImportColumn =
  (typeof USER_IMPORT_COLUMNS)[number] | (typeof ROOM_IMPORT_COLUMNS)[number];

/** Accepted header names per column (compared case-insensitively, spaces ignored). */
export const IMPORT_HEADERS: {
  users: Record<(typeof USER_IMPORT_COLUMNS)[number], readonly string[]>;
  rooms: Record<(typeof ROOM_IMPORT_COLUMNS)[number], readonly string[]>;
} = {
  users: {
    username: ['username', 'account', '账号', '用户名', '学工号', '工号', '学号'],
    name: ['name', '姓名'],
    email: ['email', 'e-mail', 'mail', '邮箱', '电子邮箱', '电子邮件'],
    phone: ['phone', 'tel', 'telephone', 'mobile', '电话', '联系电话', '手机', '手机号'],
    department: ['department', '院系', '部门', '单位'],
  },
  rooms: {
    code: ['Resource code', '资源编号', 'code', '编号', 'roomcode', '房间编号', '房间号'],
    name: ['Resource name', '资源名称', 'name', '名称', 'Room name', '房间名称'],
    nameEn: ['name_en', 'nameen', 'englishname', '英文名称', '英文名'],
    campus: ['campus', '校区'],
    building: ['Location', '地点', 'building', '楼宇', '楼栋', '建筑'],
    department: ['department', '院系', '部门', '归属院系', '单位'],
    floor: ['floor', '楼层'],
    capacity: ['capacity', '容量', '人数上限', '人数', 'seats', '座位数'],
    description: ['description', '简介', '说明', '描述'],
    tags: ['tags', '标签', '设施'],
    template: ['template', '开放时段模板', '作息模板', '时间模板', '模板'],
  },
};

/** Columns that must be present in the header row. */
export const IMPORT_KEY_COLUMN = { users: 'username', rooms: 'code' } as const;

export const IMPORT_ISSUES = [
  // The file as a whole
  'UNREADABLE',
  'EMPTY_FILE',
  'MISSING_COLUMN',
  'DUPLICATE_COLUMN',
  'TOO_MANY_ROWS',
  // A row
  'REQUIRED',
  'INVALID',
  'DUPLICATE_ROW',
  'UNKNOWN',
  'AMBIGUOUS',
  'AMBIGUOUS_ROOM_CODE',
  'MISMATCH',
  'NOT_APPLICABLE',
  'FORBIDDEN',
] as const;
export type ImportIssueCode = (typeof IMPORT_ISSUES)[number];

export const ImportIssue = z.object({
  code: z.enum(IMPORT_ISSUES),
  column: z.string().nullable(),
  /** The offending value; the earlier line for DUPLICATE_ROW; the limit for TOO_MANY_ROWS. */
  value: z.string().nullable(),
});
export type ImportIssue = z.infer<typeof ImportIssue>;

export const IMPORT_ACTIONS = ['create', 'update', 'unchanged', 'error'] as const;

export const ImportRow = z.object({
  line: z.number().int(),
  /** Username or room code, as read. */
  key: z.string(),
  action: z.enum(IMPORT_ACTIONS),
  /** Columns set (create) or changed (update). */
  changes: z.array(z.string()),
  issues: z.array(ImportIssue),
});
export type ImportRow = z.infer<typeof ImportRow>;

export const ImportPreview = z.object({
  kind: ImportKind,
  /** Confirms exactly this outcome; null when the file cannot be applied. */
  token: z.string().nullable(),
  /** Recognised columns, in file order. */
  columns: z.array(z.string()),
  /** Original labels of columns skipped during this import. */
  ignored: z.array(z.string()),
  problems: z.array(ImportIssue),
  rows: z.array(ImportRow),
  counts: z.object({
    create: z.number().int(),
    update: z.number().int(),
    unchanged: z.number().int(),
    error: z.number().int(),
  }),
});
export type ImportPreview = z.infer<typeof ImportPreview>;

export const ImportApplyQuery = z.object({ token: z.string().min(1).max(200) });

export const ImportResult = z.object({
  created: z.number().int(),
  updated: z.number().int(),
  unchanged: z.number().int(),
});
export type ImportResult = z.infer<typeof ImportResult>;
