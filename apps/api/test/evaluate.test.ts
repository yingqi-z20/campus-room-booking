import { DEFAULT_RULES, type RoomRules } from '@rooms/shared/contracts';
import type { Candidate, Slot } from '@rooms/shared';
import { describe, expect, it } from 'vitest';
import {
  evaluateRows,
  stampOf,
  type ActiveBooking,
  type EvalContext,
  type EvalRoom,
} from '../src/modules/bookings/evaluate.ts';
import { spanKey } from '../src/modules/bookings/arbiter.ts';

const TZ = 'Asia/Shanghai';
const USER = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';
const ROOM = '00000000-0000-7000-8000-0000000000a1';
const AUTO = '00000000-0000-7000-8000-0000000000a2';
const DEPT = '00000000-0000-7000-8000-0000000000d1';
// Monday 2026-12-07 09:00 in Shanghai.
const NOW = new Date('2026-12-07T01:00:00Z');
const SLOTS: Slot[] = [
  { start: 480, end: 570, label: '1' },
  { start: 570, end: 660, label: '2' },
  { start: 840, end: 930, label: '3' },
];

function room(id: string, rules: Partial<RoomRules> = {}, extra: Partial<EvalRoom> = {}): EvalRoom {
  return {
    id,
    enabled: true,
    capacity: 30,
    departmentId: DEPT,
    canManage: false,
    rules: { ...DEFAULT_RULES, ...rules },
    ...extra,
  };
}

function context(overrides: Partial<EvalContext> = {}): EvalContext {
  return {
    user: { id: USER, departmentId: DEPT, restrictedUntil: null },
    rooms: new Map([
      [ROOM, room(ROOM)],
      [AUTO, room(AUTO, { approvalMode: 'auto' })],
    ]),
    slots: (_roomId, day) => (day === '2026-12-13' ? [] : SLOTS),
    active: new Map(),
    activeCounts: new Map(),
    now: NOW,
    tz: TZ,
    attendees: 10,
    ...overrides,
  };
}

const row = (roomId: string, day: string, start: number, end: number): Candidate => ({
  roomId,
  day,
  start,
  end,
});

const codes = (r: { reasons: { code: string }[] }) => r.reasons.map((x) => x.code);

describe('booking evaluator', () => {
  it('classifies bookable rows by the room approval mode and stamps the outcome', () => {
    const rows = [row(ROOM, '2026-12-08', 480, 570), row(AUTO, '2026-12-08', 480, 660)];
    const [manual, auto] = evaluateRows(rows, context());
    expect(manual).toMatchObject({ class: 'pending', reasons: [], bypassed: [], competing: 0 });
    expect(auto).toMatchObject({ class: 'auto', reasons: [] });
    expect(manual?.stamp).toBe(stampOf(USER, rows[0] as Candidate, 'pending'));
    expect(auto?.stamp).toBe(stampOf(USER, rows[1] as Candidate, 'auto'));
    // The stamp binds user and outcome class.
    expect(stampOf(OTHER, rows[0] as Candidate, 'pending')).not.toBe(manual?.stamp);
    expect(stampOf(USER, rows[0] as Candidate, 'blocked')).not.toBe(manual?.stamp);
  });

  it('blocks on physical constraints', () => {
    const active = new Map<string, ActiveBooking[]>([
      [
        spanKey(ROOM, '2026-12-09'),
        [
          { id: 'a', userId: OTHER, status: 'approved', start: 480, end: 570 },
          { id: 'b', userId: USER, status: 'pending', start: 570, end: 660 },
          { id: 'c', userId: OTHER, status: 'pending', start: 840, end: 930 },
          { id: 'd', userId: `${OTHER}x`, status: 'pending', start: 840, end: 900 },
        ],
      ],
    ]);
    const c = context({
      active,
      rooms: new Map([
        [ROOM, room(ROOM, {}, { capacity: 8 })],
        [AUTO, room(AUTO, {}, { enabled: false })],
      ]),
    });
    const out = evaluateRows(
      [
        row(ROOM, '2026-12-07', 480, 570), // 08:00 today: already started
        row(ROOM, '2026-12-08', 480, 600), // ends inside a break
        row(ROOM, '2026-12-13', 480, 570), // closed day
        row(ROOM, '2026-12-09', 480, 570), // approved by someone else
        row(ROOM, '2026-12-09', 570, 660), // my own request is waiting
        row(ROOM, '2026-12-09', 840, 930), // two others are waiting
        row(AUTO, '2026-12-08', 480, 570), // disabled room
        row('00000000-0000-7000-8000-0000000000ff', '2026-12-08', 480, 570),
      ],
      c,
    );
    expect(out.map(codes)).toEqual([
      ['START_PASSED', 'CAPACITY_EXCEEDED'],
      ['CAPACITY_EXCEEDED', 'NOT_ALIGNED'],
      ['CAPACITY_EXCEEDED', 'DAY_CLOSED'],
      ['CAPACITY_EXCEEDED', 'CONFLICT_APPROVED'],
      ['CAPACITY_EXCEEDED', 'ALREADY_REQUESTED'],
      ['CAPACITY_EXCEEDED'],
      ['ROOM_UNAVAILABLE'],
      ['ROOM_UNAVAILABLE'],
    ]);
    expect(out.every((r) => r.class === 'blocked')).toBe(true);
    expect(out[0]?.reasons[1]).toEqual({ code: 'CAPACITY_EXCEEDED', params: { capacity: 8 } });
    expect(out[5]?.competing).toBe(2);
  });

  it('reports local times skipped by a daylight-saving change', () => {
    const c = context({ tz: 'America/New_York', now: new Date('2027-03-01T12:00:00Z') });
    const [skipped, fine] = evaluateRows(
      [row(ROOM, '2027-03-14', 120, 180), row(ROOM, '2027-03-15', 480, 570)],
      { ...c, slots: () => [{ start: 120, end: 180, label: '' }, ...SLOTS] },
    );
    expect(codes(skipped as { reasons: { code: string }[] })).toEqual(['NONEXISTENT_LOCAL_TIME']);
    expect(fine?.class).toBe('pending');
  });

  it('applies booking rules, counting earlier rows of the batch against the quota', () => {
    const c = context({
      rooms: new Map([
        [
          ROOM,
          room(ROOM, {
            maxAdvanceDays: 7,
            minLeadMinutes: 120,
            maxDurationMinutes: 90,
            maxActiveBookings: 3,
          }),
        ],
        [AUTO, room(AUTO, { approvalMode: 'auto', departmentOnly: true })],
      ]),
      activeCounts: new Map([[ROOM, 1]]),
    });
    const out = evaluateRows(
      [
        row(ROOM, '2026-12-07', 570, 660), // 09:30 today: less than 120 minutes ahead
        row(ROOM, '2026-12-08', 480, 570),
        row(ROOM, '2026-12-08', 480, 660), // longer than 90 minutes
        row(ROOM, '2026-12-14', 480, 570), // 7 days ahead: allowed
        row(ROOM, '2026-12-15', 480, 570), // 8 days ahead
        row(ROOM, '2026-12-11', 480, 570), // fourth upcoming booking
      ],
      c,
    );
    expect(out.map(codes)).toEqual([
      ['RULE_TOO_LATE'],
      [],
      ['RULE_MAX_DURATION'],
      [],
      ['RULE_TOO_FAR_AHEAD', 'RULE_QUOTA'],
      ['RULE_QUOTA'],
    ]);
    expect(out[4]?.reasons).toEqual([
      { code: 'RULE_TOO_FAR_AHEAD', params: { days: 7 } },
      { code: 'RULE_QUOTA', params: { limit: 3 } },
    ]);

    const outsider = evaluateRows([row(AUTO, '2026-12-08', 480, 570)], {
      ...c,
      user: { id: USER, departmentId: null, restrictedUntil: null },
    });
    expect(outsider[0]).toMatchObject({
      class: 'blocked',
      reasons: [{ code: 'RULE_DEPARTMENT_ONLY' }],
    });
  });

  it('blocks restricted users with the end of the restriction', () => {
    const until = new Date('2026-12-10T16:00:00Z');
    const [r] = evaluateRows(
      [row(ROOM, '2026-12-08', 480, 570)],
      context({ user: { id: USER, departmentId: DEPT, restrictedUntil: until } }),
    );
    expect(r?.reasons).toEqual([
      { code: 'USER_RESTRICTED', params: { until: until.toISOString() } },
    ]);
  });

  it('lets managers bypass rules but not physical constraints', () => {
    const c = context({
      user: { id: USER, departmentId: null, restrictedUntil: new Date('2026-12-31T00:00:00Z') },
      rooms: new Map([
        [ROOM, room(ROOM, { maxDurationMinutes: 60, departmentOnly: true }, { canManage: true })],
        [AUTO, room(AUTO, { approvalMode: 'auto', maxAdvanceDays: 1 }, { canManage: true })],
      ]),
    });
    const [manual, auto, closed] = evaluateRows(
      [
        row(ROOM, '2026-12-08', 480, 660),
        row(AUTO, '2026-12-09', 480, 570),
        row(ROOM, '2026-12-13', 480, 570),
      ],
      c,
    );
    // A manager's own request in a manually approved room still waits for approval.
    expect(manual?.class).toBe('pending');
    expect(manual?.reasons).toEqual([]);
    expect(manual?.bypassed.map((b) => b.code)).toEqual([
      'RULE_MAX_DURATION',
      'RULE_DEPARTMENT_ONLY',
      'USER_RESTRICTED',
    ]);
    expect(auto).toMatchObject({ class: 'auto', reasons: [] });
    expect(auto?.bypassed.map((b) => b.code)).toEqual(['RULE_TOO_FAR_AHEAD', 'USER_RESTRICTED']);
    expect(closed).toMatchObject({ class: 'blocked', reasons: [{ code: 'DAY_CLOSED' }] });
  });
});
