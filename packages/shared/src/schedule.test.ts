import { describe, expect, it } from 'vitest';
import {
  addDays,
  aligned,
  covered,
  blocks,
  cleanSlots,
  cleanWeekly,
  clock,
  compareStrings,
  csvCell,
  diffDays,
  eachDay,
  formatSpan,
  isValidDay,
  mondayOf,
  normalizeRows,
  overlaps,
  parseClock,
  parseCsv,
  repeatDays,
  ScheduleError,
  slotLabel,
  toCsv,
  weekNumber,
  weekday,
  zonedClock,
  zonedInstant,
} from './schedule.ts';

describe('days', () => {
  it('validates ISO dates strictly', () => {
    expect(isValidDay('2026-09-07')).toBe(true);
    expect(isValidDay('2028-02-29')).toBe(true);
    expect(isValidDay('2026-02-29')).toBe(false);
    expect(isValidDay('2026-13-01')).toBe(false);
    expect(isValidDay('2026-9-7')).toBe(false);
    expect(isValidDay(' 2026-09-07')).toBe(false);
    expect(isValidDay(20260907)).toBe(false);
  });

  it('adds days across months, years and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(diffDays('2026-09-07', '2026-10-05')).toBe(28);
    expect(diffDays('2026-10-05', '2026-09-07')).toBe(-28);
  });

  it('uses ISO weekdays and Monday-based weeks', () => {
    expect(weekday('2026-09-07')).toBe(1);
    expect(weekday('2026-09-13')).toBe(7);
    expect(mondayOf('2026-09-13')).toBe('2026-09-07');
    expect(mondayOf('2026-09-07')).toBe('2026-09-07');
    expect(weekNumber('2026-09-07', '2026-09-07')).toBe(1);
    expect(weekNumber('2026-09-09', '2026-09-14')).toBe(2);
    expect(weekNumber('2026-09-07', '2026-09-06')).toBe(0);
    expect(eachDay('2026-09-07', '2026-09-09')).toEqual(['2026-09-07', '2026-09-08', '2026-09-09']);
  });
});

describe('minutes', () => {
  it('formats and parses clock times', () => {
    expect(clock(0)).toBe('00:00');
    expect(clock(485)).toBe('08:05');
    expect(clock(1440)).toBe('24:00');
    expect(parseClock('8:30')).toBe(510);
    expect(parseClock('24:00')).toBe(1440);
    expect(parseClock('24:01')).toBeNaN();
    expect(parseClock('12:60')).toBeNaN();
    expect(parseClock('noon')).toBeNaN();
    expect(formatSpan({ start: 480, end: 575 })).toBe('08:00–09:35');
  });

  it('treats touching spans as non-overlapping', () => {
    expect(overlaps({ start: 480, end: 540 }, { start: 540, end: 600 })).toBe(false);
    expect(overlaps({ start: 480, end: 541 }, { start: 540, end: 600 })).toBe(true);
    expect(overlaps({ start: 500, end: 510 }, { start: 480, end: 600 })).toBe(true);
  });
});

describe('slots', () => {
  it('builds fixed blocks', () => {
    expect(blocks(480, 600, 60)).toEqual([
      { start: 480, end: 540, label: '08:00–09:00' },
      { start: 540, end: 600, label: '09:00–10:00' },
    ]);
    expect(blocks(480, 590, 60)).toHaveLength(1);
    expect(() => blocks(0, 60, 0)).toThrow(ScheduleError);
  });

  it('cleans, sorts and validates slots', () => {
    const slots = cleanSlots([
      { start: 600, end: 660, label: '  Second  ' },
      { start: 480, end: 540, label: '', labelEn: 'First' },
    ]);
    expect(slots).toEqual([
      { start: 480, end: 540, label: '08:00–09:00', labelEn: 'First' },
      { start: 600, end: 660, label: 'Second' },
    ]);
    expect(() =>
      cleanSlots([
        { start: 480, end: 540, label: '' },
        { start: 500, end: 560, label: '' },
      ]),
    ).toThrow(ScheduleError);
    expect(() => cleanSlots([{ start: 600, end: 600, label: '' }])).toThrow(ScheduleError);
    expect(() => cleanSlots([{ start: 1400, end: 1441, label: '' }])).toThrow(ScheduleError);
    expect(() => cleanSlots([{ start: 1.5, end: 60, label: '' }])).toThrow(ScheduleError);
    expect(cleanSlots([{ start: 0, end: 1440, label: 'x'.repeat(80) }])[0]?.label).toHaveLength(45);
    expect(() => cleanWeekly([[], [], []])).toThrow(ScheduleError);
    expect(cleanWeekly(Array.from({ length: 7 }, () => []))).toHaveLength(7);
  });

  it('checks alignment against back-to-back runs only', () => {
    const slots = [
      { start: 480, end: 575 },
      { start: 590, end: 725 },
      { start: 725, end: 810 },
    ];
    expect(aligned(slots, 480, 575)).toBe(true);
    expect(aligned(slots, 590, 810)).toBe(true);
    expect(aligned(slots, 480, 725)).toBe(false); // gap 575–590
    expect(aligned(slots, 590, 700)).toBe(false); // ends mid-slot
    expect(aligned(slots, 600, 725)).toBe(false); // starts mid-slot
    expect(aligned([], 480, 540)).toBe(false);
  });

  it('finds spans inside open hours, whatever their boundaries', () => {
    const slots = [
      { start: 480, end: 575 },
      { start: 590, end: 725 },
      { start: 725, end: 810 },
    ];
    expect(covered(slots, 480, 575)).toBe(true);
    expect(covered(slots, 500, 560)).toBe(true); // inside one slot
    expect(covered(slots, 600, 810)).toBe(true); // across back-to-back slots
    expect(covered(slots, 700, 750)).toBe(true);
    expect(covered(slots, 480, 725)).toBe(false); // gap 575–590
    expect(covered(slots, 570, 600)).toBe(false);
    expect(covered(slots, 800, 820)).toBe(false); // runs past closing
    expect(covered(slots, 400, 500)).toBe(false); // starts before opening
    expect(covered([], 480, 540)).toBe(false);
  });

  it('prefers the English label only for English locales', () => {
    const slot = { start: 480, end: 575, label: '第1节', labelEn: 'Period 1' };
    expect(slotLabel(slot, 'zh-CN')).toBe('第1节');
    expect(slotLabel(slot, 'en')).toBe('Period 1');
    expect(slotLabel({ start: 480, end: 575, label: '第1节' }, 'en')).toBe('第1节');
  });
});

describe('normalizeRows', () => {
  it('merges touching and overlapping rows of the same room and day (concept assertion)', () => {
    const rows = normalizeRows(
      [480, 510, 600].map((start) => ({ roomId: 'r', day: '2026-09-07', start, end: start + 30 })),
    );
    expect(rows.map((x) => [x.start, x.end])).toEqual([
      [480, 540],
      [600, 630],
    ]);
  });

  it('sorts by code point and keeps different rooms and days apart', () => {
    const rows = normalizeRows([
      { roomId: 'b', day: '2026-09-08', start: 480, end: 540 },
      { roomId: 'a', day: '2026-09-08', start: 480, end: 540 },
      { roomId: 'B', day: '2026-09-08', start: 480, end: 540 },
      { roomId: 'a', day: '2026-09-07', start: 600, end: 660 },
      { roomId: 'a', day: '2026-09-07', start: 480, end: 700 },
    ]);
    expect(rows.map((r) => `${r.roomId}/${r.day}/${r.start}-${r.end}`)).toEqual([
      'B/2026-09-08/480-540',
      'a/2026-09-07/480-700',
      'a/2026-09-08/480-540',
      'b/2026-09-08/480-540',
    ]);
  });

  it('rejects empty, oversized and invalid input', () => {
    expect(() => normalizeRows([])).toThrow(ScheduleError);
    const many = Array.from({ length: 301 }, (_, i) => ({
      roomId: 'r',
      day: '2026-09-07',
      start: i,
      end: i + 1,
    }));
    expect(() => normalizeRows(many)).toThrow(expect.objectContaining({ code: 'TOO_MANY_ROWS' }));
    expect(() => normalizeRows([{ roomId: 'r', day: '2026-02-30', start: 0, end: 60 }])).toThrow(
      ScheduleError,
    );
    expect(() => normalizeRows([{ roomId: '', day: '2026-09-07', start: 0, end: 60 }])).toThrow(
      ScheduleError,
    );
    expect(() => normalizeRows([{ roomId: 'r', day: '2026-09-07', start: 60, end: 60 }])).toThrow(
      ScheduleError,
    );
  });
});

describe('repeatDays', () => {
  const base = { weekdays: [1], omit: [], termFirst: '2026-09-07' };

  it('keeps listed odd weeks and skips omitted days (concept assertion)', () => {
    expect(
      repeatDays({
        ...base,
        first: '2026-09-07',
        last: '2026-10-05',
        parity: 'odd',
        weeks: [1, 3, 5],
        omit: ['2026-09-21'],
      }),
    ).toEqual(['2026-09-07', '2026-10-05']);
  });

  it('selects even weeks (concept assertion)', () => {
    expect(
      repeatDays({ ...base, first: '2026-09-07', last: '2026-09-28', parity: 'even', weeks: [] }),
    ).toEqual(['2026-09-14', '2026-09-28']);
  });

  it('handles several weekdays and a term starting mid-week', () => {
    expect(
      repeatDays({
        first: '2026-09-09',
        last: '2026-09-20',
        weekdays: [3, 7],
        parity: 'all',
        weeks: [],
        omit: [],
        termFirst: '2026-09-09',
      }),
    ).toEqual(['2026-09-09', '2026-09-13', '2026-09-16', '2026-09-20']);
  });

  it('rejects reversed or over-long ranges', () => {
    expect(() =>
      repeatDays({ ...base, first: '2026-09-08', last: '2026-09-07', parity: 'all', weeks: [] }),
    ).toThrow(ScheduleError);
    expect(() =>
      repeatDays({ ...base, first: '2026-01-01', last: '2027-01-03', parity: 'all', weeks: [] }),
    ).toThrow(ScheduleError);
  });
});

describe('csv', () => {
  it('parses quotes, doubled quotes, CRLF, BOM and blank lines', () => {
    const text =
      '\uFEFFroom,day,"note"\r\nA-101,2026-09-07,"a ""quoted"", text"\r\n\r\n , \nB,2026-09-08,"multi\nline"';
    expect(parseCsv(text)).toEqual([
      ['room', 'day', 'note'],
      ['A-101', '2026-09-07', 'a "quoted", text'],
      ['B', '2026-09-08', 'multi\nline'],
    ]);
    expect(() => parseCsv('a,"b')).toThrow(expect.objectContaining({ code: 'CSV_UNCLOSED_QUOTE' }));
  });

  it('escapes formulas and special characters on export', () => {
    expect(csvCell('=SUM(A1)')).toBe(`"'=SUM(A1)"`);
    expect(csvCell('-1')).toBe(`"'-1"`);
    expect(csvCell('@cmd')).toBe(`"'@cmd"`);
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(42)).toBe('42');
    const out = toCsv([
      ['名称', '备注'],
      ['A', 'x"y'],
    ]);
    expect(out).toBe('\uFEFF名称,备注\r\nA,"x""y"\r\n');
    expect(parseCsv(out)).toEqual([
      ['名称', '备注'],
      ['A', 'x"y'],
    ]);
  });
});

describe('time zones', () => {
  it('converts campus wall time without a fixed offset', () => {
    expect(zonedInstant('2026-09-07', 480, 'Asia/Shanghai')).toBe(
      Date.parse('2026-09-07T00:00:00Z'),
    );
    expect(zonedInstant('2026-09-07', 1440, 'Asia/Shanghai')).toBe(
      Date.parse('2026-09-07T16:00:00Z'),
    );
    expect(zonedInstant('2026-09-07', 480, 'UTC')).toBe(Date.parse('2026-09-07T08:00:00Z'));
    expect(zonedClock(Date.parse('2026-09-06T16:30:00Z'), 'Asia/Shanghai')).toEqual({
      day: '2026-09-07',
      minute: 30,
    });
  });

  it('returns null for local times skipped by DST and the later instant for repeated ones', () => {
    // America/New_York: 2023-03-12 02:00–03:00 does not exist; 2023-11-05 01:00–02:00 repeats.
    expect(zonedInstant('2023-03-12', 150, 'America/New_York')).toBeNull();
    expect(zonedInstant('2023-03-12', 180, 'America/New_York')).toBe(
      Date.parse('2023-03-12T07:00:00Z'),
    );
    expect(zonedInstant('2023-11-05', 90, 'America/New_York')).toBe(
      Date.parse('2023-11-05T06:30:00Z'),
    );
    expect(zonedClock(Date.parse('2023-11-05T05:30:00Z'), 'America/New_York')).toEqual({
      day: '2023-11-05',
      minute: 90,
    });
  });

  it('round-trips every quarter hour of a DST year', () => {
    const tz = 'Europe/Berlin';
    let skipped = 0;
    for (let d = '2026-01-01'; d <= '2026-12-31'; d = addDays(d, 7)) {
      for (let m = 0; m < 1440; m += 15) {
        const t = zonedInstant(d, m, tz);
        if (t === null) {
          skipped++;
          continue;
        }
        expect(zonedClock(t, tz)).toEqual({ day: d, minute: m });
      }
    }
    expect(skipped).toBeLessThanOrEqual(4);
  });
});

describe('compareStrings', () => {
  it('orders by code point', () => {
    expect(['b', 'B', 'a', '中', 'A'].sort(compareStrings)).toEqual(['A', 'B', 'a', 'b', '中']);
  });
});
