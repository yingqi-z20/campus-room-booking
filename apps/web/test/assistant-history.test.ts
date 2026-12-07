import {
  AssistantRequest,
  AssistantTurn,
  type AssistantOption,
  type AssistantReply,
} from '@rooms/shared/contracts';
import { describe, expect, it } from 'vitest';
import { conversationHistory, historyTurn } from '../src/features/assistant/history.ts';

const ref = (code: string) => ({
  id: '018f2a4e-0000-7000-8000-000000000000',
  code,
  name: code,
  nameEn: null,
});

const option = (code: string, start: number, end: number): AssistantOption => ({
  room: {
    ...ref(code),
    capacity: 40,
    floor: '2',
    campus: ref('main'),
    building: ref('lib'),
  },
  day: '2026-12-05',
  start,
  end,
  class: 'pending',
  competing: 0,
});

it('retains the latest list of each topic after three detail exchanges', () => {
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  const shown = ids.map((id) => ({ id, room: 'A' }));
  const bookingQuery = {
    topic: 'bookings',
    when: 'past',
    resourceNameContains: 'Studio',
    page: 2,
  } as const;
  const bookings: AssistantTurn = { role: 'info', query: bookingQuery, shown };
  const notifications: AssistantTurn = {
    role: 'info',
    query: { topic: 'notifications', unread: true },
    shown: [{ id: ids[0]! }],
    nextCursor: 'cursor',
  };
  const details = ids.slice(0, 3).flatMap((id, i): AssistantTurn[] => [
    { role: 'user', content: `Show booking ${i + 1}` },
    { role: 'info', query: { topic: 'bookings', item: i + 1 }, shown: [{ id }] },
  ]);
  const turns = [bookings, notifications, ...details];
  const context = conversationHistory(turns);
  expect(context).toEqual({
    history: details,
    earlierLists: [
      { ...bookingQuery, ids },
      { topic: 'notifications', ids: [ids[0]], unread: true, nextCursor: 'cursor' },
    ],
  });
  expect(AssistantRequest.safeParse({ message: 'Show booking 4', ...context }).success).toBe(true);
  expect(conversationHistory([...turns, { ...bookings, shown: [] }]).earlierLists).toEqual([
    context.earlierLists![1],
  ]);
});

describe('historyTurn', () => {
  it('keeps the displayed candidate order separately for each room search term', () => {
    const resources = ['报告厅', '排练室', '阅览室'];
    const turn = historyTurn(
      {
        kind: 'info',
        message: null,
        query: { topic: 'rooms', resources, sections: ['rating'] },
        facts: {
          topic: 'rooms',
          sections: ['rating'],
          items: [],
          choices: [
            { term: '报告厅', matches: [ref('B-2'), ref('A-1')] },
            { term: '排练室', matches: [ref('A-1'), ref('C-3')] },
            { term: '阅览室', matches: [] },
          ],
        },
      },
      '',
    );
    expect(AssistantTurn.parse(turn)).toEqual({
      role: 'info',
      query: { topic: 'rooms', resources, sections: ['rating'] },
      shown: [],
      roomChoices: [
        { term: '报告厅', codes: ['B-2', 'A-1'] },
        { term: '排练室', codes: ['A-1', 'C-3'] },
        { term: '阅览室', codes: [] },
      ],
    });
  });

  it('keeps only the query and ordered references for a personal lookup', () => {
    const id = ref('A').id;
    const query = { topic: 'bookings', from: '2026-12-08', to: '2026-12-08' } as const;
    const turn = historyTurn(
      {
        kind: 'info',
        query,
        message: 'private explanation',
        facts: {
          topic: 'bookings',
          page: 1,
          total: 1,
          items: [
            {
              id,
              room: ref('A'),
              day: '2026-12-08',
              start: 480,
              end: 540,
              status: 'rejected',
              purpose: 'private purpose',
              attendees: 4,
              outcome: { reason: 'manual', note: 'private note', decidedAt: null },
              checkin: {
                mode: 'none',
                opensAt: null,
                closesAt: null,
                attendance: null,
                checkedInAt: null,
              },
            },
          ],
        },
      },
      '',
    );
    expect(turn).toEqual({ role: 'info', query, shown: [{ id, room: 'A' }] });
    expect(AssistantTurn.safeParse(turn).success).toBe(true);
  });
  it('tells the model the search it ran, what it showed and what it said', () => {
    const reply: AssistantReply = {
      kind: 'results',
      query: {
        day: '2026-12-05',
        attendees: 30,
        earliest: 780,
        latest: 1080,
        duration: 120,
        tags: [ref('projector'), ref('video')],
        campus: ref('main'),
        resource: '教室',
        keywords: ['安静'],
      },
      options: [option('A-101', 780, 900), option('B-2', 840, 960)],
      message: 'A-101 是安静的研讨间。',
    };
    const turn = historyTurn(reply, 'unused');
    expect(turn).toEqual({
      role: 'search',
      query: {
        day: '2026-12-05',
        attendees: 30,
        earliest: 780,
        latest: 1080,
        duration: 120,
        tags: ['projector', 'video'],
        campus: 'main',
        resource: '教室',
        keywords: ['安静'],
      },
      shown: [
        { room: 'A-101', start: 780, end: 900 },
        { room: 'B-2', start: 840, end: 960 },
      ],
      note: 'A-101 是安静的研讨间。',
    });
    expect(AssistantTurn.safeParse(turn).success).toBe(true);
  });

  it('says when nothing was found', () => {
    const reply: AssistantReply = {
      kind: 'results',
      query: {
        day: '2026-12-05',
        attendees: 1,
        earliest: 0,
        latest: 1440,
        duration: null,
        tags: [],
        campus: null,
        keywords: [],
      },
      options: [],
      message: null,
    };
    const turn = historyTurn(reply, 'unused');
    expect(turn).toMatchObject({ role: 'search', shown: [] });
    expect(turn).not.toHaveProperty('note');
    expect(AssistantTurn.safeParse(turn).success).toBe(true);
    const unconfirmed = historyTurn({ ...reply, unconfirmed: true }, 'Could not confirm a match.');
    expect(unconfirmed).toMatchObject({
      role: 'search',
      shown: [],
      note: 'Could not confirm a match.',
    });
  });

  it("repeats the model's question, or the fallback the person saw instead", () => {
    expect(historyTurn({ kind: 'clarify', message: 'Which day?' }, 'fallback')).toEqual({
      role: 'assistant',
      content: 'Which day?',
    });
    expect(historyTurn({ kind: 'clarify', message: null }, 'Please give the date.')).toEqual({
      role: 'assistant',
      content: 'Please give the date.',
    });
  });

  it('stays within what the server accepts', () => {
    const long = historyTurn({ kind: 'clarify', message: '很'.repeat(1500) }, '');
    expect(long).toMatchObject({ role: 'assistant' });
    expect(AssistantTurn.safeParse(long).success).toBe(true);
    const many: AssistantReply = {
      kind: 'results',
      query: {
        day: '2026-12-05',
        attendees: 2,
        earliest: 0,
        latest: 1440,
        duration: null,
        tags: Array.from({ length: 20 }, (_, i) => ref(`tag-${i}`)),
        campus: null,
        keywords: ['钢琴', '安静', '无障碍', '白板', '窗'],
      },
      options: Array.from({ length: 6 }, (_, i) => option(`ROOM-${i}`, 480 + i * 60, 540 + i * 60)),
      message: '好'.repeat(1500),
    };
    expect(AssistantTurn.safeParse(historyTurn(many, '')).success).toBe(true);
  });
});
