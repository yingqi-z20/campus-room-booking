import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
const { makeFormat } = await import('../src/i18n/format.ts');
const { cancelDraftUpload, draftSnapshot, loadDraft, updateDraft } =
  await import('../src/features/booking/cart.ts');

/** Enough of the Web Storage API for these tests (Node has no sessionStorage). */
class MemoryStorage {
  readonly #items = new Map<string, string>();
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

describe('booking form draft', () => {
  let storage: MemoryStorage;
  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
  });

  it('reads a draft saved before attachments existed, and keeps an uploaded one', () => {
    storage.setItem('rooms.cart.form.v1', JSON.stringify({ attendees: '8', purpose: '周会' }));
    expect(loadDraft()).toEqual({
      attendees: '8',
      purpose: '周会',
      attachment: null,
      attachmentNeedsChoice: false,
    });

    const attachment = {
      id: '01a2538b-5b22-719a-8cff-bf2d86b261cf',
      name: '方案.pdf',
      bytes: 2048,
    };
    updateDraft({ attendees: '8', purpose: '周会', attachment });
    expect(loadDraft().attachment).toEqual(attachment);

    storage.setItem(
      'rooms.cart.form.v1',
      JSON.stringify({ attendees: '8', purpose: '周会', attachment: { id: 'not-an-id' } }),
    );
    expect(loadDraft().attachment).toBeNull();
  });

  it('clears the pending choice when the first upload is cancelled', () => {
    const upload = new AbortController();
    updateDraft({ attachment: null, attachmentNeedsChoice: true, pendingUpload: upload });
    cancelDraftUpload();
    expect(upload.signal.aborted).toBe(true);
    expect(draftSnapshot().pendingUpload).toBeNull();
    expect(loadDraft()).toMatchObject({ attachment: null, attachmentNeedsChoice: false });
  });
});

describe('file sizes', () => {
  it('uses binary multiples with at most one decimal', () => {
    const zh = makeFormat('zh-CN', 'Asia/Shanghai');
    expect(zh.fileSize(820)).toBe('820 B');
    expect(zh.fileSize(12_800)).toBe('12.5 KB');
    expect(zh.fileSize(1_048_524)).toBe('1,023.9 KB');
    expect(zh.fileSize(1_048_525)).toBe('1 MB');
    expect(zh.fileSize(1_048_576)).toBe('1 MB');
    expect(zh.fileSize(10 * 1024 * 1024)).toBe('10 MB');
    expect(makeFormat('en', 'Asia/Shanghai').fileSize(1_572_864)).toBe('1.5 MB');
  });
});
