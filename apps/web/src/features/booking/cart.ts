import {
  candidateKey,
  compareStrings,
  isValidDay,
  isValidSpan,
  MAX_BATCH_ROWS,
  type Candidate,
  type Span,
} from '@rooms/shared';
import { StagedAttachment } from '@rooms/shared/contracts';
import { useSyncExternalStore } from 'react';
import { onTabStateReset } from '../../lib/tab-state.ts';

/** One wanted session (room, day, minutes) before it is previewed. */
export type CartRow = Candidate;

/** Enough about a room to label rows without another request. */
export interface CartRoom {
  id: string;
  code: string;
  name: string;
  nameEn: string | null;
}

export interface CartState {
  /** Sorted by room, day and start; touching rows of a room and day are merged. */
  rows: readonly CartRow[];
  rooms: Readonly<Record<string, CartRoom>>;
}

/** The most sessions one batch may hold (the server's limit). */
export const CART_LIMIT = MAX_BATCH_ROWS;

const STORAGE_KEY = 'rooms.cart.v1';
const EMPTY: CartState = { rows: [], rooms: {} };

const isRow = (r: unknown): r is CartRow =>
  typeof r === 'object' &&
  r !== null &&
  typeof (r as CartRow).roomId === 'string' &&
  isValidDay((r as CartRow).day) &&
  isValidSpan(r as CartRow);

/**
 * Sorts rows and merges overlapping or touching rows of the same room and day, as the
 * server does on preview, so what the list shows is what gets checked.
 */
export function mergeRows(rows: readonly CartRow[]): CartRow[] {
  const sorted = rows
    .filter(isRow)
    .map((r) => ({ roomId: r.roomId, day: r.day, start: r.start, end: r.end }))
    .sort(
      (a, b) =>
        compareStrings(a.roomId, b.roomId) || compareStrings(a.day, b.day) || a.start - b.start,
    );
  const out: CartRow[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && last.roomId === r.roomId && last.day === r.day && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      out.push(r);
    }
  }
  return out;
}

function load(): CartState {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as { rows?: unknown; rooms?: unknown } | null;
    const rows = Array.isArray(parsed?.rows) ? mergeRows(parsed.rows as CartRow[]) : [];
    const rooms =
      parsed?.rooms && typeof parsed.rooms === 'object'
        ? (parsed.rooms as Record<string, CartRoom>)
        : {};
    return { rows: rows.slice(0, CART_LIMIT), rooms };
  } catch {
    return EMPTY;
  }
}

let state: CartState = load();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function commit(rows: readonly CartRow[], rooms: Readonly<Record<string, CartRoom>>) {
  const used = new Set(rows.map((r) => r.roomId));
  state = {
    rows,
    rooms: Object.fromEntries(Object.entries(rooms).filter(([id]) => used.has(id))),
  };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or unavailable: the list still works until the page is closed.
  }
  notify();
}

const indexRooms = (rooms: readonly CartRoom[]) =>
  Object.fromEntries(
    rooms.map((r) => [r.id, { id: r.id, code: r.code, name: r.name, nameEn: r.nameEn }]),
  );

export type CartChange = { ok: true; total: number } | { ok: false; total: number };

/** Adds rows, merging them with the list; refused when the list would exceed the limit. */
export function addToCart(rows: readonly CartRow[], rooms: readonly CartRoom[]): CartChange {
  const merged = mergeRows([...state.rows, ...rows]);
  if (merged.length > CART_LIMIT) return { ok: false, total: state.rows.length };
  commit(merged, { ...state.rooms, ...indexRooms(rooms) });
  return { ok: true, total: merged.length };
}

/** The row of the list that covers `span` of `roomId` on `day`, if any. */
export function coveringRow(
  rows: readonly CartRow[],
  roomId: string,
  day: string,
  span: Span,
): CartRow | undefined {
  return rows.find(
    (r) => r.roomId === roomId && r.day === day && r.start <= span.start && span.end <= r.end,
  );
}

/** Picks or unpicks one slot; unpicking a slot inside a longer row splits that row. */
export function toggleSlot(room: CartRoom, day: string, span: Span): CartChange {
  const row = coveringRow(state.rows, room.id, day, span);
  if (!row) return addToCart([{ roomId: room.id, day, start: span.start, end: span.end }], [room]);
  const rest = state.rows.filter((r) => r !== row);
  if (row.start < span.start) rest.push({ ...row, end: span.start });
  if (span.end < row.end) rest.push({ ...row, start: span.end });
  const rows = mergeRows(rest);
  commit(rows, state.rooms);
  return { ok: true, total: rows.length };
}

/** Changes the times of one row (merging it with any row it now touches). */
export function retimeRow(key: string, span: Span): CartChange {
  const rows = mergeRows(
    state.rows.map((r) =>
      candidateKey(r) === key ? { ...r, start: span.start, end: span.end } : r,
    ),
  );
  commit(rows, state.rooms);
  return { ok: true, total: rows.length };
}

export function removeFromCart(keys: Iterable<string>): void {
  const drop = new Set(keys);
  commit(
    state.rows.filter((r) => !drop.has(candidateKey(r))),
    state.rooms,
  );
}

export function clearCart(): void {
  commit([], {});
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The booking list, kept in this browser tab across pages and reloads. */
export function useCart(): CartState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Another tab cannot see this list; a reload of this tab keeps it. */
export const cartSnapshot = (): CartState => state;

/** What the booking form holds besides the list, kept alongside it. */
export interface CartDraft {
  attendees: string;
  purpose: string;
  /** Already uploaded; the submission claims it by ID. */
  attachment: StagedAttachment | null;
  /** A file selection must finish or be explicitly dismissed before submission, even after reload. */
  attachmentNeedsChoice: boolean;
}

const EMPTY_DRAFT: CartDraft = {
  attendees: '',
  purpose: '',
  attachment: null,
  attachmentNeedsChoice: false,
};

const DRAFT_KEY = 'rooms.cart.form.v1';

export function loadDraft(): CartDraft {
  try {
    const parsed = JSON.parse(
      sessionStorage.getItem(DRAFT_KEY) ?? 'null',
    ) as Partial<CartDraft> | null;
    const attachment = StagedAttachment.safeParse(parsed?.attachment);
    return {
      attendees: typeof parsed?.attendees === 'string' ? parsed.attendees : '',
      purpose: typeof parsed?.purpose === 'string' ? parsed.purpose : '',
      attachment: attachment.success ? attachment.data : null,
      attachmentNeedsChoice: parsed?.attachmentNeedsChoice === true,
    };
  } catch {
    return EMPTY_DRAFT;
  }
}

function persistDraft(draft: CartDraft | null): void {
  try {
    if (draft) sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // Not kept across reloads; nothing else depends on it.
  }
}

/** The upload belongs to the tab's draft and can finish while the user visits another page. */
interface DraftState extends CartDraft {
  pendingUpload: AbortController | null;
  attachmentError: 'attachmentEmpty' | 'attachmentTooLarge' | { cause: unknown } | null;
}

let draft: DraftState = { ...loadDraft(), pendingUpload: null, attachmentError: null };

export const draftSnapshot = (): DraftState => draft;
export const useCartDraft = (): DraftState => useSyncExternalStore(subscribe, draftSnapshot);

export function updateDraft(patch: Partial<DraftState>): void {
  draft = { ...draft, ...patch };
  const { attendees, purpose, attachment, attachmentNeedsChoice } = draft;
  persistDraft({ attendees, purpose, attachment, attachmentNeedsChoice });
  notify();
}

export function setDraftAttachment(attachment: StagedAttachment | null): void {
  updateDraft({
    attachment,
    attachmentNeedsChoice: false,
    pendingUpload: null,
    attachmentError: null,
  });
}

export function cancelDraftUpload(): void {
  if (!draft.pendingUpload) return;
  draft.pendingUpload.abort();
  // A cancelled replacement still needs a decision about the previous attachment.
  updateDraft({ pendingUpload: null, attachmentNeedsChoice: draft.attachment !== null });
}

export function clearDraft(): void {
  draft.pendingUpload?.abort();
  draft = { ...EMPTY_DRAFT, pendingUpload: null, attachmentError: null };
  persistDraft(null);
  notify();
}

onTabStateReset(() => {
  state = EMPTY;
  clearDraft();
});
