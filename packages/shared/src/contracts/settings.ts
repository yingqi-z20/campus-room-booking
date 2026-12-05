import { z } from 'zod';
import { Instant } from './common.ts';
import { CheckinRules, DEFAULT_CHECKIN, DEFAULT_RULES, Person, RoomRules } from './rooms.ts';

/** No-show policy: `threshold` no-shows within `windowDays` restrict booking for `restrictDays`. */
export const NoShowPolicy = z.object({
  threshold: z.number().int().min(1).max(100),
  windowDays: z.number().int().min(1).max(365),
  restrictDays: z.number().int().min(1).max(365),
});
export type NoShowPolicy = z.infer<typeof NoShowPolicy>;

export const DEFAULT_NO_SHOW: NoShowPolicy = { threshold: 3, windowDays: 30, restrictDays: 7 };

/** Rules given to newly created rooms (each room can change them later). */
export const RoomDefaults = z.object({ rules: RoomRules, checkin: CheckinRules });
export type RoomDefaults = z.infer<typeof RoomDefaults>;

export const SystemSettings = z.object({
  noShow: NoShowPolicy,
  roomDefaults: RoomDefaults,
});
export type SystemSettings = z.infer<typeof SystemSettings>;

export const SETTING_KEYS = ['noShow', 'roomDefaults'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export const DEFAULT_SETTINGS: SystemSettings = {
  noShow: DEFAULT_NO_SHOW,
  roomDefaults: { rules: DEFAULT_RULES, checkin: DEFAULT_CHECKIN },
};

export const SettingsResponse = SystemSettings.extend({
  /** Last change per section (null = never changed, defaults apply). */
  changes: z.record(
    z.enum(SETTING_KEYS),
    z.object({ at: Instant, by: Person.nullable() }).nullable(),
  ),
});
export type SettingsResponse = z.infer<typeof SettingsResponse>;

/** Partial update: omitted sections and fields keep their current values. */
export const SettingsPatch = z.object({
  noShow: NoShowPolicy.partial().optional(),
  roomDefaults: z
    .object({ rules: RoomRules.partial().optional(), checkin: CheckinRules.partial().optional() })
    .optional(),
});
export type SettingsPatch = z.input<typeof SettingsPatch>;
