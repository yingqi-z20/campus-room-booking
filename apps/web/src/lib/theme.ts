import { useSyncExternalStore } from 'react';

/** What the visitor picked; "system" follows the device's light or dark setting. */
export type ThemeChoice = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

/*
 * public/theme.js applies the saved choice before the first paint (the page's CSP rules out an
 * inline script) using the same key, rules and colours; test/theme.test.ts keeps them in step.
 * Kept in this browser only: light or dark is a property of the device, not of the person.
 */
export const THEME_STORAGE_KEY = 'rooms.theme';

/** The browser's toolbar colour (`theme-color`): Tsinghua purple, or the dark header. */
export const THEME_BAR: Record<Theme, string> = { light: '#660874', dark: '#1b151c' };

export const parseThemeChoice = (raw: unknown): ThemeChoice =>
  raw === 'light' || raw === 'dark' ? raw : 'system';

export const resolveTheme = (choice: ThemeChoice, systemDark: boolean): Theme =>
  choice === 'system' ? (systemDark ? 'dark' : 'light') : choice;

export interface ThemeState {
  choice: ThemeChoice;
  /** The look in effect. */
  theme: Theme;
}

const DARK_QUERY = '(prefers-color-scheme: dark)';
let state: ThemeState | null = null;
const listeners = new Set<() => void>();

function savedChoice(): ThemeChoice {
  try {
    return parseThemeChoice(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system'; // storage may be unavailable (private mode)
  }
}

function apply(choice: ThemeChoice): void {
  const theme = resolveTheme(choice, window.matchMedia(DARK_QUERY).matches);
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_BAR[theme]);
  if (state?.choice === choice && state.theme === theme) return;
  state = { choice, theme };
  for (const listener of listeners) listener();
}

/**
 * Takes over from public/theme.js once the app runs: follows changes of the system setting
 * and choices made in other tabs.
 */
export function startTheme(): void {
  apply(savedChoice());
  window.matchMedia(DARK_QUERY).addEventListener('change', () => {
    if (state?.choice === 'system') apply('system');
  });
  window.addEventListener('storage', (event) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null) apply(savedChoice());
  });
}

export function setThemeChoice(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // Not kept for the next visit; it still applies now.
  }
  apply(choice);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// startTheme() runs before the first render; this only covers a component rendered without it.
const snapshot = (): ThemeState => {
  if (!state) {
    const choice = savedChoice();
    state = { choice, theme: resolveTheme(choice, window.matchMedia(DARK_QUERY).matches) };
  }
  return state;
};

export const useTheme = (): ThemeState => useSyncExternalStore(subscribe, snapshot);
