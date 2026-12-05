import {
  DEFAULT_SETTINGS,
  type AdminRoomDetail,
  type SettingsResponse,
} from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import { API, errorCode, signIn, type TestApp } from './support/app.ts';
import { book, createBookingApp, createWorld, decide, NOW, type World } from './support/world.ts';

let t: TestApp;
let w: World;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
});
afterEach(async () => {
  await t.tdb.setClock(NOW);
});
afterAll(async () => {
  await t.close();
});

describe('system settings', () => {
  it('shows defaults until changed, then records who changed what', async () => {
    const res = await w.school.client.get(`${API}/admin/settings`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<SettingsResponse>()).toEqual({
      ...DEFAULT_SETTINGS,
      changes: { noShow: null, roomDefaults: null },
    });

    const put = await w.school.client.put(`${API}/admin/settings`, {
      noShow: { threshold: 2 },
      roomDefaults: {
        rules: { approvalMode: 'auto', maxAdvanceDays: 30 },
        checkin: { mode: 'app' },
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    const saved = put.json<SettingsResponse>();
    expect(saved.noShow).toEqual({ threshold: 2, windowDays: 30, restrictDays: 7 });
    expect(saved.roomDefaults.rules).toMatchObject({ approvalMode: 'auto', maxAdvanceDays: 30 });
    expect(saved.roomDefaults.checkin).toEqual({ mode: 'app', openBefore: 15, closeAfter: 15 });
    expect(saved.changes.noShow).toEqual({
      at: '2026-12-07T01:00:00.000Z',
      by: { id: w.school.userId, name: '校管理员', username: w.school.username },
    });
    const audit = await t.ctx.db.query<{ target_id: string }>(sql`
      select target_id from audit_log where action = 'settings.update' order by target_id`);
    expect(audit.map((a) => a.target_id)).toEqual(['noShow', 'roomDefaults']);

    // New rooms start from the defaults; explicit values win.
    const auto = await w.room();
    const room = (await w.school.client.get(`${API}/admin/rooms/${auto}`)).json<AdminRoomDetail>();
    expect(room.rules).toMatchObject({ approvalMode: 'auto', maxAdvanceDays: 30 });
    expect(room.checkin.mode).toBe('app');
    const manual = await w.room({ rules: { approvalMode: 'manual' } });
    const other = (
      await w.school.client.get(`${API}/admin/rooms/${manual}`)
    ).json<AdminRoomDetail>();
    expect(other.rules).toMatchObject({ approvalMode: 'manual', maxAdvanceDays: 30 });
  });

  it('only lets school administrators change settings', async () => {
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const user = await signIn(t);
    expect((await deptAdmin.client.get(`${API}/admin/settings`)).statusCode).toBe(200);
    expect(errorCode(await user.client.get(`${API}/admin/settings`))).toBe('FORBIDDEN');
    const denied = await deptAdmin.client.put(`${API}/admin/settings`, {
      noShow: { threshold: 9 },
    });
    expect(errorCode(denied)).toBe('FORBIDDEN');
    const invalid = await w.school.client.put(`${API}/admin/settings`, {
      noShow: { threshold: 0 },
    });
    expect(errorCode(invalid)).toBe('VALIDATION_FAILED');
    const empty = await w.school.client.put(`${API}/admin/settings`, {});
    expect(empty.statusCode).toBe(200);
  });

  it('applies the no-show policy from the settings', async () => {
    await w.school.client.put(`${API}/admin/settings`, {
      noShow: { threshold: 1, restrictDays: 2 },
    });
    const room = await w.room({ rules: { approvalMode: 'manual' }, checkin: { mode: 'app' } });
    const user = await signIn(t);
    const batch = await book(user.client, [
      { roomId: room, day: '2026-12-21', start: 480, end: 570 },
    ]);
    await decide(w.school.client, 'approve', batch.bookingIds);
    await t.tdb.setClock('2026-12-21T00:15:00Z');
    const result = await scanNoShows(t.ctx);
    expect(result.restricted).toBeGreaterThanOrEqual(1);
    const restriction = await t.ctx.db.one<{ ends_at: Date }>(sql`
      select ends_at from booking_restrictions where user_id = ${user.userId}`);
    expect(restriction?.ends_at).toEqual(new Date('2026-12-23T00:15:00Z'));
  });
});
