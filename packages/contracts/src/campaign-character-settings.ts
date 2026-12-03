import { z } from "zod";

/** Campaign Character tracking setting. A campaign with no value (null) follows the installation flags, as before. */
export const characterTrackingSettingSchema = z.enum(["off", "track", "track_and_use"]);
export type CharacterTrackingSetting = z.infer<typeof characterTrackingSettingSchema>;

/** Campaign matching setting. A campaign with no value (null) lets the installation decide. */
export const characterMatchingSettingSchema = z.enum(["confident_v3", "strict"]);
export type CharacterMatchingSetting = z.infer<typeof characterMatchingSettingSchema>;

/** Comparison form of a Non-character rule: trimmed, single-spaced, lower-case, without one leading article. */
export function normalizeNonCharacterPhrase(phrase: string): string {
  return phrase.trim().replace(/\s+/gu, " ").toLowerCase().replace(/^(?:a|an|the) (?=\S)/u, "");
}

/** Non-character rules: at most 500 trimmed phrases of 1-120 characters, no two sharing a normalized form. */
export const nonCharacterRulesSchema: z.ZodType<string[]> = z.array(z.string().trim().min(1).max(120)).max(500)
  .superRefine((phrases, context) => {
    const seen = new Set<string>();
    phrases.forEach((phrase, index) => {
      const key = normalizeNonCharacterPhrase(phrase);
      if (seen.has(key)) context.addIssue({ code: "custom", path: [index], message: "Non-character rules must be distinct." });
      seen.add(key);
    });
  });

/** Read-side campaign fields. Absent matching keys read as null and []. */
export const campaignCharacterSettingsSchema = z.object({
  characterTracking: characterTrackingSettingSchema.nullable(),
  autoFleshOutNewCharacters: z.boolean(),
  autoPhotoNewCharacters: z.boolean(),
  characterMatching: characterMatchingSettingSchema.nullable().default(null),
  nonCharacterRules: nonCharacterRulesSchema.default([])
});
export type CampaignCharacterSettings = z.infer<typeof campaignCharacterSettingsSchema>;

/** Campaign Archive settings keys; absent keys import as null/false/[]. */
export const portableCampaignCharacterSettingsSchema = z.object({
  characterTracking: characterTrackingSettingSchema.nullable().optional(),
  autoFleshOutNewCharacters: z.boolean().optional(),
  autoPhotoNewCharacters: z.boolean().optional(),
  characterMatching: characterMatchingSettingSchema.nullable().optional(),
  nonCharacterRules: nonCharacterRulesSchema.optional()
});

/** Keys first carried by campaign payload version 6. */
export const CAMPAIGN_CHARACTER_TRACKING_SETTING_KEYS = ["characterTracking", "autoFleshOutNewCharacters", "autoPhotoNewCharacters"] as const;
/** Keys first carried by campaign payload version 7. */
export const CAMPAIGN_CHARACTER_MATCHING_SETTING_KEYS = ["characterMatching", "nonCharacterRules"] as const;
export const CAMPAIGN_CHARACTER_SETTING_KEYS = [...CAMPAIGN_CHARACTER_TRACKING_SETTING_KEYS, ...CAMPAIGN_CHARACTER_MATCHING_SETTING_KEYS] as const;

/** True when the matching settings differ from their defaults, so an archive must carry them. */
export function campaignMatchingSettingsAreNonDefault(settings: { characterMatching: string | null; nonCharacterRules: readonly string[] }): boolean {
  return settings.characterMatching !== null || settings.nonCharacterRules.length > 0;
}

/** Parse the optional archive keys out of a settings record; an invalid value throws. */
export function parsePortableCampaignCharacterSettings(settings: unknown): CampaignCharacterSettings {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
  const parsed = portableCampaignCharacterSettingsSchema.parse(Object.fromEntries(
    CAMPAIGN_CHARACTER_SETTING_KEYS.filter((key) => key in source).map((key) => [key, source[key]])));
  return {
    characterTracking: parsed.characterTracking ?? null,
    autoFleshOutNewCharacters: parsed.autoFleshOutNewCharacters ?? false,
    autoPhotoNewCharacters: parsed.autoPhotoNewCharacters ?? false,
    characterMatching: parsed.characterMatching ?? null,
    nonCharacterRules: parsed.nonCharacterRules ?? []
  };
}
