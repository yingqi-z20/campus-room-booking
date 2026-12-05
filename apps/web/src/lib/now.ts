import { zonedClock } from '@rooms/shared';
import { useSyncExternalStore } from 'react';
import { currentCampusTz, serverNowMs } from '../app/session.tsx';

/** The campus calendar day and minute of day, by the server's clock. */
export interface CampusNow {
  day: string;
  minute: number;
}

function read(): CampusNow {
  return zonedClock(serverNowMs(), currentCampusTz());
}

let snapshot = read();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

/** Takes a new snapshot when the minute has moved on; true if it did. */
function refresh(): boolean {
  const next = read();
  if (next.day === snapshot.day && next.minute === snapshot.minute) return false;
  snapshot = next;
  return true;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (refresh()) for (const other of listeners) if (other !== listener) other();
  timer ??= setInterval(() => {
    if (refresh()) for (const l of listeners) l();
  }, 10_000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** Campus day and minute, re-rendering when the minute changes. */
export function useCampusNow(): CampusNow {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/** The same value outside React (event handlers). */
export const campusNow = (): CampusNow => read();
