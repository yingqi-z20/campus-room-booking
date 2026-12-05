import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { uuidv7 } from '../../lib/ids.ts';

export interface AuditEntry {
  /** Dotted action code, e.g. "booking.approve" or "room.update". */
  action: string;
  targetType?: string | undefined;
  targetId?: string | undefined;
  roomId?: string | null | undefined;
  departmentId?: string | null | undefined;
  data?: Record<string, unknown> | undefined;
}

/** Appends audit entries inside the caller's transaction (one statement). */
export async function audit(
  q: Queryable,
  actor: Pick<Actor, 'userId' | 'ip' | 'requestId'> | null,
  entries: AuditEntry | AuditEntry[],
): Promise<void> {
  const list = Array.isArray(entries) ? entries : [entries];
  if (list.length === 0) return;
  const rows = list.map((e) => ({
    id: uuidv7(),
    action: e.action,
    target_type: e.targetType ?? null,
    target_id: e.targetId ?? null,
    room_id: e.roomId ?? null,
    department_id: e.departmentId ?? null,
    data: e.data ?? {},
  }));
  await q.query(sql`
    insert into audit_log (id, actor_id, ip, request_id, action, target_type, target_id,
                           room_id, department_id, data)
    select r.id, ${actor?.userId ?? null}, ${actor?.ip ?? null}::inet, ${actor?.requestId ?? null},
           r.action, r.target_type, r.target_id, r.room_id, r.department_id, r.data
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as r(id uuid, action text, target_type text, target_id text, room_id uuid,
           department_id uuid, data jsonb)`);
}
