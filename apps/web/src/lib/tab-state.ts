/**
 * Work in progress kept in this browser tab (sessionStorage keys starting with "rooms."): the
 * booking list, its form and the assistant conversation. It belongs to whoever was signed in
 * when it was made, so it is dropped on sign-out and when someone else signs in — campus
 * computers are shared.
 */
const PREFIX = 'rooms.';
const OWNER_KEY = 'rooms.owner';
const listeners = new Set<() => void>();

/** Runs `listener` whenever the tab's work in progress is dropped (to reset in-memory copies). */
export function onTabStateReset(listener: () => void): void {
  listeners.add(listener);
}

export function resetTabState(): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(PREFIX)) sessionStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable: nothing was kept in it.
  }
  for (const listener of listeners) listener();
}

/** Called with each session: keeps the tab's work for the same person, drops another's. */
export function claimTabState(userId: string | null): void {
  if (userId === null) return; // signed out by expiry: kept until someone signs in
  try {
    const owner = sessionStorage.getItem(OWNER_KEY);
    if (owner !== userId) {
      if (owner !== null) resetTabState();
      sessionStorage.setItem(OWNER_KEY, userId);
    }
  } catch {
    // Storage unavailable: nothing was kept in it.
  }
}
