import { z } from "zod";
import {
  campaignTurnControlStyleSchema,
  historicalCampaignTurnControlStyleSchema,
  type CampaignTurnControlStyle,
  type HistoricalCampaignTurnControlStyle
} from "./campaign-generation-policy.js";

export function normalizeHistoricalDefaultTurnControlStyle(
  style: HistoricalCampaignTurnControlStyle | undefined
): CampaignTurnControlStyle {
  return style === "flexible_scene" ? "flexible_scene" : style === "action_only" ? "action_only" : "flexible_action";
}

/** How far each reading setting may go. The interfaces choose the steps in between. */
export const READER_PREFERENCE_LIMITS = Object.freeze({
  widthCh: { min: 20, max: 120 },
  fontSizePx: { min: 14, max: 28 },
  lineHeight: { min: 1.2, max: 2.2 },
  paragraphSpacingEm: { min: 0, max: 2 },
  pictureWidthPercent: { min: 20, max: 50 }
} as const);

const within = ({ min, max }: Readonly<{ min: number; max: number }>) => z.number().min(min).max(max);

/** Nexus only. In Web-Next the page is as wide as its text and pictures. */
export const readerAreaWidthSchema = z.enum(["standard", "wide", "full"]);
/** One ch is the width of a "0", which is wider than most letters. */
export const readerWidthChSchema = z.union([within(READER_PREFERENCE_LIMITS.widthCh).int(), z.literal("full")]);
export const readerFontSizePxSchema = within(READER_PREFERENCE_LIMITS.fontSizePx).int();
export const readerLineHeightSchema = within(READER_PREFERENCE_LIMITS.lineHeight);
export const readerFontFamilySchema = z.enum(["sans", "serif"]);
export const readerParagraphSpacingEmSchema = within(READER_PREFERENCE_LIMITS.paragraphSpacingEm);
/** The part of the page that pictures beside the text take. */
export const readerPictureWidthPercentSchema = within(READER_PREFERENCE_LIMITS.pictureWidthPercent).int();
/** "dark" is the default. Web-Next takes it for the colors of the app. */
export const readerThemeSchema = z.enum(["dark", "light", "sepia", "black"]);

export const readerPreferencesSchema = z.object({
  widthCh: readerWidthChSchema,
  areaWidth: readerAreaWidthSchema.default("standard"),
  fontSizePx: readerFontSizePxSchema,
  lineHeight: readerLineHeightSchema,
  theme: readerThemeSchema,
  fontFamily: readerFontFamilySchema.default("sans"),
  paragraphSpacingEm: readerParagraphSpacingEmSchema.default(1),
  pictureWidthPercent: readerPictureWidthPercentSchema.default(32)
}).strict();

export type ReaderPreferences = z.infer<typeof readerPreferencesSchema>;

export const DEFAULT_READER_PREFERENCES: Readonly<ReaderPreferences> = Object.freeze({
  widthCh: 72,
  areaWidth: "standard",
  fontSizePx: 18,
  lineHeight: 1.7,
  theme: "dark",
  fontFamily: "sans",
  paragraphSpacingEm: 1,
  pictureWidthPercent: 32
});

export function normalizeHistoricalReaderPreferences(value: unknown): ReaderPreferences {
  const preferences = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    areaWidth: readerAreaWidthSchema.catch(DEFAULT_READER_PREFERENCES.areaWidth).parse(preferences.areaWidth),
    widthCh: readerWidthChSchema.catch(DEFAULT_READER_PREFERENCES.widthCh).parse(preferences.widthCh),
    fontSizePx: readerFontSizePxSchema.catch(DEFAULT_READER_PREFERENCES.fontSizePx).parse(preferences.fontSizePx),
    lineHeight: readerLineHeightSchema.catch(DEFAULT_READER_PREFERENCES.lineHeight).parse(preferences.lineHeight),
    theme: readerThemeSchema.catch(DEFAULT_READER_PREFERENCES.theme).parse(preferences.theme),
    fontFamily: readerFontFamilySchema.catch(DEFAULT_READER_PREFERENCES.fontFamily).parse(preferences.fontFamily),
    paragraphSpacingEm: readerParagraphSpacingEmSchema.catch(DEFAULT_READER_PREFERENCES.paragraphSpacingEm).parse(preferences.paragraphSpacingEm),
    pictureWidthPercent: readerPictureWidthPercentSchema.catch(DEFAULT_READER_PREFERENCES.pictureWidthPercent).parse(preferences.pictureWidthPercent)
  };
}

export const userSettingsSchema = z.object({
  autoSubmitTurnChoices: z.boolean().default(true),
  continuousReading: z.boolean().default(false),
  defaultTurnControlStyle: campaignTurnControlStyleSchema.default("flexible_action"),
  readerPreferences: readerPreferencesSchema.default(DEFAULT_READER_PREFERENCES)
}).passthrough();

export const historicalUserSettingsSchema = z.object({
  autoSubmitTurnChoices: z.boolean().default(true),
  continuousReading: z.boolean().default(false),
  defaultTurnControlStyle: historicalCampaignTurnControlStyleSchema.optional(),
  readerPreferences: z.unknown().optional()
}).passthrough().transform((settings) => ({
  ...settings,
  defaultTurnControlStyle: normalizeHistoricalDefaultTurnControlStyle(settings.defaultTurnControlStyle),
  readerPreferences: normalizeHistoricalReaderPreferences(settings.readerPreferences)
}));

export const userProfileSchema = z.object({
  id: z.uuid(),
  systemKey: z.string().nullable().default(null),
  displayName: z.string(),
  settings: userSettingsSchema.default({
    autoSubmitTurnChoices: true,
    continuousReading: false,
    defaultTurnControlStyle: "flexible_action",
    readerPreferences: DEFAULT_READER_PREFERENCES
  })
});

/** A setting that the request leaves out keeps its saved value, so it gets no default here. */
const userSettingsUpdateSchema = z.object({
  autoSubmitTurnChoices: z.boolean().optional(),
  continuousReading: z.boolean().optional(),
  defaultTurnControlStyle: campaignTurnControlStyleSchema.optional(),
  readerPreferences: readerPreferencesSchema.optional()
}).passthrough();

export const userProfileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(120).optional(),
  settings: userSettingsUpdateSchema.optional()
}).refine(
  (value) => value.displayName !== undefined || value.settings !== undefined,
  "At least one profile field is required."
);

export type UserSettings = z.infer<typeof userSettingsSchema>;
export type UserProfile = z.infer<typeof userProfileSchema>;
export type UserProfileUpdate = z.infer<typeof userProfileUpdateSchema>;
