import {
  ASSISTANT_HISTORY_LENGTH,
  type AssistantFacts,
  type AssistantListRef,
  type AssistantReply,
  type AssistantRequest,
  type AssistantTurn,
} from '@rooms/shared/contracts';

const MAX_CONTENT = 1000;

export function conversationHistory(
  turns: readonly AssistantTurn[],
): Pick<AssistantRequest, 'history' | 'earlierLists'> {
  const history = turns.slice(-ASSISTANT_HISTORY_LENGTH);
  const earlierLists: AssistantListRef[] = [];
  const seen = new Set<AssistantListRef['topic']>();
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn?.role !== 'info') continue;
    const query = turn.query;
    if (query.topic !== 'bookings' && query.topic !== 'notifications') continue;
    if (query.item !== undefined || seen.has(query.topic)) continue;
    seen.add(query.topic);
    if (i >= turns.length - history.length) continue;
    const ids = turn.shown.map((ref) => ref.id);
    earlierLists.unshift(
      query.topic === 'bookings'
        ? { ...query, ids }
        : { topic: 'notifications', ids, unread: query.unread, nextCursor: turn.nextCursor },
    );
  }
  return earlierLists.length ? { history, earlierLists } : { history };
}

function infoReferences(facts: AssistantFacts): { id: string; room?: string }[] {
  switch (facts.topic) {
    case 'rooms':
      return facts.items.map((r) => ({ id: r.id, room: r.code }));
    case 'bookings':
      return facts.items.map((b) => ({ id: b.id, room: b.room.code }));
    case 'notifications':
      return facts.items.map((n) => ({ id: n.id }));
    case 'attendance':
      return [];
  }
}

/**
 * How an earlier answer is told back to the model: a question as its own words, a search as
 * the conditions it used (catalog codes), the options shown and what it said about them, so
 * a follow-up such as "and the day after?" builds on it.
 */
export function historyTurn(reply: AssistantReply, fallback: string): AssistantTurn {
  if (reply.kind === 'clarify') {
    return { role: 'assistant', content: (reply.message ?? fallback).slice(0, MAX_CONTENT) };
  }
  if (reply.kind === 'info') {
    const facts = reply.facts;
    return {
      role: 'info',
      query: reply.query,
      shown: infoReferences(facts),
      ...(facts.topic === 'rooms' &&
        facts.choices.length > 0 && {
          roomChoices: facts.choices.map(({ term, matches }) => ({
            term,
            codes: matches.map((room) => room.code),
          })),
        }),
      ...(facts.topic === 'rooms' &&
        facts.location && {
          locationChoices: {
            field: facts.location.field,
            matches: facts.location.matches.map((m) => ({ code: m.code, campus: m.campus?.code })),
          },
        }),
      ...(facts.topic === 'bookings' && facts.broaderName && { broaderName: facts.broaderName }),
      ...(reply.facts.topic === 'notifications' && reply.facts.nextCursor
        ? { nextCursor: reply.facts.nextCursor }
        : {}),
    };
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
      highestRated: q.highestRated,
      minRating: q.minRating,
      keywords: q.keywords,
    },
    shown: reply.options.map((o) => ({ room: o.room.code, start: o.start, end: o.end })),
    ...(note ? { note: note.slice(0, MAX_CONTENT) } : {}),
  };
}
