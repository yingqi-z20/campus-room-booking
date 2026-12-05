import {
  Email,
  Phone,
  RequiredText,
  Username,
  type ImportIssue,
  type ImportPreview,
} from '@rooms/shared/contracts';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex, uuidv7 } from '../../lib/ids.ts';
import { loadAccess, recheckSchoolAdmin, requireSchoolAdmin } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { issue, readSheet, resolveNamed, type Named, type Sheet } from './sheet.ts';
import { counts, type Planned } from './plan.ts';

type Column = 'username' | 'name' | 'email' | 'phone' | 'department';

interface Existing {
  id: string;
  username: string;
  name: string;
  email: string | null;
  phone: string | null;
  department_id: string | null;
}

interface UserOp {
  id: string;
  username: string;
  name: string;
  email: string | null;
  phone: string | null;
  department_id: string | null;
  create: boolean;
  changes: string[];
}

async function planUsers(q: Queryable, sheet: Sheet<Column>): Promise<Planned<UserOp>> {
  const usernames = sheet.rows.flatMap((r) => {
    const parsed = Username.safeParse(r.values.username);
    return parsed.success ? [parsed.data] : [];
  });
  const [existing, departments] = await Promise.all([
    q.query<Existing>(sql`
      select id, username, name, email, phone, department_id from users
      where username = any(${sql.param(usernames)}::text[])`),
    q.query<Named>(sql`select id, code, name, name_en from departments`),
  ]);
  const byUsername = new Map(existing.map((u) => [u.username, u]));
  const seen = new Map<string, number>();

  const rows = sheet.rows.map((row) => {
    const v = row.values;
    const issues: ImportIssue[] = [];
    const username = Username.safeParse(v.username);
    if (!v.username) issues.push(issue('REQUIRED', 'username'));
    else if (!username.success) issues.push(issue('INVALID', 'username', v.username));
    else if (seen.has(username.data)) {
      issues.push(issue('DUPLICATE_ROW', 'username', String(seen.get(username.data))));
    } else seen.set(username.data, row.line);
    const current = username.success ? byUsername.get(username.data) : undefined;

    let name = current?.name ?? '';
    if (v.name) {
      const parsed = RequiredText(80).safeParse(v.name);
      if (parsed.success) name = parsed.data;
      else issues.push(issue('INVALID', 'name', v.name));
    } else if (!current) issues.push(issue('REQUIRED', 'name'));

    let email = current?.email ?? null;
    if (v.email) {
      const parsed = Email.safeParse(v.email);
      if (parsed.success) email = parsed.data;
      else issues.push(issue('INVALID', 'email', v.email));
    }

    let phone = current?.phone ?? null;
    if (v.phone) {
      const parsed = Phone.safeParse(v.phone);
      if (parsed.success) phone = parsed.data;
      else issues.push(issue('INVALID', 'phone', v.phone));
    }

    let departmentId = current?.department_id ?? null;
    if (v.department) {
      const found = resolveNamed(departments, v.department);
      if ('ok' in found) departmentId = found.ok.id;
      else issues.push(issue(found.issue, 'department', v.department));
    }

    if (issues.length > 0 || !username.success) {
      return { line: row.line, key: v.username, action: 'error' as const, changes: [], issues };
    }
    const changes = current
      ? [
          ...(current.name !== name ? ['name'] : []),
          ...(current.email !== email ? ['email'] : []),
          ...(current.phone !== phone ? ['phone'] : []),
          ...(current.department_id !== departmentId ? ['department'] : []),
        ]
      : [
          'username',
          'name',
          ...(email ? ['email'] : []),
          ...(phone ? ['phone'] : []),
          ...(departmentId ? ['department'] : []),
        ];
    const op: UserOp = {
      id: current?.id ?? '',
      username: username.data,
      name,
      email,
      phone,
      department_id: departmentId,
      create: !current,
      changes,
    };
    const action = !current ? 'create' : changes.length > 0 ? 'update' : 'unchanged';
    return { line: row.line, key: v.username, action, changes, issues, op } as const;
  });

  const ops = rows.flatMap((r) => (r.op && r.action !== 'unchanged' ? [r.op] : []));
  const token = sha256Hex(
    JSON.stringify([
      'users',
      rows.map((r) => [r.line, r.action, r.changes]),
      ops.map((o) => [o.id, o.username, o.name, o.email, o.phone, o.department_id]),
    ]),
  );
  const preview: ImportPreview = {
    kind: 'users',
    token: sheet.problems.length === 0 && rows.every((r) => r.action !== 'error') ? token : null,
    columns: sheet.columns,
    ignored: sheet.ignored,
    problems: sheet.problems,
    rows: rows.map(({ line, key, action, changes, issues }) => ({
      line,
      key,
      action,
      changes,
      issues,
    })),
    counts: counts(rows),
  };
  return { preview, ops };
}

export async function previewUserImport(
  q: Queryable,
  viewerId: string,
  file: Buffer,
): Promise<ImportPreview> {
  requireSchoolAdmin(await loadAccess(q, viewerId));
  return (await planUsers(q, readSheet('users', file))).preview;
}

/** Creates and updates people as previewed (all rows or none). */
export async function applyUserImport(
  ctx: AppContext,
  actor: Actor,
  file: Buffer,
  token: string,
): Promise<{ created: number; updated: number; unchanged: number }> {
  const sheet = readSheet('users', file);
  return ctx.db.tx(
    async (tx) => {
      requireSchoolAdmin(await loadAccess(tx, actor.userId));
      const usernames = sheet.rows.flatMap((r) => {
        const parsed = Username.safeParse(r.values.username);
        return parsed.success ? [parsed.data] : [];
      });
      await tx.query(sql`
        select id from users where username = any(${sql.param(usernames)}::text[])
        order by id for no key update`);
      const { preview, ops } = await planUsers(tx, sheet);
      if (preview.token === null) {
        throw new AppError('IMPORT_INVALID', {
          params: { count: preview.problems.length + preview.counts.error },
        });
      }
      if (preview.token !== token) throw new AppError('STALE_PLAN');

      const created = ops.filter((o) => o.create).map((o) => ({ ...o, id: uuidv7() }));
      const updated = ops.filter((o) => !o.create);
      if (created.length > 0) {
        await tx.query(sql`
          insert into users (id, username, name, email, phone, department_id, source)
          select v.id, v.username, v.name, v.email, v.phone, v.department_id, 'import'
          from jsonb_to_recordset(${JSON.stringify(created)}::jsonb)
            as v(id uuid, username text, name text, email text, phone text, department_id uuid)`);
      }
      if (updated.length > 0) {
        await tx.query(sql`
          update users u set name = v.name, email = v.email, phone = v.phone,
            department_id = v.department_id
          from jsonb_to_recordset(${JSON.stringify(updated)}::jsonb)
            as v(id uuid, name text, email text, phone text, department_id uuid)
          where u.id = v.id`);
      }
      await audit(tx, actor, [
        ...created.map((o) => ({
          action: 'user.create',
          targetType: 'user',
          targetId: o.id,
          data: { username: o.username, name: o.name, source: 'import' },
        })),
        ...updated.map((o) => ({
          action: 'user.update',
          targetType: 'user',
          targetId: o.id,
          data: { username: o.username, changed: o.changes, source: 'import' },
        })),
        {
          action: 'import.users',
          data: { ...preview.counts, rows: preview.rows.length },
        },
      ]);
      // Locking or adding the people in the file may have waited for edits or sign-ins.
      await recheckSchoolAdmin(tx, actor.userId);
      return {
        created: created.length,
        updated: updated.length,
        unchanged: preview.counts.unchanged,
      };
    },
    { lockTimeoutMs: 10_000 },
  );
}
