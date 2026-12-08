import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Slot } from '@rooms/shared';
import type {
  AdminRoomDetail,
  BatchResult,
  CreateRoomRequest,
  ItemResults,
  PreviewResponse,
  UpdateRoomRequest,
} from '@rooms/shared/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';
import { sql } from '../../src/db/client.ts';
import { randomToken } from '../../src/lib/ids.ts';
import { API, createTestApp, signIn, type Client, type SignedIn, type TestApp } from './app.ts';
import { seedCatalog } from './fixtures.ts';

/** Monday 2026-12-07, 09:00 campus time (Asia/Shanghai). */
export const NOW = '2026-12-07T01:00:00Z';
export const TODAY = '2026-12-07';

/** Four 90-minute periods, Monday to Friday; weekends closed. */
export const SLOTS: Slot[] = [
  { start: 480, end: 570, label: '1-2' },
  { start: 570, end: 660, label: '3-4' },
  { start: 840, end: 930, label: '5-6' },
  { start: 930, end: 1020, label: '7-8' },
];
export const WEEKDAYS: Slot[][] = [SLOTS, SLOTS, SLOTS, SLOTS, SLOTS, [], []];

/** A test app whose sessions survive clock jumps of several weeks. */
export async function createBookingApp(env: Record<string, string> = {}): Promise<TestApp> {
  const uploads = await mkdtemp(join(tmpdir(), 'rooms-uploads-'));
  return createTestApp({
    SESSION_IDLE_MINUTES: '43200',
    SESSION_ABSOLUTE_HOURS: '2160',
    UPLOAD_DIR: uploads,
    ...env,
  });
}

export interface World {
  catalog: { campusId: string; buildingId: string; departmentId: string };
  /** School administrator. */
  school: SignedIn;
  /** Public weekday template (version 1). */
  templateId: string;
  room(body?: Partial<CreateRoomRequest>): Promise<string>;
}

let roomSeq = 0;

/** Freezes the clock at {@link NOW} and creates a department, a template and an admin. */
export async function createWorld(t: TestApp): Promise<World> {
  await t.tdb.setClock(NOW);
  const catalog = await seedCatalog(t.ctx.db);
  const school = await signIn(t, { schoolAdmin: true, name: '校管理员' });
  const res = await school.client.post(`${API}/admin/templates`, {
    name: '标准作息',
    weekly: WEEKDAYS,
  });
  expect(res.statusCode, res.body).toBe(200);
  const templateId = res.json<{ id: string }>().id;
  return {
    catalog,
    school,
    templateId,
    async room(body = {}) {
      roomSeq++;
      const created = await school.client.post(`${API}/admin/rooms`, {
        code: `R${roomSeq}-${randomToken(4)}`,
        name: `测试房间${roomSeq}`,
        campusId: catalog.campusId,
        buildingId: catalog.buildingId,
        departmentId: catalog.departmentId,
        capacity: 30,
        templateId,
        ...body,
      });
      expect(created.statusCode, created.body).toBe(200);
      return created.json<{ id: string }>().id;
    },
  };
}

export interface Row {
  roomId: string;
  day: string;
  start: number;
  end: number;
}

/** The edit form of a room as loaded, with `changes` applied. */
export function editOf(
  room: AdminRoomDetail,
  changes: Partial<UpdateRoomRequest> = {},
): UpdateRoomRequest {
  return {
    code: room.code,
    name: room.name,
    nameEn: room.nameEn,
    campusId: room.campus.id,
    buildingId: room.building.id,
    departmentId: room.department.id,
    floor: room.floor,
    capacity: room.capacity,
    description: room.description,
    descriptionEn: room.descriptionEn,
    tagIds: room.tags.map((tag) => tag.id),
    revision: room.revision,
    enabled: room.enabled,
    ...changes,
  };
}

export const newKey = () => randomBytes(12).toString('base64url');

export async function preview(client: Client, rows: Row[], attendees = 5) {
  const res = await client.post(`${API}/bookings/preview`, { rows, attendees });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<PreviewResponse>();
}

export interface SubmitOptions {
  attendees?: number;
  purpose?: string;
  onlyAvailable?: boolean;
  key?: string;
  attachmentId?: string;
}

export function submitBody(p: PreviewResponse, options: SubmitOptions = {}) {
  return {
    idempotencyKey: options.key ?? newKey(),
    purpose: options.purpose ?? '课题组讨论',
    attendees: options.attendees ?? 5,
    onlyAvailable: options.onlyAvailable ?? false,
    ...(options.attachmentId && { attachmentId: options.attachmentId }),
    rows: p.rows.map((r) => ({
      roomId: r.roomId,
      day: r.day,
      start: r.start,
      end: r.end,
      stamp: r.stamp,
    })),
  };
}

/** Previews and submits `rows`; returns the raw submission response. */
export async function bookRaw(
  client: Client,
  rows: Row[],
  options: SubmitOptions = {},
): Promise<LightMyRequestResponse> {
  const p = await preview(client, rows, options.attendees ?? 5);
  return client.post(`${API}/bookings`, submitBody(p, options));
}

/** Previews and submits `rows`, expecting success. */
export async function book(
  client: Client,
  rows: Row[],
  options: Omit<SubmitOptions, 'key'> = {},
): Promise<BatchResult> {
  const res = await bookRaw(client, rows, options);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<BatchResult>();
}

export async function decide(
  client: Client,
  action: 'approve' | 'reject' | 'revoke',
  ids: string[],
  note?: string,
): Promise<ItemResults> {
  const res = await client.post(`${API}/admin/bookings/decide`, { action, ids, note });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<ItemResults>();
}

export async function statusOf(t: TestApp, id: string) {
  return t.ctx.db.one<{ status: string; reason: string | null; note: string | null }>(sql`
    select status, outcome_reason as reason, outcome_note as note from bookings where id = ${id}`);
}

export async function notificationsOf(t: TestApp, userId: string) {
  return t.ctx.db.query<{
    type: string;
    payload: { count: number; reason: string | null; note: string | null };
  }>(sql`
    select type, payload from notifications where user_id = ${userId} order by created_at, id`);
}
