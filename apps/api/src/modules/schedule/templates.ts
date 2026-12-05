import { cleanWeekly, ScheduleError, type WeeklySlots } from '@rooms/shared';
import type {
  TemplateFamily,
  TemplateInput,
  TemplateListQuery,
  TemplateVersionInput,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import {
  canAdministerDepartment,
  loadAccess,
  requireAdministrator,
  type Access,
} from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { campusToday } from '../rooms/service.ts';

/** Validated, sorted weekly slots with at least one opening. */
export function weeklyOrFail(weekly: z.output<typeof TemplateInput>['weekly']): WeeklySlots {
  let clean: WeeklySlots;
  try {
    clean = cleanWeekly(weekly);
  } catch (err) {
    if (err instanceof ScheduleError) {
      throw new AppError('VALIDATION_FAILED', { issues: [{ path: 'weekly', code: err.code }] });
    }
    throw err;
  }
  if (!clean.some((day) => day.length > 0)) throw new AppError('TEMPLATE_EMPTY');
  return clean;
}

const canEditTemplate = (access: Access, departmentId: string | null) =>
  departmentId === null ? access.schoolAdmin : canAdministerDepartment(access, departmentId);

/**
 * Throws FORBIDDEN unless the user may edit the templates of `departmentId` (null: the
 * public ones). Changes ask this first and, since a later statement may wait, once more last.
 */
async function assertEditsTemplates(q: Queryable, userId: string, departmentId: string | null) {
  if (!canEditTemplate(await loadAccess(q, userId), departmentId)) {
    throw new AppError('FORBIDDEN');
  }
}

interface VersionRow {
  id: string;
  family_id: string;
  version: number;
  name: string;
  name_en: string | null;
  department_id: string | null;
  weekly: WeeklySlots;
  created_at: Date;
  archived: boolean;
  department: { id: string; code: string; name: string; nameEn: string | null } | null;
}

/** Template families an administrator can use: public ones and their departments' ones. */
export async function listTemplates(
  q: Queryable,
  ctx: AppContext,
  viewerId: string,
  query: z.output<typeof TemplateListQuery>,
): Promise<TemplateFamily[]> {
  const access = await loadAccess(q, viewerId);
  requireAdministrator(access);
  const latest = await q.query<VersionRow>(sql`
    select t.id, t.family_id, t.version, t.name, t.name_en, t.department_id, t.weekly,
           t.created_at, t.archived_at is not null as archived,
           (select json_build_object('id', d.id, 'code', d.code, 'name', d.name, 'nameEn', d.name_en)
              from departments d where d.id = t.department_id) as department
    from time_templates t
    where t.version = (select max(x.version) from time_templates x where x.family_id = t.family_id)
      and (t.archived_at is not null) = ${query.archived}
      ${query.departmentId ? sql`and t.department_id = ${query.departmentId}` : sql``}
      ${
        access.schoolAdmin
          ? sql``
          : sql`and (t.department_id is null
                     or t.department_id = any(${sql.param(access.departmentIds)}::uuid[]))`
      }
    order by t.department_id nulls first, t.name, t.family_id`);
  if (latest.length === 0) return [];
  const families = latest.map((t) => t.family_id);
  const [versions, usage] = await Promise.all([
    q.query<{ family_id: string; id: string; version: number; name: string; created_at: Date }>(
      sql`select family_id, id, version, name, created_at from time_templates
          where family_id = any(${sql.param(families)}::uuid[]) order by version desc`,
    ),
    q.query<{ family_id: string; rooms: number }>(sql`
      select t.family_id, count(distinct a.room_id) as rooms
      from room_template_assignments a join time_templates t on t.id = a.template_id
      where t.family_id = any(${sql.param(families)}::uuid[])
        and a.effective_from >= coalesce(
          (select max(p.effective_from) from room_template_assignments p
            where p.room_id = a.room_id and p.effective_from <= ${campusToday(ctx.config.campusTz)}),
          '-infinity'::date)
      group by t.family_id`),
  ]);
  return latest.map((t) => ({
    familyId: t.family_id,
    department: t.department,
    latest: {
      id: t.id,
      familyId: t.family_id,
      version: t.version,
      name: t.name,
      nameEn: t.name_en,
      departmentId: t.department_id,
      weekly: t.weekly,
      createdAt: t.created_at.toISOString(),
    },
    versions: versions
      .filter((v) => v.family_id === t.family_id)
      .map((v) => ({
        id: v.id,
        version: v.version,
        name: v.name,
        createdAt: v.created_at.toISOString(),
      })),
    rooms: usage.find((u) => u.family_id === t.family_id)?.rooms ?? 0,
    archived: t.archived,
    canEdit: canEditTemplate(access, t.department_id),
  }));
}

export async function createTemplate(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof TemplateInput>,
): Promise<{ id: string }> {
  const weekly = weeklyOrFail(input.weekly);
  return ctx.db.tx(async (tx) => {
    await assertEditsTemplates(tx, actor.userId, input.departmentId);
    const id = uuidv7();
    await tx.query(sql`
      insert into time_templates (id, family_id, version, name, name_en, department_id, weekly,
                                  created_by)
      values (${id}, ${id}, 1, ${input.name}, ${input.nameEn}, ${input.departmentId},
              ${JSON.stringify(weekly)}::jsonb, ${actor.userId})`);
    await audit(tx, actor, {
      action: 'template.create',
      targetType: 'template',
      targetId: id,
      departmentId: input.departmentId,
      data: { name: input.name },
    });
    // The insert may have waited for someone deleting the department or changing its code.
    await assertEditsTemplates(tx, actor.userId, input.departmentId);
    return { id };
  });
}

/**
 * Saves a new version of a family (an archived family stays archived). Rooms keep their
 * version until switched explicitly.
 */
export async function addTemplateVersion(
  ctx: AppContext,
  actor: Actor,
  familyId: string,
  input: z.output<typeof TemplateVersionInput>,
): Promise<{ id: string }> {
  const weekly = weeklyOrFail(input.weekly);
  return ctx.db.tx(async (tx) => {
    const latest = await tx.one<{
      version: number;
      department_id: string | null;
      archived_at: Date | null;
    }>(sql`
      select version, department_id, archived_at from time_templates where family_id = ${familyId}
      order by version desc limit 1 for no key update`);
    if (!latest) throw new AppError('NOT_FOUND');
    await assertEditsTemplates(tx, actor.userId, latest.department_id);
    const id = uuidv7();
    await tx.query(sql`
      insert into time_templates (id, family_id, version, name, name_en, department_id, weekly,
                                  created_by, archived_at)
      values (${id}, ${familyId}, ${latest.version + 1}, ${input.name}, ${input.nameEn},
              ${latest.department_id}, ${JSON.stringify(weekly)}::jsonb, ${actor.userId},
              ${latest.archived_at})`);
    await audit(tx, actor, {
      action: 'template.version',
      targetType: 'template',
      targetId: id,
      departmentId: latest.department_id,
      data: { familyId, version: latest.version + 1, name: input.name },
    });
    // The insert may have waited for someone deleting the department or changing its code.
    await assertEditsTemplates(tx, actor.userId, latest.department_id);
    return { id };
  });
}

/** Archived families are hidden from pickers; rooms already using them are unaffected. */
export async function setTemplateArchived(
  ctx: AppContext,
  actor: Actor,
  familyId: string,
  archived: boolean,
): Promise<void> {
  await ctx.db.tx(async (tx) => {
    // Versions are immutable but for archiving, so the scope needs no lock.
    const latest = await tx.one<{ department_id: string | null }>(sql`
      select department_id from time_templates where family_id = ${familyId}
      order by version desc limit 1`);
    if (!latest) throw new AppError('NOT_FOUND');
    await assertEditsTemplates(tx, actor.userId, latest.department_id);
    await tx.query(sql`
      update time_templates set archived_at = ${archived ? sql`app_now()` : sql`null`}
      where family_id = ${familyId}`);
    await audit(tx, actor, {
      action: archived ? 'template.archive' : 'template.restore',
      targetType: 'template',
      targetId: familyId,
      departmentId: latest.department_id,
    });
    // The update may have waited for someone saving a new version or archiving it too.
    await assertEditsTemplates(tx, actor.userId, latest.department_id);
  });
}
