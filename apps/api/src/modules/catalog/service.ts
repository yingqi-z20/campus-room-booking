import type {
  CatalogEntryInput,
  CatalogKind,
  CatalogResponse,
  CatalogUsage,
  NamedRef,
  TermInput,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { loadAccess, recheckSchoolAdmin, requireSchoolAdmin } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { roomCodeKey } from '../rooms/codes.ts';

type EntryInput = z.output<typeof CatalogEntryInput>;
type TermFields = z.output<typeof TermInput>;

const entryJson = (table: string, extra = '') =>
  sql.raw(`(select coalesce(json_agg(json_build_object('id', id, 'code', code, 'name', name,
      'nameEn', name_en, 'sort', sort${extra}) order by sort, code), '[]') from ${table})`);

/** Every catalog list in one round trip (they are small and change rarely). */
export async function getCatalog(q: Queryable): Promise<CatalogResponse> {
  const row = await q.one<CatalogResponse>(sql`
    select ${entryJson('campuses')} as campuses,
           ${entryJson('buildings', `, 'campusId', campus_id`)} as buildings,
           ${entryJson('departments')} as departments,
           ${entryJson('tags')} as tags,
           (select coalesce(json_agg(json_build_object('id', id, 'name', name, 'nameEn', name_en,
                     'firstDay', first_day, 'lastDay', last_day) order by first_day desc), '[]')
              from terms) as terms`);
  if (!row) throw new Error('catalog query returned no row');
  return row;
}

/** Resolve each required code exactly, or by a unique case-folded match across the catalog. */
export async function resolveTagCodes(q: Queryable, codes: readonly string[]) {
  const requested = [...new Set(codes)];
  if (requested.length === 0) return [];
  const rows = await q.query<{
    id: string;
    code: string;
    name: string;
    name_en: string | null;
  }>(sql`
    select id, code, name, name_en from (
      select t.id, t.code, t.name, t.name_en, input.spelling, input.ord,
             count(*) over (partition by input.ord) as matches
      from unnest(${sql.param(requested)}::text[]) with ordinality as input(spelling, ord)
      join tags t on ${roomCodeKey(sql`t.code`)} = ${roomCodeKey(sql`input.spelling`)}
    ) candidates where code = spelling or matches = 1 order by ord`);
  if (rows.length !== requested.length) return null;
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

/** Resolve exact codes and names first. A shortened building name needs confirmation. */
export function matchingLocations(
  q: Queryable,
  table: 'campuses' | 'buildings' | 'departments',
  term: string,
  campusId: string | undefined,
  limit: number,
) {
  const key = roomCodeKey(sql`${term}::text`);
  const code = roomCodeKey(sql`l.code`);
  const name = roomCodeKey(sql`l.name`);
  const english = roomCodeKey(sql`l.name_en`);
  const building = table === 'buildings';
  // 逸夫楼 can refer to 逸夫教学楼. Offer the catalog name for confirmation.
  const prefix = building && term.endsWith('楼') && term.length >= 3 ? term.slice(0, -1) : null;
  return q.query<NamedRef & { campus: NamedRef | null; suggestion: boolean }>(sql`
    with candidates as (
      select l.id, l.code, l.name, l.name_en as "nameEn", l.sort,
             ${building ? sql`json_build_object('id', c.id, 'code', c.code, 'name', c.name, 'nameEn', c.name_en)` : sql`null`} as campus,
             case when l.code = ${term} then 1 when ${code} = ${key} then 2
                  when ${name} = ${key} then 3 when ${english} = ${key} then 4
                  when strpos(${code}, ${key}) > 0 or strpos(${name}, ${key}) > 0 or strpos(${english}, ${key}) > 0 then 5
                  ${prefix ? sql`when starts_with(l.name, ${prefix}) and right(l.name, 1) = '楼' then 6` : sql``}
             end as rank
      from ${sql.identifier(table)} l
      ${building ? sql`join campuses c on c.id = l.campus_id` : sql``}
      ${building && campusId ? sql`where l.campus_id = ${campusId}` : sql``}
    )
    select id, code, name, "nameEn", campus, rank = 6 as suggestion from (
      -- Partial matches and possible abbreviations belong on the same choice card.
      select * from candidates where rank is not null order by least(rank, 5) fetch first row with ties
    ) best order by rank, sort, code, id limit ${limit}`);
}

const counted = (table: string, column: string, where = '') =>
  sql.raw(`(select ${column} as id, count(*)::int as n from ${table} ${where} group by ${column})`);

/** Where each catalog entry is used, so administrators know what a change or delete affects. */
export async function getCatalogUsage(ctx: AppContext, actor: Actor): Promise<CatalogUsage> {
  requireSchoolAdmin(await loadAccess(ctx.db, actor.userId));
  const row = await ctx.db.one<CatalogUsage>(sql`
    select
      (select coalesce(json_object_agg(c.id, json_build_object(
                'buildings', coalesce(b.n, 0), 'rooms', coalesce(r.n, 0))), '{}')
         from campuses c
         left join ${counted('buildings', 'campus_id')} b on b.id = c.id
         left join ${counted('rooms', 'campus_id')} r on r.id = c.id) as campuses,
      (select coalesce(json_object_agg(b.id, json_build_object('rooms', coalesce(r.n, 0))), '{}')
         from buildings b
         left join ${counted('rooms', 'building_id')} r on r.id = b.id) as buildings,
      (select coalesce(json_object_agg(d.id, json_build_object(
                'rooms', coalesce(r.n, 0), 'users', coalesce(u.n, 0),
                'templates', coalesce(tt.n, 0), 'admins', coalesce(a.n, 0))), '{}')
         from departments d
         left join ${counted('rooms', 'department_id')} r on r.id = d.id
         left join ${counted('users', 'department_id', 'where department_id is not null')} u
           on u.id = d.id
         left join ${counted('time_templates', 'department_id', 'where department_id is not null')} tt
           on tt.id = d.id
         left join ${counted('admin_roles', 'department_id', 'where department_id is not null')} a
           on a.id = d.id) as departments,
      (select coalesce(json_object_agg(t.id, json_build_object('rooms', coalesce(r.n, 0))), '{}')
         from tags t
         left join ${counted('room_tags', 'tag_id')} r on r.id = t.id) as tags`);
  if (!row) throw new Error('catalog usage query returned no row');
  return row;
}

/**
 * Runs a catalog change for school administrators. Saving or deleting an entry may wait
 * for others changing the same entries or saving rows that refer to them, so the role is
 * checked again at the end.
 */
async function schoolAdminTx<T>(
  ctx: AppContext,
  actor: Actor,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return ctx.db.tx(async (tx) => {
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const result = await fn(tx);
    await recheckSchoolAdmin(tx, actor.userId);
    return result;
  });
}

/** Creates (id = null) or replaces a campus, building, department or tag. */
export async function saveCatalogEntry(
  ctx: AppContext,
  actor: Actor,
  kind: CatalogKind,
  id: string | null,
  input: EntryInput,
): Promise<{ id: string }> {
  const building = kind === 'buildings';
  if (building && !input.campusId) {
    throw new AppError('VALIDATION_FAILED', { issues: [{ path: 'campusId', code: 'required' }] });
  }
  const table = sql.raw(kind);
  const campusId = input.campusId ?? null;
  return schoolAdminTx(ctx, actor, async (tx) => {
    let rowId = id;
    if (rowId === null) {
      rowId = uuidv7();
      await tx.query(
        building
          ? sql`insert into buildings (id, code, name, name_en, sort, campus_id)
                values (${rowId}, ${input.code}, ${input.name}, ${input.nameEn}, ${input.sort}, ${campusId})`
          : sql`insert into ${table} (id, code, name, name_en, sort)
                values (${rowId}, ${input.code}, ${input.name}, ${input.nameEn}, ${input.sort})`,
      );
    } else {
      const updated = await tx.exec(sql`
        update ${table} set code = ${input.code}, name = ${input.name}, name_en = ${input.nameEn},
          sort = ${input.sort} ${building ? sql`, campus_id = ${campusId}` : sql``}
        where id = ${rowId}`);
      if (updated === 0) throw new AppError('NOT_FOUND');
    }
    await audit(tx, actor, {
      action: id === null ? 'catalog.create' : 'catalog.update',
      targetType: kind,
      targetId: rowId,
      data: { code: input.code, name: input.name },
    });
    return { id: rowId };
  });
}

export async function deleteCatalogEntry(
  ctx: AppContext,
  actor: Actor,
  kind: CatalogKind,
  id: string,
): Promise<void> {
  await schoolAdminTx(ctx, actor, async (tx) => {
    if (kind === 'departments') {
      // Deleting would silently drop administrator roles and memberships: refuse instead.
      const used = await tx.one<{ used: boolean }>(sql`
        select exists (select 1 from users where department_id = ${id})
            or exists (select 1 from admin_roles where department_id = ${id}) as used`);
      if (used?.used) throw new AppError('IN_USE');
    }
    const row = await tx.one<{ code: string; name: string }>(
      sql`delete from ${sql.raw(kind)} where id = ${id} returning code, name`,
    );
    if (!row) throw new AppError('NOT_FOUND');
    await audit(tx, actor, {
      action: 'catalog.delete',
      targetType: kind,
      targetId: id,
      data: { code: row.code, name: row.name },
    });
  });
}

export async function saveTerm(
  ctx: AppContext,
  actor: Actor,
  id: string | null,
  input: TermFields,
): Promise<{ id: string }> {
  return schoolAdminTx(ctx, actor, async (tx) => {
    let rowId = id;
    if (rowId === null) {
      rowId = uuidv7();
      await tx.query(sql`
        insert into terms (id, name, name_en, first_day, last_day)
        values (${rowId}, ${input.name}, ${input.nameEn}, ${input.firstDay}, ${input.lastDay})`);
    } else {
      const updated = await tx.exec(sql`
        update terms set name = ${input.name}, name_en = ${input.nameEn},
          first_day = ${input.firstDay}, last_day = ${input.lastDay}
        where id = ${rowId}`);
      if (updated === 0) throw new AppError('NOT_FOUND');
    }
    await audit(tx, actor, {
      action: id === null ? 'term.create' : 'term.update',
      targetType: 'term',
      targetId: rowId,
      data: { name: input.name, firstDay: input.firstDay, lastDay: input.lastDay },
    });
    return { id: rowId };
  });
}

export async function deleteTerm(ctx: AppContext, actor: Actor, id: string): Promise<void> {
  await schoolAdminTx(ctx, actor, async (tx) => {
    const row = await tx.one<{ name: string }>(
      sql`delete from terms where id = ${id} returning name`,
    );
    if (!row) throw new AppError('NOT_FOUND');
    await audit(tx, actor, {
      action: 'term.delete',
      targetType: 'term',
      targetId: id,
      data: { name: row.name },
    });
  });
}
