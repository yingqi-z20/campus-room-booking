/**
 * Work in progress kept in this browser tab (sessionStorage keys starting with "rooms."): the
 * booking list, its form and the assistant conversation. It belongs to whoever was signed in
 * when it was made, so it is dropped on sign-out and when someone else signs in — campus
 * computers are shared.
 */
const PREFIX = 'rooms.';
const OWNER_KEY = 'rooms.owner';
const listeners = new Set<() => void>();
let resetCount = 0;
let memoryOwner: string | null = null;

export const tabStateVersion = (): number => resetCount;
export const assistantStorageKey = (userId: string): string => `rooms.assistant.v2.${userId}`;

function storedTabOwner(): string | null {
  try {
    return sessionStorage.getItem(OWNER_KEY);
  } catch {
    return null;
  }
}

/** On reload, the saved owner is available before the first session request finishes. */
export const tabStateOwner = (): string | null => memoryOwner ?? storedTabOwner();

/** Runs `listener` whenever the tab's work in progress is dropped (to reset in-memory copies). */
export function onTabStateReset(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetTabState(): void {
  resetCount++;
  memoryOwner = null;
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(PREFIX)) sessionStorage.removeItem(key);
    }
  } catch {
    // Clear the in-memory copies even when storage is unavailable.
  }
  for (const listener of listeners) listener();
}

/** Called with each session: keeps the tab's work for the same person, drops another's. */
export function claimTabState(userId: string | null): void {
  if (userId === null) return; // signed out by expiry: kept until someone signs in
  const storedOwner = storedTabOwner();
  try {
    const previousChat = sessionStorage.getItem('rooms.assistant.v1');
    if (previousChat !== null) {
      // An unowned legacy chat may be a reply that arrived after its author's sign-out.
      const key = assistantStorageKey(userId);
      sessionStorage.removeItem('rooms.assistant.v1');
      if (storedOwner === userId && sessionStorage.getItem(key) === null)
        sessionStorage.setItem(key, previousChat);
    }
  } catch {
    // The in-memory owner still identifies a change when storage is unavailable.
  }
  if (
    (memoryOwner !== null && memoryOwner !== userId) ||
    (storedOwner !== null && storedOwner !== userId)
  ) {
    resetTabState();
  }
  memoryOwner = userId;
  try {
    sessionStorage.setItem(OWNER_KEY, userId);
  } catch {
    // Keep the owner for the lifetime of this page.
  }
}
