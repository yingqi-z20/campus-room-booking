import { describe, expect, it } from 'vitest';
import { mergeRows } from '../src/features/booking/cart.ts';
import {
  formatSpans,
  parseBookingCsv,
  parseDay,
  parseSpans,
  parseTime,
  parseWeeks,
  toggleSpan,
} from '../src/features/booking/parse.ts';

describe('parseSpans', () => {
  it('reads several separators and dash styles', () => {
    expect(parseSpans('13:00-14:00，8:00 – 9:30; 15：00至16:00\n15:00-16:00')).toEqual({
      spans: [
        { start: 480, end: 570 },
        { start: 780, end: 840 },
        { start: 900, end: 960 },
      ],
      invalid: [],
    });
  });

  it('reports unreadable parts and empty or reversed spans', () => {
    expect(parseSpans('13:00, 14:00-13:00, 9-10, 10:00-11:00-12:00, 23:00-24:00').invalid).toEqual([
      '13:00',
      '14:00-13:00',
      '9-10',
      '10:00-11:00-12:00',
    ]);
    expect(parseSpans('  ')).toEqual({ spans: [], invalid: [] });
  });

  it('round-trips through formatSpans and toggles', () => {
    const { spans } = parseSpans('13:00-14:00');
    const both = toggleSpan(spans, { start: 480, end: 570 });
    expect(formatSpans(both)).toBe('08:00-09:30, 13:00-14:00');
    expect(formatSpans(toggleSpan(both, { start: 780, end: 840 }))).toBe('08:00-09:30');
  });
});

describe('parseWeeks', () => {
  it('reads lists and ranges', () => {
    expect(parseWeeks('1-3, 5，8~9')).toEqual([1, 2, 3, 5, 8, 9]);
    expect(parseWeeks('')).toEqual([]);
  });

  it('rejects nonsense and out-of-range weeks', () => {
    expect(parseWeeks('1-x')).toBeNull();
    expect(parseWeeks('5-3')).toBeNull();
    expect(parseWeeks('0')).toBeNull();
    expect(parseWeeks('61')).toBeNull();
  });
});

describe('parseDay and parseTime', () => {
  it('accepts spreadsheet styles', () => {
    expect(parseDay('2026/1/5')).toBe('2026-01-05');
    expect(parseDay('2026.12.21')).toBe('2026-12-21');
    expect(parseDay('2026年1月5日')).toBe('2026-01-05');
    expect(parseDay('2026-02-30')).toBeNull();
    expect(parseDay('Monday')).toBeNull();
    expect(parseTime('13:00:00')).toBe(780);
    expect(parseTime('8：30')).toBe(510);
    expect(parseTime('13:00:30')).toBeNaN();
  });
});

describe('parseBookingCsv', () => {
  it('skips a header, reads rows and reports problems by line', () => {
    const text = [
      '房间编号,日期,开始,结束',
      'L-1,2026/12/21,13:00,14:00',
      'L-2,2026-12-22,13:00:00,14:00:00',
      'L-3,tomorrow,13:00,14:00',
      'L-4,2026-12-22,14:00,13:00',
      ',2026-12-22,13:00,14:00',
      'L-5,2026-12-22,1pm,14:00',
    ].join('\r\n');
    expect(parseBookingCsv(text)).toEqual({
      sessions: [
        { line: 2, code: 'L-1', day: '2026-12-21', start: 780, end: 840 },
        { line: 3, code: 'L-2', day: '2026-12-22', start: 780, end: 840 },
      ],
      problems: [
        { line: 4, kind: 'day', value: 'tomorrow' },
        { line: 5, kind: 'span' },
        { line: 6, kind: 'columns' },
        { line: 7, kind: 'time', value: '1pm' },
      ],
    });
  });

  it('reports a mistyped first row instead of taking it for a header', () => {
    expect(
      parseBookingCsv('L-1,2026-13-01,13:00,14:00\nL-1,2026-12-21,13:00,14:00').problems,
    ).toEqual([{ line: 1, kind: 'day', value: '2026-13-01' }]);
  });

  it('reads files without a header, with BOM and semicolons', () => {
    expect(parseBookingCsv('\uFEFFL-1;2026-12-21;08:00;09:30\n').sessions).toEqual([
      { line: 1, code: 'L-1', day: '2026-12-21', start: 480, end: 570 },
    ]);
  });
});

describe('mergeRows', () => {
  it('merges touching rows of one room and day, as the server does', () => {
    expect(
      mergeRows([
        { roomId: 'b', day: '2026-12-21', start: 570, end: 660 },
        { roomId: 'b', day: '2026-12-21', start: 480, end: 570 },
        { roomId: 'a', day: '2026-12-21', start: 480, end: 570 },
        { roomId: 'b', day: '2026-12-22', start: 480, end: 570 },
        { roomId: 'b', day: 'bad', start: 480, end: 570 },
        { roomId: 'b', day: '2026-12-22', start: 600, end: 500 },
      ]),
    ).toEqual([
      { roomId: 'a', day: '2026-12-21', start: 480, end: 570 },
      { roomId: 'b', day: '2026-12-21', start: 480, end: 660 },
      { roomId: 'b', day: '2026-12-22', start: 480, end: 570 },
    ]);
  });
});
