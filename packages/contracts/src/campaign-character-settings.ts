import { z } from "zod";

/** Campaign Character tracking setting. A campaign with no value (null) follows the installation flags, as before. */
export const characterTrackingSettingSchema = z.enum(["off", "track", "track_and_use"]);
export type CharacterTrackingSetting = z.infer<typeof characterTrackingSettingSchema>;

/** Read-side campaign fields. */
export const campaignCharacterSettingsSchema = z.object({
  characterTracking: characterTrackingSettingSchema.nullable(),
  autoFleshOutNewCharacters: z.boolean(),
  autoPhotoNewCharacters: z.boolean()
});
export type CampaignCharacterSettings = z.infer<typeof campaignCharacterSettingsSchema>;

/** Campaign Archive settings keys; absent keys import as null/false. */
export const portableCampaignCharacterSettingsSchema = z.object({
  characterTracking: characterTrackingSettingSchema.nullable().optional(),
  autoFleshOutNewCharacters: z.boolean().optional(),
  autoPhotoNewCharacters: z.boolean().optional()
});

export const CAMPAIGN_CHARACTER_SETTING_KEYS = ["characterTracking", "autoFleshOutNewCharacters", "autoPhotoNewCharacters"] as const;

/** Parse the three optional archive keys out of a settings record; an invalid value throws. */
export function parsePortableCampaignCharacterSettings(settings: unknown): CampaignCharacterSettings {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
  const parsed = portableCampaignCharacterSettingsSchema.parse(Object.fromEntries(
    CAMPAIGN_CHARACTER_SETTING_KEYS.filter((key) => key in source).map((key) => [key, source[key]])));
  return {
    characterTracking: parsed.characterTracking ?? null,
    autoFleshOutNewCharacters: parsed.autoFleshOutNewCharacters ?? false,
    autoPhotoNewCharacters: parsed.autoPhotoNewCharacters ?? false
  };
}
