import type { zhCN } from './zh-CN.ts';

type Widen<T> = T extends string
  ? string
  : T extends readonly string[]
    ? readonly string[]
    : { readonly [K in keyof T]: Widen<T[K]> };

export type Messages = Widen<typeof zhCN>;

type Leaves<T, P extends string = ''> = T extends string
  ? P
  : T extends readonly string[]
    ? never
    : { [K in keyof T & string]: Leaves<T[K], P extends '' ? K : `${P}.${K}`> }[keyof T & string];

/** Every dotted key that resolves to a string, e.g. "errors.NOT_FOUND". */
export type MessageKey = Leaves<typeof zhCN>;
