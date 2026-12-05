import { z } from 'zod';
import { LOCALES } from '../i18n/index.ts';
import { DAY_MINUTES, isValidDay, MAX_SLOT_LABEL, MAX_SLOTS_PER_DAY } from '../schedule.ts';

export const Id = z.uuid();
export const Day = z.string().refine(isValidDay, { message: 'invalid day' });
export const Minute = z.number().int().min(0).max(DAY_MINUTES);
export const LocaleSchema = z.enum(LOCALES);
/** ISO-8601 instant with offset, e.g. 2026-09-07T08:00:00.000Z */
export const Instant = z.iso.datetime({ offset: true });

/** Trimmed single-line text without control characters. */
export const Text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((s) => !/\p{Cc}/u.test(s), { message: 'control characters' });
/** Trimmed multi-line text; line endings normalised to \n, tabs allowed. */
export const LongText = (max: number) =>
  z
    .string()
    .transform((s) => s.replace(/\r\n?/g, '\n').trim())
    .pipe(
      z
        .string()
        .max(max)
        .refine((s) => !/[^\P{Cc}\n\t]/u.test(s), { message: 'control characters' }),
    );
/**
 * A telephone number as people write it: digits with spaces, dashes, dots, slashes or
 * brackets, an optional leading +, and an optional extension ("转 801", "ext. 12", "x12").
 */
export const PHONE_PATTERN =
  /^\+?[\d\s()./-]*\d[\d\s()./-]*(?:\s*(?:转|分机|ext\.?|x|#)\s*\d{1,6})?$/iu;
export const MAX_PHONE = 40;
/** A contact number (at least 3 digits); empty input means none. */
export const Phone = z
  .string()
  .trim()
  .max(MAX_PHONE)
  .nullish()
  .transform((s) => (s ? s.replace(/\s+/g, ' ') : null))
  .pipe(
    z
      .string()
      .regex(PHONE_PATTERN)
      .refine((s) => (s.match(/\d/g)?.length ?? 0) >= 3, { message: 'too few digits' })
      .nullable(),
  );

export const RequiredText = (max: number) => Text(max).pipe(z.string().min(1));
export const OptionalText = (max: number) =>
  Text(max)
    .nullish()
    .transform((s) => (s ? s : null));

export const Span = z
  .object({ start: Minute, end: Minute })
  .refine((s) => s.start < s.end, { message: 'start must be before end', path: ['end'] });

export const SlotSchema = z
  .object({
    start: Minute,
    end: Minute,
    label: Text(MAX_SLOT_LABEL).default(''),
    labelEn: Text(MAX_SLOT_LABEL).optional(),
  })
  .refine((s) => s.start < s.end, { message: 'start must be before end', path: ['end'] });

export const DaySlots = z.array(SlotSchema).max(MAX_SLOTS_PER_DAY);
export const WeeklySchema = z.array(DaySlots).length(7);

/** A bilingual display name: Chinese required, English optional. */
export const Names = {
  name: RequiredText(80),
  nameEn: OptionalText(120),
};

// ---- Pagination ----

export const PageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  });

export const CursorQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const cursorPageOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

/** Query-string list: "a,b,c" or repeated keys. */
export const QueryList = (inner: z.ZodType<string, string>, max = 100) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((v) =>
      (Array.isArray(v) ? v : v.split(',')).map((x) => x.trim()).filter((x) => x.length > 0),
    )
    .pipe(z.array(inner).max(max));

export const QueryBool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

export const Ok = z.object({ ok: z.literal(true) });

export type PageQueryInput = z.input<typeof PageQuery>;
export type Slot = z.infer<typeof SlotSchema>;
