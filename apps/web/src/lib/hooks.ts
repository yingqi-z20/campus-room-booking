import { isValidDay } from '@rooms/shared';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '../i18n/index.ts';

/** `value`, once it has stopped changing for `ms` milliseconds. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

/** Sets the browser tab title: "page · 校园资源预约系统". */
export function useTitle(title: string | null | undefined): void {
  const { t } = useI18n();
  const app = t('common.shell.footer');
  useEffect(() => {
    document.title = title ? `${title} · ${app}` : app;
  }, [title, app]);
}

/**
 * Filters kept in the URL (shareable, survive reloads). `patch` sets or removes parameters
 * and, unless the page itself changes, goes back to the first page. It starts from the
 * address as it is now, not this render's parameters: a field that commits after a pause
 * (see {@link useDraft}) would otherwise undo a filter changed in the meantime.
 */
export function useSearchPatch() {
  const [params, setParams] = useSearchParams();
  const patch = (changes: Record<string, string | null | undefined>) => {
    const next = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === undefined || value === '') next.delete(key);
      else next.set(key, value);
    }
    if (!('page' in changes)) next.delete('page');
    setParams(next, { replace: true });
  };
  return [params, patch] as const;
}

/** The `page` parameter: a whole number from 1. */
export const pageParam = (params: URLSearchParams) =>
  Math.max(1, Math.floor(Number(params.get('page'))) || 1);

/** A `YYYY-MM-DD` parameter, or undefined when missing or malformed. */
export const dayParam = (params: URLSearchParams, key: string) => {
  const value = params.get(key);
  return value && isValidDay(value) ? value : undefined;
};

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * A field edited here and committed once typing pauses, which follows `value` when that
 * changes some other way (back, a link, clearing the filters). For values kept in the
 * address: it updates asynchronously, so a field bound to it directly is set back after
 * every keystroke, and a native date or time field then forgets the part being typed (21
 * typed into an hour became 02, then 01). `normalize` shapes what is committed; `echo` is
 * what `value` becomes once a commit lands, when the page changes it (a day to its week).
 */
export function useDraft(
  value: string,
  commit: (value: string) => void,
  {
    ms = 300,
    normalize = (s: string) => s,
    echo = (s: string) => s,
  }: {
    ms?: number;
    normalize?: (s: string) => string;
    echo?: (s: string) => string;
  } = {},
) {
  const [draft, setDraft] = useState(value);
  const [shown, setShown] = useState(value);
  // `value` once our latest commit lands; by then the field may be ahead of it.
  const [awaited, setAwaited] = useState<string | null>(null);
  if (shown !== value) {
    setShown(value);
    setAwaited(null);
    if (value !== awaited && echo(normalize(draft)) !== value) setDraft(value);
  }
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // `value` as it is, or will be once our latest commit lands. A timer checks this when it
  // fires: the `value` of the render that set it can be out of date by then.
  const target = useRef(value);
  useLayoutEffect(() => {
    if (value === target.current) return;
    // Changed some other way (back, a link): a commit still waiting would undo that.
    target.current = value;
    clearTimeout(timer.current);
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    value: draft,
    onChange: (next: string) => {
      setDraft(next);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        const out = normalize(next);
        const landing = echo(out);
        if (landing === target.current) return;
        target.current = landing;
        setAwaited(landing);
        commit(out);
      }, ms);
    },
    /**
     * Shows `next` at once without committing: the caller sets the value to it itself. Until
     * that lands, typing may already have moved on; the change is then expected, not news.
     */
    reset: (next = '') => {
      clearTimeout(timer.current);
      target.current = next;
      setAwaited(next);
      setDraft(next);
    },
  };
}

/** A search box: {@link useDraft} committing the trimmed text. */
export function useSearchText(value: string, commit: (text: string) => void, ms = 300) {
  const field = useDraft(value, commit, { ms, normalize: (s) => s.trim() });
  return {
    text: field.value,
    onChange: field.onChange,
    /** Empties the box without committing (the caller clears the value itself). */
    reset: () => field.reset(''),
  };
}

/** Ticked rows of one view (filters + page); moving to another view starts empty. */
export function useViewSelection(view: string) {
  const [state, setState] = useState<{ view: string; ids: ReadonlySet<string> }>({
    view,
    ids: NO_IDS,
  });
  const ids = state.view === view ? state.ids : NO_IDS;
  const set = (next: Iterable<string>) => setState({ view, ids: new Set(next) });
  const toggle = (id: string, on: boolean) => {
    const next = new Set(ids);
    if (on) next.add(id);
    else next.delete(id);
    set(next);
  };
  return { ids, set, toggle };
}
