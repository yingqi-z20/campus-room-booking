import {
  DEFAULT_SETTINGS,
  NoShowPolicy,
  RoomDefaults,
  SETTING_KEYS,
  type SettingKey,
  type SettingsPatch,
  type SettingsResponse,
  type SystemSettings,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import {
  loadAccess,
  recheckSchoolAdmin,
  requireAdministrator,
  requireSchoolAdmin,
} from '../access/access.ts';
import { audit } from '../audit/audit.ts';

const SCHEMAS: { [K in SettingKey]: z.ZodType<SystemSettings[K]> } = {
  noShow: NoShowPolicy,
  roomDefaults: RoomDefaults,
};

interface Row {
  key: string;
  value: unknown;
  updated_at: Date;
  updated_by: { id: string; name: string; username: string } | null;
}

const isKey = (key: string): key is SettingKey => (SETTING_KEYS as readonly string[]).includes(key);

function merged(rows: readonly Row[]): SystemSettings {
  const out: SystemSettings = structuredClone(DEFAULT_SETTINGS);
  for (const row of rows) {
    if (!isKey(row.key)) continue;
    // A section that no longer validates (after an upgrade) falls back to its defaults.
    const parsed = SCHEMAS[row.key].safeParse(row.value);
    if (parsed.success) (out as Record<SettingKey, unknown>)[row.key] = parsed.data;
  }
  return out;
}

async function readRows(q: Queryable): Promise<Row[]> {
  return q.query<Row>(sql`
    select s.key, s.value, s.updated_at,
           (select json_build_object('id', u.id, 'name', u.name, 'username', u.username)
              from users u where u.id = s.updated_by) as updated_by
    from settings s where s.key = any(${sql.param([...SETTING_KEYS])}::text[])`);
}

/** Current settings with defaults for sections never changed. */
export async function loadSettings(q: Queryable): Promise<SystemSettings> {
  return merged(await readRows(q));
}

function toResponse(rows: readonly Row[]): SettingsResponse {
  const changes = Object.fromEntries(
    SETTING_KEYS.map((k) => [k, null]),
  ) as SettingsResponse['changes'];
  for (const row of rows) {
    if (isKey(row.key)) changes[row.key] = { at: row.updated_at.toISOString(), by: row.updated_by };
  }
  return { ...merged(rows), changes };
}

/** Administrators may read the settings (room forms show the defaults). */
export async function getSettings(q: Queryable, viewerId: string): Promise<SettingsResponse> {
  requireAdministrator(await loadAccess(q, viewerId));
  return toResponse(await readRows(q));
}

/** Applies a partial update; school administrators only. */
export async function updateSettings(
  ctx: AppContext,
  actor: Actor,
  patch: z.output<typeof SettingsPatch>,
): Promise<SettingsResponse> {
  return ctx.db.tx(async (tx) => {
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const keys = SETTING_KEYS.filter((k) => patch[k] !== undefined);
    if (keys.length > 0) {
      const locked = await tx.query<{ key: string; value: unknown }>(sql`
        select key, value from settings where key = any(${sql.param(keys)}::text[])
        order by key for update`);
      const current = merged(locked as Row[]);
      const next: SystemSettings = {
        noShow: { ...current.noShow, ...patch.noShow },
        roomDefaults: {
          rules: { ...current.roomDefaults.rules, ...patch.roomDefaults?.rules },
          checkin: { ...current.roomDefaults.checkin, ...patch.roomDefaults?.checkin },
        },
      };
      for (const key of keys) {
        const value = SCHEMAS[key].safeParse(next[key]);
        if (!value.success) {
          throw new AppError('VALIDATION_FAILED', { issues: [{ path: key, code: 'invalid' }] });
        }
        await tx.query(sql`
          insert into settings (key, value, updated_by) values (${key}, ${JSON.stringify(value.data)}::jsonb, ${actor.userId})
          on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by,
            updated_at = app_now()`);
      }
      await audit(
        tx,
        actor,
        keys.map((key) => ({
          action: 'settings.update',
          targetType: 'settings',
          targetId: key,
          data: { before: current[key], after: next[key] },
        })),
      );
      // Locking the settings may have waited for someone else changing them.
      await recheckSchoolAdmin(tx, actor.userId);
    }
    return toResponse(await readRows(tx));
  });
}
