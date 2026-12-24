import { z } from "zod";

/** Direct tracking additionally needs current evidence for its exact cast schema. */
export const TRACKING_PROVIDER_TYPES: readonly string[] = Object.freeze(["openrouter", "openai_compatible", "openai"]);

/**
 * Who tracks a campaign's characters. `default`: the Auxiliary model when there is one that can, else the story model.
 * `story`: always the story model. A profile ID: that profile, which is never replaced.
 */
export const characterTrackingProviderChoiceSchema = z.union([z.enum(["default", "story"]), z.uuid()]);
export type CharacterTrackingProviderChoice = z.infer<typeof characterTrackingProviderChoiceSchema>;

/** Campaign Character tracking setting. A campaign with no value (null) follows the installation flags, as before. */
export const characterTrackingSettingSchema = z.enum(["off", "track", "track_and_use"]);
export type CharacterTrackingSetting = z.infer<typeof characterTrackingSettingSchema>;

/** Resolved installation flags the tracking resolver reads. */
export type CharacterTrackingInstallation = {
  castEditingEnabled: boolean; castDiscoveryEnabled: boolean; castAutoMatchEnabled: boolean; castContextEnabled: boolean;
};
export const characterTrackingLimitSchema = z.enum(["editing_disabled", "discovery_disabled", "context_disabled"]);
export type CharacterTrackingLimit = z.infer<typeof characterTrackingLimitSchema>;
export type EffectiveCharacterTracking = {
  setting: CharacterTrackingSetting | null;
  discovery: boolean; mentions: boolean; castContext: boolean; pointOfView: boolean;
  limitedBy: CharacterTrackingLimit | null;
};

export const CHARACTER_TRACKING_LIMIT_COPY: Record<CharacterTrackingLimit, string> = {
  editing_disabled: "Character editing is turned off for this installation.",
  discovery_disabled: "Character discovery is turned off for this installation.",
  context_disabled: "Character context is turned off for this installation."
};

/**
 * What a campaign's Character tracking setting grants under the installation flags. Every value requires editing.
 * A null setting keeps today's rules: mentions need auto-match and discovery, and the point-of-view block follows editing.
 * A chosen level records mentions whenever editing is on, independent of installation discovery and auto-match (D24).
 */
export function resolveCharacterTracking(
  installation: CharacterTrackingInstallation, setting: CharacterTrackingSetting | null
): EffectiveCharacterTracking {
  const editing = installation.castEditingEnabled;
  const discovery = editing && installation.castDiscoveryEnabled;
  const context = editing && installation.castContextEnabled;
  if (setting === null) {
    return { setting, discovery, mentions: discovery && installation.castAutoMatchEnabled, castContext: context, pointOfView: editing, limitedBy: null };
  }
  if (setting === "off") return { setting, discovery: false, mentions: false, castContext: false, pointOfView: false, limitedBy: null };
  const useInStory = setting === "track_and_use";
  const limitedBy: CharacterTrackingLimit | null = !editing ? "editing_disabled"
    : !installation.castDiscoveryEnabled ? "discovery_disabled"
      : useInStory && !installation.castContextEnabled ? "context_disabled" : null;
  return { setting, discovery, mentions: editing, castContext: useInStory && context, pointOfView: useInStory && editing, limitedBy };
}

/** The strongest level whose capabilities are all granted. */
export function effectiveCharacterTrackingLevel(resolved: EffectiveCharacterTracking): CharacterTrackingSetting {
  if (resolved.pointOfView) return "track_and_use";
  return resolved.discovery || resolved.mentions ? "track" : "off";
}

/** Campaign matching setting. A campaign with no value (null) lets the installation decide. */
export const characterMatchingSettingSchema = z.enum(["confident_v3", "strict"]);
export type CharacterMatchingSetting = z.infer<typeof characterMatchingSettingSchema>;
export const characterMatchingLimitSchema = z.enum(["auto_match_disabled"]);
export type CharacterMatchingLimit = z.infer<typeof characterMatchingLimitSchema>;

export const CHARACTER_MATCHING_LIMIT_COPY: Record<CharacterMatchingLimit, string> = {
  auto_match_disabled: "Automatic matching is turned off for this installation."
};

/**
 * The identity policy new discovery work gets. The installation's auto-match flag is a ceiling: while it is off,
 * every campaign works strictly. A null setting means confident matching wherever the ceiling allows it.
 */
export function resolveCharacterMatching(castAutoMatchEnabled: boolean, setting: CharacterMatchingSetting | null): {
  setting: CharacterMatchingSetting | null; effective: CharacterMatchingSetting; limitedBy: CharacterMatchingLimit | null;
} {
  if (setting === "strict") return { setting, effective: "strict", limitedBy: null };
  return castAutoMatchEnabled ? { setting, effective: "confident_v3", limitedBy: null }
    : { setting, effective: "strict", limitedBy: "auto_match_disabled" };
}

/** Comparison form of a Non-character rule: trimmed, single-spaced, lower-case, without one leading article. */
export function normalizeNonCharacterPhrase(phrase: string): string {
  return phrase.trim().replace(/\s+/gu, " ").toLowerCase().replace(/^(?:a|an|the) (?=\S)/u, "");
}

export const NON_CHARACTER_RULE_LIMIT = 500;
/** Non-character rules: at most 500 trimmed phrases of 1-120 characters, no two sharing a normalized form. */
export const nonCharacterRulesSchema: z.ZodType<string[]> = z.array(z.string().trim().min(1).max(120)).max(NON_CHARACTER_RULE_LIMIT)
  .superRefine((phrases, context) => {
    const seen = new Set<string>();
    phrases.forEach((phrase, index) => {
      const key = normalizeNonCharacterPhrase(phrase);
      if (seen.has(key)) context.addIssue({ code: "custom", path: [index], message: "Non-character rules must be distinct." });
      seen.add(key);
    });
  });

/** Add or remove one Non-character rule. The phrase keeps the user's trimmed text; identity is its normalized form. */
export const nonCharacterRuleRequestSchema = z.object({ phrase: z.string().trim().min(1).max(120) }).strict();
export type NonCharacterRuleRequest = z.infer<typeof nonCharacterRuleRequestSchema>;
/** The complete rule list every Non-character rules route returns. */
export const nonCharacterRuleListSchema = z.object({ rules: nonCharacterRulesSchema }).strict();
export type NonCharacterRuleList = z.infer<typeof nonCharacterRuleListSchema>;

/** Read-side campaign fields. Absent matching keys read as null and []. */
export const campaignCharacterSettingsSchema = z.object({
  characterTracking: characterTrackingSettingSchema.nullable(),
  autoFleshOutNewCharacters: z.boolean(),
  autoPhotoNewCharacters: z.boolean(),
  characterMatching: characterMatchingSettingSchema.nullable().default(null),
  nonCharacterRules: nonCharacterRulesSchema.default([])
});
export type CampaignCharacterSettings = z.infer<typeof campaignCharacterSettingsSchema>;

/** Campaign Archive settings keys. An absent key means that nobody chose a value, so it imports as the default: null, false, [] and, for the portrait, true. */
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
    autoPhotoNewCharacters: parsed.autoPhotoNewCharacters ?? true,
    characterMatching: parsed.characterMatching ?? null,
    nonCharacterRules: parsed.nonCharacterRules ?? []
  };
}
