import type { SQL } from 'drizzle-orm';
import { sql } from '../../db/client.ts';

/** Unicode case folding also matches final sigma and multi-character folds such as ß/ss. */
export function roomCodeKey(code: SQL): SQL {
  return sql`casefold(${code} collate pg_catalog.pg_unicode_fast)`;
}

/** Both the original spelling and its database-computed key are needed for exact matches. */
export function keyedRoomCodes(codes: readonly string[]): SQL {
  const distinct = [...new Set(codes)];
  return sql`select code, ${roomCodeKey(sql`code`)} as code_key
             from unnest(${sql.param(distinct)}::text[]) as input(code)`;
}

/** Resolve a name or code before other filters, keeping every match tied at the best rank. */
export function matchingRooms(term: string, scope: SQL): SQL {
  const key = roomCodeKey(sql`${term}::text`);
  const code = roomCodeKey(sql`r.code`);
  const name = roomCodeKey(sql`r.name`);
  const english = roomCodeKey(sql`r.name_en`);
  const rank = sql`case when r.code = ${term} then 4 when ${code} = ${key} then 3
    when ${key} in (${name}, ${english}) then 2
    when strpos(${code}, ${key}) > 0 or strpos(${name}, ${key}) > 0
      or strpos(${english}, ${key}) > 0 then 1 else 0 end`;
  return sql`select id, priority > 1 as exact
             from (select r.id, ${rank} as priority from rooms r where ${scope}) ranked
             where priority > 0 order by priority desc fetch first row with ties`;
}

export function matchingRoomIds(term: string, scope: SQL): SQL {
  return sql`select id from (${matchingRooms(term, scope)}) matches`;
}
