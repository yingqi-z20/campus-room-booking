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
