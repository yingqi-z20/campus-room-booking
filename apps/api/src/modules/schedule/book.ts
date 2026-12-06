import { weekday, zonedClock, type Slot, type WeeklySlots } from '@rooms/shared';
import { sql, type Queryable } from '../../db/client.ts';

export interface DaySchedule {
  slots: Slot[];
  /** A one-day exception replaces the template on this day. */
  exception: boolean;
  note: string | null;
}

interface Assignment {
  from: string;
  templateId: string;
}

/** Campus calendar day of an instant. */
export function campusDay(now: Date, tz: string): string {
  return zonedClock(now.getTime(), tz).day;
}

/**
 * Resolved opening hours for a set of rooms over a range of days:
 * a day exception wins; otherwise the template assigned most recently on or before the
 * day applies; a room without any assignment is closed.
 *
 * Lookups allocate nothing (statistics resolve every day of thousands of rooms): exceptions
 * are keyed by room, then day, and weekdays are worked out once per day.
 */
export class ScheduleBook {
  private readonly assignments = new Map<string, Assignment[]>();
  private readonly templates = new Map<string, WeeklySlots>();
  private readonly exceptions = new Map<string, Map<string, { slots: Slot[]; note: string }>>();
  private readonly weekdays = new Map<string, number>();

  addAssignment(roomId: string, from: string, templateId: string): void {
    const list = this.assignments.get(roomId) ?? [];
    list.push({ from, templateId });
    list.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    this.assignments.set(roomId, list);
  }

  addTemplate(id: string, weekly: WeeklySlots): void {
    this.templates.set(id, weekly);
  }

  setException(roomId: string, day: string, slots: Slot[], note: string): void {
    let days = this.exceptions.get(roomId);
    if (!days)
      this.exceptions.set(roomId, (days = new Map<string, { slots: Slot[]; note: string }>()));
    days.set(day, { slots, note });
  }

  dropException(roomId: string, day: string): void {
    this.exceptions.get(roomId)?.delete(day);
  }

  hasException(roomId: string, day: string): boolean {
    return this.exceptions.get(roomId)?.has(day) ?? false;
  }

  /** Exception days in the range loaded by loadScheduleBook. */
  exceptionDays(roomId: string): Iterable<string> {
    return this.exceptions.get(roomId)?.keys() ?? [];
  }

  /** Rooms with the same template timeline have the same regular hours throughout this range. */
  regularScheduleKey(roomId: string, first: string): string {
    return (this.assignments.get(roomId) ?? [])
      .map((a) => `${a.from <= first ? first : a.from}/${a.templateId}`)
      .join(',');
  }

  templateIdOn(roomId: string, day: string): string | null {
    const list = this.assignments.get(roomId);
    if (!list) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const a = list[i];
      if (a && a.from <= day) return a.templateId;
    }
    return null;
  }

  /** The template's slots for the day, ignoring exceptions. */
  regular(roomId: string, day: string): Slot[] {
    const id = this.templateIdOn(roomId, day);
    const weekly = id ? this.templates.get(id) : undefined;
    if (!weekly) return [];
    let w = this.weekdays.get(day);
    if (w === undefined) this.weekdays.set(day, (w = weekday(day)));
    return weekly[w - 1] ?? [];
  }

  /** The opening hours on the day: the exception's, or else the template's. */
  slots(roomId: string, day: string): Slot[] {
    return this.exceptions.get(roomId)?.get(day)?.slots ?? this.regular(roomId, day);
  }

  day(roomId: string, day: string): DaySchedule {
    const e = this.exceptions.get(roomId)?.get(day);
    if (e) return { slots: e.slots, exception: true, note: e.note || null };
    return { slots: this.regular(roomId, day), exception: false, note: null };
  }
}

/** Loads everything needed to resolve `roomIds` on days `first`…`last`. */
export async function loadScheduleBook(
  q: Queryable,
  roomIds: readonly string[],
  first: string,
  last: string,
): Promise<ScheduleBook> {
  const book = new ScheduleBook();
  const ids = [...new Set(roomIds)];
  if (ids.length === 0) return book;
  const [assignments, exceptions] = await Promise.all([
    q.query<{ room_id: string; effective_from: string; template_id: string }>(sql`
      select a.room_id, a.effective_from, a.template_id
      from room_template_assignments a
      where a.room_id = any(${sql.param(ids)}::uuid[]) and a.effective_from <= ${last}
        and a.effective_from >= coalesce(
          (select max(p.effective_from) from room_template_assignments p
            where p.room_id = a.room_id and p.effective_from <= ${first}), '-infinity'::date)`),
    q.query<{ room_id: string; day: string; slots: Slot[]; note: string }>(sql`
      select room_id, day, slots, note from room_day_exceptions
      where room_id = any(${sql.param(ids)}::uuid[]) and day between ${first} and ${last}`),
  ]);
  const templateIds = [...new Set(assignments.map((a) => a.template_id))];
  if (templateIds.length > 0) {
    const templates = await q.query<{ id: string; weekly: WeeklySlots }>(
      sql`select id, weekly from time_templates where id = any(${sql.param(templateIds)}::uuid[])`,
    );
    for (const t of templates) book.addTemplate(t.id, t.weekly);
  }
  for (const a of assignments) book.addAssignment(a.room_id, a.effective_from, a.template_id);
  for (const e of exceptions) book.setException(e.room_id, e.day, e.slots, e.note);
  return book;
}
