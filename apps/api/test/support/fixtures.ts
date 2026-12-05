import { sql, type Queryable } from '../../src/db/client.ts';
import { randomToken, uuidv7 } from '../../src/lib/ids.ts';

/** Minimal catalog: one campus, building and department. */
export async function seedCatalog(db: Queryable) {
  const campusId = uuidv7();
  const buildingId = uuidv7();
  const departmentId = uuidv7();
  const tag = randomToken(4);
  await db.query(
    sql`insert into campuses (id, code, name) values (${campusId}, ${`c-${tag}`}, '北校区')`,
  );
  await db.query(
    sql`insert into buildings (id, campus_id, code, name) values (${buildingId}, ${campusId}, ${`b-${tag}`}, '知新楼')`,
  );
  await db.query(
    sql`insert into departments (id, code, name) values (${departmentId}, ${`d-${tag}`}, '工程学院')`,
  );
  return { campusId, buildingId, departmentId };
}

export async function seedUser(db: Queryable, username = `u-${randomToken(6).toLowerCase()}`) {
  const id = uuidv7();
  await db.query(
    sql`insert into users (id, username, name, source) values (${id}, ${username.toLowerCase()}, ${username}, 'admin')`,
  );
  return id;
}

export async function seedRoom(
  db: Queryable,
  catalog: { campusId: string; buildingId: string; departmentId: string },
  extra: { capacity?: number } = {},
) {
  const id = uuidv7();
  await db.query(sql`
    insert into rooms (id, code, name, campus_id, building_id, department_id, capacity, qr_token)
    values (${id}, ${`R-${randomToken(6)}`}, '测试房间', ${catalog.campusId}, ${catalog.buildingId},
            ${catalog.departmentId}, ${extra.capacity ?? 30}, ${randomToken()})`);
  return id;
}

export async function seedBatch(db: Queryable, userId: string) {
  const id = uuidv7();
  await db.query(sql`
    insert into booking_batches (id, user_id, idempotency_key, request_hash, purpose, attendees, result)
    values (${id}, ${userId}, ${randomToken()}, 'x', '测试', 1,
            ${JSON.stringify({ batchId: id, bookingIds: [], approved: 0, pending: 0 })}::jsonb)`);
  return id;
}

export async function insertBooking(
  db: Queryable,
  row: {
    batchId: string;
    userId: string;
    roomId: string;
    day: string;
    start: number;
    end: number;
    status?: string;
  },
) {
  const id = uuidv7();
  await db.query(sql`
    insert into bookings (id, batch_id, user_id, room_id, day, start_min, end_min, status, attendees)
    values (${id}, ${row.batchId}, ${row.userId}, ${row.roomId}, ${row.day}, ${row.start}, ${row.end},
            ${row.status ?? 'pending'}, 1)`);
  return id;
}
