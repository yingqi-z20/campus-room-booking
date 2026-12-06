import { AssistantTurn, type AssistantOption, type AssistantReply } from '@rooms/shared/contracts';
import { describe, expect, it } from 'vitest';
import { historyTurn } from '../src/features/assistant/history.ts';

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

describe('historyTurn', () => {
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
