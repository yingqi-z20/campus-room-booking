import {
  Code,
  LongText,
  OptionalText,
  RequiredText,
  type ImportIssue,
  type ImportPreview,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { randomToken, sha256Hex, uuidv7 } from '../../lib/ids.ts';
import {
  assertAdministers,
  canAdministerDepartment,
  loadAccess,
  requireAdministrator,
  type Access,
} from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { keyedRoomCodes, roomCodeKey } from '../rooms/codes.ts';
import { campusToday, currentAssignments } from '../rooms/service.ts';
import { loadSettings } from '../settings/service.ts';
import { counts, type Planned } from './plan.ts';
import {
  isEnglishResourceName,
  issue,
  readSheet,
  resolveNamed,
  type Named,
  type Sheet,
} from './sheet.ts';

type Column =
  | 'code'
  | 'name'
  | 'nameEn'
  | 'campus'
  | 'building'
  | 'department'
  | 'floor'
  | 'capacity'
  | 'description'
  | 'tags'
  | 'template';

interface ExistingRoom {
  id: string;
  code: string;
  code_key: string;
  name: string;
  name_en: string | null;
  campus_id: string;
  building_id: string;
  department_id: string;
  floor: string | null;
  capacity: number;
  description: string;
  tag_ids: string[];
}

interface Building extends Named {
  campus_id: string;
}

interface Template {
  id: string;
  name: string;
  name_en: string | null;
  department_id: string | null;
}

interface RoomOp {
  id: string;
  create: boolean;
  code: string;
  name: string;
  name_en: string | null;
  campus_id: string;
  building_id: string;
  department_id: string;
  floor: string | null;
  capacity: number;
  description: string;
  tag_ids: string[];
  template_id: string | null;
  changes: string[];
}

const TAG_SEPARATORS = /[|;；、,，]/u;
const MAX_TAGS = 50;

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

const storedCodeKey = roomCodeKey(sql`code`);

async function roomCodeKeys(q: Queryable, sheet: Sheet<Column>) {
  const rows = await q.query<{ code: string; code_key: string }>(
    keyedRoomCodes(sheet.rows.map((row) => row.values.code)),
  );
  return new Map(rows.map((row) => [row.code, row.code_key]));
}

function matchingRoomCodes(keys: ReadonlyMap<string, string>) {
  return sql`(code = any(${sql.param([...keys.keys()])}::text[])
           or ${storedCodeKey} = any(${sql.param([...new Set(keys.values())])}::text[]))`;
}

async function planRooms(
  q: Queryable,
  ctx: AppContext,
  access: Access,
  sheet: Sheet<Column>,
  keys: ReadonlyMap<string, string>,
): Promise<Planned<RoomOp> & { existingRoomIds: string[] }> {
  const [existing, campuses, buildings, departments, tags, templates] = await Promise.all([
    q.query<ExistingRoom>(sql`
      select r.id, r.code, ${storedCodeKey} as code_key, r.name, r.name_en, r.campus_id,
             r.building_id, r.department_id, r.floor, r.capacity, r.description,
             coalesce((select array_agg(t.tag_id order by t.tag_id) from room_tags t
                       where t.room_id = r.id), '{}') as tag_ids
      from rooms r where ${matchingRoomCodes(keys)}`),
    q.query<Named>(sql`select id, code, name, name_en from campuses`),
    q.query<Building>(sql`select id, code, name, name_en, campus_id from buildings`),
    q.query<Named>(sql`select id, code, name, name_en from departments`),
    q.query<Named>(sql`select id, code, name, name_en from tags`),
    q.query<Template>(sql`
      select id, name, name_en, department_id from (
        select distinct on (family_id) id, name, name_en, department_id, archived_at
        from time_templates order by family_id, version desc) latest
      where archived_at is null`),
  ]);
  // Department-specific templates still assigned to rooms (for department changes).
  const assigned = await q.query<{ room_id: string; department_id: string }>(sql`
    select distinct a.room_id, t.department_id
    from room_template_assignments a join time_templates t on t.id = a.template_id
    where a.room_id = any(${sql.param(existing.map((r) => r.id))}::uuid[])
      and ${currentAssignments(sql`a.room_id`, ctx.config.campusTz)}
      and t.department_id is not null`);

  const exact = new Map(existing.map((r) => [r.code, r]));
  const folded = Map.groupBy(existing, (r) => r.code_key);
  const seen = new Map<string, number>();
  // A report copied down to just its identifying columns can still contain the translation.
  const displayNameOnly = isEnglishResourceName(sheet.labels.name ?? '') && !sheet.labels.nameEn;

  const rows = sheet.rows.map((row) => {
    const v = row.values;
    const issues: ImportIssue[] = [];
    const code = Code.safeParse(v.code);
    const key = keys.get(v.code) ?? v.code;
    const previousLine = seen.get(key);
    if (!v.code) issues.push(issue('REQUIRED', 'code'));
    else if (!code.success) issues.push(issue('INVALID', 'code', v.code));
    else if (previousLine !== undefined) {
      issues.push(issue('DUPLICATE_ROW', 'code', String(previousLine)));
    } else seen.set(key, row.line);
    const exactMatch = exact.get(v.code);
    const candidates = folded.get(key) ?? [];
    if (code.success && !exactMatch && candidates.length > 1) {
      issues.push(issue('AMBIGUOUS_ROOM_CODE', 'code', v.code));
      return { line: row.line, key: v.code, action: 'error' as const, changes: [], issues };
    }
    const current = code.success ? (exactMatch ?? candidates[0]) : undefined;
    if (current && !canAdministerDepartment(access, current.department_id)) {
      issues.push(issue('FORBIDDEN', 'code', v.code));
    }

    const parse = <T>(column: Column, schema: z.ZodType<T>): T | undefined => {
      const parsed = schema.safeParse(v[column]);
      if (parsed.success) return parsed.data;
      issues.push(issue('INVALID', column, v[column]));
      return undefined;
    };
    const existingTranslation = displayNameOnly && v.name === current?.name_en;
    const name = v.name && !existingTranslation ? parse('name', RequiredText(80)) : current?.name;
    const nameEn = v.nameEn ? parse('nameEn', OptionalText(120)) : (current?.name_en ?? null);
    const floor = v.floor ? parse('floor', OptionalText(20)) : (current?.floor ?? null);
    const description = v.description
      ? parse('description', LongText(2500))
      : (current?.description ?? '');

    let campusId = current?.campus_id;
    let campusGiven = false;
    if (v.campus) {
      const found = resolveNamed(campuses, v.campus);
      if ('ok' in found) {
        campusId = found.ok.id;
        campusGiven = true;
      } else issues.push(issue(found.issue, 'campus', v.campus));
    }
    let buildingId = current?.building_id;
    if (v.building) {
      const within = campusGiven ? buildings.filter((b) => b.campus_id === campusId) : buildings;
      const found = resolveNamed(within, v.building);
      if ('ok' in found) {
        buildingId = found.ok.id;
        if (!campusGiven) campusId = found.ok.campus_id;
      } else if (campusGiven && 'ok' in resolveNamed(buildings, v.building)) {
        issues.push(issue('MISMATCH', 'building', v.building));
      } else issues.push(issue(found.issue, 'building', v.building));
    } else if (campusGiven && current) {
      const building = buildings.find((b) => b.id === current.building_id);
      if (building && building.campus_id !== campusId) issues.push(issue('MISMATCH', 'building'));
    }

    let departmentId = current?.department_id;
    if (v.department) {
      const found = resolveNamed(departments, v.department);
      if (!('ok' in found)) issues.push(issue(found.issue, 'department', v.department));
      else if (!canAdministerDepartment(access, found.ok.id)) {
        issues.push(issue('FORBIDDEN', 'department', v.department));
      } else departmentId = found.ok.id;
    }
    if (current && departmentId && departmentId !== current.department_id) {
      const foreign = assigned.some(
        (a) => a.room_id === current.id && a.department_id !== departmentId,
      );
      if (foreign) issues.push(issue('NOT_APPLICABLE', 'department', v.department));
    }

    let capacity = current?.capacity;
    if (v.capacity) {
      const n = /^\d{1,6}$/.test(v.capacity) ? Number(v.capacity) : NaN;
      if (n >= 1 && n <= 100_000) capacity = n;
      else issues.push(issue('INVALID', 'capacity', v.capacity));
    }

    let tagIds = current?.tag_ids ?? [];
    if (v.tags) {
      const names = [...new Set(v.tags.split(TAG_SEPARATORS).map((s) => s.trim()))].filter(Boolean);
      if (names.length > MAX_TAGS) issues.push(issue('INVALID', 'tags', v.tags));
      const ids = names.flatMap((n) => {
        const found = resolveNamed(tags, n);
        if ('ok' in found) return [found.ok.id];
        issues.push(issue(found.issue, 'tags', n));
        return [];
      });
      tagIds = [...new Set(ids)].sort();
    }

    let templateId: string | null = null;
    if (!current) {
      if (!v.template) issues.push(issue('REQUIRED', 'template'));
      else {
        const lower = v.template.toLowerCase();
        const named = templates.filter(
          (t) => t.name === v.template || t.name_en?.toLowerCase() === lower,
        );
        const usable = named.filter(
          (t) => t.department_id === null || t.department_id === departmentId,
        );
        if (named.length === 0) issues.push(issue('UNKNOWN', 'template', v.template));
        else if (usable.length === 0) {
          if (departmentId) issues.push(issue('NOT_APPLICABLE', 'template', v.template));
        } else if (usable.length > 1) issues.push(issue('AMBIGUOUS', 'template', v.template));
        else templateId = usable[0]?.id ?? null;
      }
      if (!v.name) issues.push(issue('REQUIRED', 'name'));
      if (!v.building) issues.push(issue('REQUIRED', 'building'));
      if (!v.department) issues.push(issue('REQUIRED', 'department'));
      if (!v.capacity) issues.push(issue('REQUIRED', 'capacity'));
    }

    if (
      issues.length > 0 ||
      !code.success ||
      name === undefined ||
      nameEn === undefined ||
      floor === undefined ||
      description === undefined ||
      !campusId ||
      !buildingId ||
      !departmentId ||
      capacity === undefined
    ) {
      return { line: row.line, key: v.code, action: 'error' as const, changes: [], issues };
    }
    const changes = current
      ? [
          ...(current.name !== name ? ['name'] : []),
          ...(current.name_en !== nameEn ? ['nameEn'] : []),
          ...(current.campus_id !== campusId ? ['campus'] : []),
          ...(current.building_id !== buildingId ? ['building'] : []),
          ...(current.department_id !== departmentId ? ['department'] : []),
          ...(current.floor !== floor ? ['floor'] : []),
          ...(current.capacity !== capacity ? ['capacity'] : []),
          ...(current.description !== description ? ['description'] : []),
          ...(!sameList(current.tag_ids, tagIds) ? ['tags'] : []),
        ]
      : (
          [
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
          ] as const
        ).filter((c) => c === 'code' || v[c] !== '');
    const op: RoomOp = {
      id: current?.id ?? '',
      create: !current,
      code: current?.code ?? code.data,
      name,
      name_en: nameEn,
      campus_id: campusId,
      building_id: buildingId,
      department_id: departmentId,
      floor,
      capacity,
      description,
      tag_ids: tagIds,
      template_id: templateId,
      changes,
    };
    const action = !current ? 'create' : changes.length > 0 ? 'update' : 'unchanged';
    return { line: row.line, key: v.code, action, changes, issues, op } as const;
  });

  const ops = rows.flatMap((r) => (r.op && r.action !== 'unchanged' ? [r.op] : []));
  const token = sha256Hex(
    JSON.stringify([
      'rooms',
      rows.map((r) => [r.line, r.action, r.changes]),
      ops.map((o) => [
        o.id,
        o.code,
        o.name,
        o.name_en,
        o.campus_id,
        o.building_id,
        o.department_id,
        o.floor,
        o.capacity,
        o.description,
        o.tag_ids,
        o.template_id,
      ]),
    ]),
  );
  const preview: ImportPreview = {
    kind: 'rooms',
    token: sheet.problems.length === 0 && rows.every((r) => r.action !== 'error') ? token : null,
    columns: sheet.columns,
    ignored: sheet.ignored,
    problems: sheet.problems,
    rows: rows.map(({ line, key, action, changes, issues }) => ({
      line,
      key,
      action,
      changes: [...changes],
      issues,
    })),
    counts: counts(rows),
  };
  const existingRoomIds = rows.flatMap((r) => (r.op && !r.op.create ? [r.op.id] : []));
  return { preview, ops, existingRoomIds };
}

export async function previewRoomImport(
  q: Queryable,
  ctx: AppContext,
  viewerId: string,
  file: Buffer,
): Promise<ImportPreview> {
  const access = await loadAccess(q, viewerId);
  requireAdministrator(access);
  const sheet = readSheet('rooms', file);
  const keys = await roomCodeKeys(q, sheet);
  return (await planRooms(q, ctx, access, sheet, keys)).preview;
}

/**
 * Creates and updates rooms as previewed (all rows or none). New rooms take the default
 * rules and check-in settings and the given time template from today; existing rooms keep
 * their rules and schedule (change those on the room's own pages).
 */
export async function applyRoomImport(
  ctx: AppContext,
  actor: Actor,
  file: Buffer,
  token: string,
): Promise<{ created: number; updated: number; unchanged: number }> {
  const sheet = readSheet('rooms', file);
  return ctx.db.tx(
    async (tx) => {
      requireAdministrator(await loadAccess(tx, actor.userId));
      const keys = await roomCodeKeys(tx, sheet);
      const locked = await tx.query<{ id: string; department_id: string }>(sql`
        select id, department_id from rooms where ${matchingRoomCodes(keys)}
        order by id for no key update`);
      // After the locks, so that it sees a role taken away while this waited for them.
      const access = await loadAccess(tx, actor.userId);
      requireAdministrator(access);
      const { preview, ops, existingRoomIds } = await planRooms(tx, ctx, access, sheet, keys);
      if (preview.token === null) {
        throw new AppError('IMPORT_INVALID', {
          params: { count: preview.problems.length + preview.counts.error },
        });
      }
      if (preview.token !== token) throw new AppError('STALE_PLAN');
      const lockedDepartments = new Map(locked.map((r) => [r.id, r.department_id]));
      const departments = new Set(ops.map((o) => o.department_id));
      for (const id of existingRoomIds) {
        const source = lockedDepartments.get(id);
        // A room whose code changed to one in the file after the locks were taken is not locked.
        if (!source) throw new AppError('STALE_PLAN');
        departments.add(source);
      }

      const created = ops
        .filter((o) => o.create)
        .map((o) => ({ ...o, id: uuidv7(), qr_token: randomToken(24) }));
      const updated = ops.filter((o) => !o.create);
      if (created.length > 0) {
        const { rules, checkin } = (await loadSettings(tx)).roomDefaults;
        await tx.query(sql`
          insert into rooms (id, code, name, name_en, campus_id, building_id, department_id,
                             floor, capacity, description, qr_token, approval_mode,
                             max_advance_days, min_lead_minutes, max_duration_minutes,
                             max_active_bookings, department_only, checkin_mode,
                             checkin_open_before, checkin_close_after)
          select v.id, v.code, v.name, v.name_en, v.campus_id, v.building_id, v.department_id,
                 v.floor, v.capacity, v.description, v.qr_token, ${rules.approvalMode},
                 ${rules.maxAdvanceDays}::int, ${rules.minLeadMinutes}::int,
                 ${rules.maxDurationMinutes}::int, ${rules.maxActiveBookings}::int,
                 ${rules.departmentOnly}, ${checkin.mode}, ${checkin.openBefore}::int,
                 ${checkin.closeAfter}::int
          from jsonb_to_recordset(${JSON.stringify(created)}::jsonb)
            as v(id uuid, code text, name text, name_en text, campus_id uuid, building_id uuid,
                 department_id uuid, floor text, capacity int, description text, qr_token text)`);
        await tx.query(sql`
          insert into room_template_assignments (room_id, effective_from, template_id, created_by)
          select v.id, ${campusToday(ctx.config.campusTz)}, v.template_id, ${actor.userId}
          from jsonb_to_recordset(${JSON.stringify(created)}::jsonb) as v(id uuid, template_id uuid)`);
      }
      if (updated.length > 0) {
        await tx.query(sql`
          update rooms r set name = v.name, name_en = v.name_en, campus_id = v.campus_id,
            building_id = v.building_id, department_id = v.department_id, floor = v.floor,
            capacity = v.capacity, description = v.description, revision = r.revision + 1
          from jsonb_to_recordset(${JSON.stringify(updated)}::jsonb)
            as v(id uuid, name text, name_en text, campus_id uuid, building_id uuid,
                 department_id uuid, floor text, capacity int, description text)
          where r.id = v.id`);
      }
      const retagged = [...created, ...updated.filter((o) => o.changes.includes('tags'))];
      if (retagged.length > 0) {
        await tx.query(sql`
          delete from room_tags
          where room_id = any(${sql.param(retagged.map((o) => o.id))}::uuid[])`);
        const pairs = retagged.flatMap((o) => o.tag_ids.map((t) => ({ room_id: o.id, tag_id: t })));
        if (pairs.length > 0) {
          await tx.query(sql`
            insert into room_tags (room_id, tag_id)
            select v.room_id, v.tag_id
            from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as v(room_id uuid, tag_id uuid)`);
        }
      }
      await audit(tx, actor, [
        ...created.map((o) => ({
          action: 'room.create',
          targetType: 'room',
          targetId: o.id,
          roomId: o.id,
          departmentId: o.department_id,
          data: { code: o.code, name: o.name, source: 'import' },
        })),
        ...updated.map((o) => ({
          action: 'room.update',
          targetType: 'room',
          targetId: o.id,
          roomId: o.id,
          departmentId: o.department_id,
          data: { code: o.code, name: o.name, changed: o.changes, source: 'import' },
        })),
        { action: 'import.rooms', data: { ...preview.counts, rows: preview.rows.length } },
      ]);
      // Include unchanged rows and both sides of transfers, just as the preview does.
      await assertAdministers(tx, actor.userId, [...departments]);
      return {
        created: created.length,
        updated: updated.length,
        unchanged: preview.counts.unchanged,
      };
    },
    { lockTimeoutMs: 10_000 },
  );
}
