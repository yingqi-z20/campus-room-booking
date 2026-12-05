import { z } from 'zod';
import { Day, Id, OptionalText, RequiredText } from './common.ts';

/**
 * Stable codes identify catalog entries and rooms in CSV files and SSO claims
 * (a department claim may be "CS" or "计算机系").
 */
export const Code = z
  .string()
  .trim()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u, { message: 'invalid code' });

export const CatalogEntry = z.object({
  id: Id,
  code: z.string(),
  name: z.string(),
  nameEn: z.string().nullable(),
  sort: z.number().int(),
});
export type CatalogEntry = z.infer<typeof CatalogEntry>;

export const BuildingEntry = CatalogEntry.extend({ campusId: Id });
export type BuildingEntry = z.infer<typeof BuildingEntry>;

export const TermEntry = z.object({
  id: Id,
  name: z.string(),
  nameEn: z.string().nullable(),
  firstDay: Day,
  lastDay: Day,
});
export type TermEntry = z.infer<typeof TermEntry>;

export const CatalogResponse = z.object({
  campuses: z.array(CatalogEntry),
  buildings: z.array(BuildingEntry),
  departments: z.array(CatalogEntry),
  tags: z.array(CatalogEntry),
  terms: z.array(TermEntry),
});
export type CatalogResponse = z.infer<typeof CatalogResponse>;

const Count = z.number().int().nonnegative();

/**
 * How many records refer to each catalog entry, keyed by entry id (every entry is listed).
 * Rooms, buildings, templates and members keep an entry from being deleted; tags are
 * simply taken off their rooms.
 */
export const CatalogUsage = z.object({
  campuses: z.record(z.string(), z.object({ buildings: Count, rooms: Count })),
  buildings: z.record(z.string(), z.object({ rooms: Count })),
  departments: z.record(
    z.string(),
    z.object({ rooms: Count, users: Count, templates: Count, admins: Count }),
  ),
  tags: z.record(z.string(), z.object({ rooms: Count })),
});
export type CatalogUsage = z.infer<typeof CatalogUsage>;

export const CATALOG_KINDS = ['campuses', 'buildings', 'departments', 'tags'] as const;
export const CatalogKind = z.enum(CATALOG_KINDS);
export type CatalogKind = z.infer<typeof CatalogKind>;

/** Create or replace a catalog entry. `campusId` is required for buildings only. */
export const CatalogEntryInput = z.object({
  code: Code,
  name: RequiredText(80),
  nameEn: OptionalText(120),
  sort: z.number().int().min(-100_000).max(100_000).default(0),
  campusId: Id.optional(),
});
export type CatalogEntryInput = z.input<typeof CatalogEntryInput>;

export const TermInput = z
  .object({
    name: RequiredText(80),
    nameEn: OptionalText(120),
    firstDay: Day,
    lastDay: Day,
  })
  .refine((t) => t.firstDay <= t.lastDay, { path: ['lastDay'], message: 'before first day' });
export type TermInput = z.input<typeof TermInput>;

export const CreatedId = z.object({ id: Id });
