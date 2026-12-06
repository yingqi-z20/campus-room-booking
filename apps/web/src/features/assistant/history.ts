import type { AssistantReply, AssistantTurn } from '@rooms/shared/contracts';

const MAX_CONTENT = 1000;

/**
 * How an earlier answer is told back to the model: a question as its own words, a search as
 * the conditions it used (catalog codes), the options shown and what it said about them, so
 * a follow-up such as "and the day after?" builds on it.
 */
export function historyTurn(reply: AssistantReply, fallback: string): AssistantTurn {
  if (reply.kind === 'clarify') {
    return { role: 'assistant', content: (reply.message ?? fallback).slice(0, MAX_CONTENT) };
  }
  const q = reply.query;
  const note = reply.message ?? (reply.unconfirmed ? fallback : null);
  return {
    role: 'search',
    query: {
      day: q.day,
      attendees: q.attendees,
      earliest: q.earliest,
      latest: q.latest,
      duration: q.duration,
      tags: q.tags.map((tag) => tag.code),
      campus: q.campus?.code ?? null,
      resource: q.resource,
      keywords: q.keywords,
    },
    shown: reply.options.map((o) => ({ room: o.room.code, start: o.start, end: o.end })),
    ...(note ? { note: note.slice(0, MAX_CONTENT) } : {}),
  };
}
