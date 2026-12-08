import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addToCart,
  cartSnapshot,
  draftSnapshot,
  updateDraft,
} from '../src/features/booking/cart.ts';
import {
  assistantStorageKey,
  claimTabState,
  onTabStateReset,
  resetTabState,
} from '../src/lib/tab-state.ts';

/** Enough of the Web Storage API for these tests (Node has no sessionStorage). */
class MemoryStorage {
  readonly #items = new Map<string, string>();
  get length() {
    return this.#items.size;
  }
  key(index: number) {
    return [...this.#items.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.#items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.#items.set(key, String(value));
  }
  removeItem(key: string) {
    this.#items.delete(key);
  }
}

describe('tab state', () => {
  let storage: MemoryStorage;
  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
  });
  afterEach(() => {
    resetTabState();
    vi.unstubAllGlobals();
  });

  it('keeps the work of the person who made it', () => {
    storage.setItem('rooms.cart.v1', '{"rows":[]}');
    claimTabState('user-a');
    claimTabState('user-a');
    expect(storage.getItem('rooms.owner')).toBe('user-a');
    expect(storage.getItem('rooms.cart.v1')).toBe('{"rows":[]}');
  });

  it('keeps it while signed out, and drops it when someone else signs in', ({ onTestFinished }) => {
    const reset = vi.fn();
    onTestFinished(onTabStateReset(reset));
    claimTabState('user-a');
    storage.setItem('rooms.cart.v1', '{"rows":[]}');
    storage.setItem('rooms.assistant.v1', '[]');
    storage.setItem('unrelated', 'kept');

    claimTabState(null);
    expect(storage.getItem('rooms.assistant.v1')).toBe('[]');
    expect(reset).not.toHaveBeenCalled();

    claimTabState('user-b');
    expect(reset).toHaveBeenCalledTimes(1);
    expect(storage.getItem('rooms.cart.v1')).toBeNull();
    expect(storage.getItem('rooms.assistant.v1')).toBeNull();
    expect(storage.getItem('unrelated')).toBe('kept');
    expect(storage.getItem('rooms.owner')).toBe('user-b');
  });

  it('migrates a legacy assistant conversation only for its recorded owner', () => {
    const chat = JSON.stringify([{ role: 'user', text: 'When is my booking?' }]);
    claimTabState('user-a');
    storage.setItem('rooms.assistant.v1', chat);
    claimTabState('user-a');
    expect(storage.getItem(assistantStorageKey('user-a'))).toBe(chat);
    expect(storage.getItem('rooms.assistant.v1')).toBeNull();

    resetTabState();
    storage.setItem('rooms.assistant.v1', chat);
    claimTabState('user-b');
    expect(storage.getItem(assistantStorageKey('user-b'))).toBeNull();
    expect(storage.getItem('rooms.assistant.v1')).toBeNull();
  });

  it('drops everything on sign-out', () => {
    claimTabState('user-a');
    storage.setItem('rooms.cart.form.v1', '{}');
    resetTabState();
    expect(storage.length).toBe(0);
  });

  it('empties the booking list held in memory', () => {
    claimTabState('user-a');
    const added = addToCart(
      [{ roomId: '018f2a4e-0000-7000-8000-000000000001', day: '2026-12-07', start: 600, end: 660 }],
      [{ id: '018f2a4e-0000-7000-8000-000000000001', code: 'A', name: 'A', nameEn: null }],
    );
    expect(added.ok).toBe(true);
    expect(cartSnapshot().rows).toHaveLength(1);
    claimTabState('user-b');
    expect(cartSnapshot().rows).toHaveLength(0);
  });

  it('works where storage is unavailable', () => {
    vi.stubGlobal('sessionStorage', undefined);
    expect(() => claimTabState('user-a')).not.toThrow();
    expect(() => resetTabState()).not.toThrow();
  });

  it.each([true, false])('resets the booking form on account changes (storage %s)', (available) => {
    if (!available) vi.stubGlobal('sessionStorage', undefined);
    claimTabState('user-a');
    const upload = new AbortController();
    const attachment = { id: '01a2538b-5b22-719a-8cff-bf2d86b261cf', name: '方案.pdf', bytes: 8 };
    updateDraft({ attendees: '3', purpose: '周会', attachment, pendingUpload: upload });

    claimTabState('user-a');
    expect(draftSnapshot().attachment).toEqual(attachment);
    expect(upload.signal.aborted).toBe(false);
    claimTabState('user-b');
    expect(upload.signal.aborted).toBe(true);
    expect(draftSnapshot()).toEqual({
      attendees: '',
      purpose: '',
      attachment: null,
      attachmentNeedsChoice: false,
      pendingUpload: null,
      attachmentError: null,
    });
    updateDraft({ purpose: '新预约' });
    expect(draftSnapshot().attachment).toBeNull();
  });
});
