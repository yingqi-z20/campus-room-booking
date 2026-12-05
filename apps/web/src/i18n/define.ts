/**
 * Message catalogs of the web client. Each feature defines its own Chinese messages (the
 * reference) and an English catalog of exactly the same shape; the compiler rejects missing
 * or extra keys. Placeholders use single braces like the shared catalogs: "{count} 人".
 *
 * English plurals: keys ending in `_one` / `_other` are chosen by `count` (Chinese repeats
 * the same text in both).
 */
type Tree = { readonly [key: string]: string | Tree };

export type Widen<T> = T extends string ? string : { readonly [K in keyof T]: Widen<T[K]> };

export function defineMessages<const Z extends Tree>(zh: Z, en: Widen<Z>) {
  return { 'zh-CN': zh, en } as const;
}
