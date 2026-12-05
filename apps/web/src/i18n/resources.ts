import { account } from '../features/account/messages.ts';
import { assistant } from '../features/assistant/messages.ts';
import { auth } from '../features/auth/messages.ts';
import { booking } from '../features/booking/messages.ts';
import { checkin } from '../features/checkin/messages.ts';
import { mine } from '../features/mine/messages.ts';
import { notifications } from '../features/notifications/messages.ts';
import { rooms } from '../features/rooms/messages.ts';
import type { Locale } from '@rooms/shared';
import { common } from './common.ts';
import type { adminAreas } from './admin-resources.ts';

/**
 * The catalogs of the pages everyone uses, keyed by area. The Chinese tree, together with the
 * administration catalogs, is the reference that types `t()`; see ./i18next.d.ts.
 */
const areas = {
  common,
  account,
  assistant,
  auth,
  booking,
  checkin,
  mine,
  notifications,
  rooms,
} as const;

type Catalogs = Readonly<Record<string, Readonly<Record<Locale, unknown>>>>;
type Pick<A extends Catalogs, L extends Locale> = { readonly [K in keyof A]: A[K][L] };

/** One language of a set of catalogs, keyed by area. */
export function pick<A extends Catalogs, L extends Locale>(set: A, locale: L): Pick<A, L> {
  return Object.fromEntries(
    Object.entries(set).map(([key, value]) => [key, value[locale]]),
  ) as unknown as Pick<A, L>;
}

/** What the app starts with; the administration catalogs are added on the first admin page. */
export const resources = {
  'zh-CN': { translation: pick(areas, 'zh-CN') },
  en: { translation: pick(areas, 'en') },
} as const;

/** Every key `t()` accepts, administration included (types only: nothing is loaded here). */
export interface ReferenceResources {
  translation: Pick<typeof areas & typeof adminAreas, 'zh-CN'>;
}
