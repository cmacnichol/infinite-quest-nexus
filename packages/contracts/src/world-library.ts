import { z } from "zod";
import { characterMatchingSettingSchema, characterTrackingProviderChoiceSchema, characterTrackingSettingSchema } from "./campaign-character-settings.js";
import { campaignTurnControlStyleSchema } from "./campaign-generation-policy.js";
import { auxiliaryModelChoiceSchema } from "./provider-roles.js";
import {
  DEFAULT_STORY_CONTEXT_BUDGET_TOKENS,
  DEFAULT_STORY_LENGTH_PROFILE,
  storyContextBudgetTokensSchema,
  storyLengthProfileSchema
} from "./story-settings.js";
import { apiTimestampSchema } from "./http.js";
import {
  sourceDocumentIdSchema,
  sourceDocumentSchema,
  sourceFactSchema,
  sourceCharacterIdentityGroupSchema,
  utf8ByteLength
} from "./source-authoring.js";

const coerceToString = (val: unknown): string => {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
};

const title = z.preprocess((v) => (typeof v === "string" ? v : coerceToString(v)), z.string().trim().min(1).max(200));
const shortText = z.preprocess(coerceToString, z.string().max(2000).default(""));
const longText = z.preprocess(coerceToString, z.string().max(200_000).default(""));
export const MAX_WORLD_CHARACTER_ID_LENGTH = 200;
const characterId = z.string().trim().min(1).max(MAX_WORLD_CHARACTER_ID_LENGTH);

export const WORLD_CONTENT_SCHEMA_VERSION = 6;
export const MAX_PLAYABLE_CHARACTERS = 1000;
export const MAX_CHARACTER_MECHANICS_ITEMS = 10_000;
/** Fits the current portable JSON-entry allowance while bounding reviewed evidence fan-out. */
export const MAX_WORLD_SOURCE_MATERIAL_BYTES = 4 * 1024 * 1024;

const profileText = z.preprocess(coerceToString, z.string().trim().max(20_000).default(""));
const profileShortText = z.preprocess(coerceToString, z.string().trim().max(2_000).default(""));

export const characterProfileSchema = z.object({
  identity: z.object({
    aliases: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
    pronouns: profileShortText
  }).passthrough().default({ aliases: [], pronouns: "" }),
  story: z.object({
    role: profileText,
    background: profileText,
    personality: profileText,
    motivations: profileText,
    goals: profileText,
    fearsAndConflicts: profileText,
    keyRelationships: profileText,
    narrativeHooks: profileText,
    voiceAndMannerisms: profileText,
    otherGuidance: profileText
  }).passthrough().default({
    role: "", background: "", personality: "", motivations: "", goals: "",
    fearsAndConflicts: "", keyRelationships: "", narrativeHooks: "",
    voiceAndMannerisms: "", otherGuidance: ""
  }),
  appearance: z.object({
    ancestryOrSpecies: profileShortText,
    apparentAge: profileShortText,
    genderPresentation: profileShortText,
    build: profileShortText,
    skinOrComplexion: profileShortText,
    face: profileText,
    eyes: profileShortText,
    hair: profileText,
    distinguishingFeatures: z.array(z.string().trim().min(1).max(2_000)).max(50).default([]),
    clothing: profileText,
    equipmentAndAccessories: profileText,
    otherVisualDetails: profileText
  }).passthrough().default({
    ancestryOrSpecies: "", apparentAge: "", genderPresentation: "", build: "",
    skinOrComplexion: "", face: "", eyes: "", hair: "", distinguishingFeatures: [],
    clothing: "", equipmentAndAccessories: "", otherVisualDetails: ""
  }),
  unclassifiedNotes: longText
}).passthrough();

export const playableCharacterSchema = z.object({
  id: characterId,
  name: z.string().trim().min(1).max(200),
  characterText: longText,
  profile: characterProfileSchema.optional(),
  campaignUse: z.enum(["playable", "supporting", "both"]).default("playable"),
  startingCastDefault: z.boolean().default(true),
  alwaysInContext: z.boolean().default(false),
  /** Roster flag "Available as point of view". Absent means `campaignUse !== "supporting"` (ADR 0049). */
  pointOfViewEligible: z.boolean().optional(),
  /** Reference photo asset (read-only in R0; frozen per world version). */
  photoAssetId: z.string().uuid().nullable().optional(),
  rpgStats: z.array(z.unknown()).max(MAX_CHARACTER_MECHANICS_ITEMS).default([]),
  defaultTriggers: z.array(z.unknown()).max(MAX_CHARACTER_MECHANICS_ITEMS).default([]),
  source: z.record(z.string(), z.unknown()).default({})
}).passthrough();

/** What the importers write as a character's `source.type`. */
const IMPORTED_CHARACTER_SOURCES: ReadonlySet<unknown> = new Set(["infinite-worlds-json", "portable-campaign-import", "story-source"]);

/** Whether an import created this world character. The mark stays when the character is edited or generated again. */
export function isImportedWorldCharacter(entry: Partial<Pick<PlayableCharacter, "source">>): boolean {
  return IMPORTED_CHARACTER_SOURCES.has(entry.source?.type);
}

/** Whether a world roster entry is a Point-of-View Candidate: the stored flag, else derived from Character use. */
export function worldPointOfViewEligible(entry: Partial<Pick<PlayableCharacter, "pointOfViewEligible" | "campaignUse">>): boolean {
  return entry.pointOfViewEligible ?? entry.campaignUse !== "supporting";
}

export const worldOverviewSchema = z.object({
  title,
  genre: shortText,
  tone: shortText,
  premise: longText,
  backgroundStory: longText,
  firstAction: longText,
  rules: longText
}).passthrough();

/** Portable, reviewed source evidence. It excludes jobs, provider payloads, and owner authority. */
export const worldSourceMaterialSchema = z.object({
  version: z.literal(1),
  documents: z.array(sourceDocumentSchema).length(1),
  boundary: z.object({
    sourceId: sourceDocumentIdSchema,
    paragraphId: sourceDocumentIdSchema
  }).strict(),
  acceptedFacts: z.array(sourceFactSchema).max(50_000),
  fieldEvidence: z.array(z.object({
    path: z.string().trim().min(1).max(500),
    factIds: z.array(sourceDocumentIdSchema).min(1).max(200)
  }).strict()).max(50_000),
  /** Required when character evidence needs the reviewed, non-name-based identity decision. */
  characterIdentityGroups: z.array(sourceCharacterIdentityGroupSchema).max(50_000).optional()
}).strict().superRefine((value, context) => {
  if (utf8ByteLength(JSON.stringify(value)) > MAX_WORLD_SOURCE_MATERIAL_BYTES) {
    context.addIssue({
      code: "too_big",
      maximum: MAX_WORLD_SOURCE_MATERIAL_BYTES,
      inclusive: true,
      origin: "string",
      message: "Source material exceeds the portable world appendix byte limit."
    });
  }
});

export const worldContentSchema = z.object({
  schemaVersion: z.number().int().positive().default(WORLD_CONTENT_SCHEMA_VERSION),
  world: worldOverviewSchema,
  playableCharacters: z.array(playableCharacterSchema).max(MAX_PLAYABLE_CHARACTERS).default([]),
  entities: z.array(z.unknown()).max(20_000).default([]),
  relationships: z.array(z.unknown()).max(50_000).default([]),
  rpgStats: z.array(z.unknown()).max(MAX_CHARACTER_MECHANICS_ITEMS).default([]),
  defaultTriggers: z.array(z.unknown()).max(MAX_CHARACTER_MECHANICS_ITEMS).default([]),
  eventTriggers: z.array(z.unknown()).max(10_000).default([]),
  assets: z.array(z.unknown()).max(10_000).default([]),
  defaults: z.record(z.string(), z.unknown()).default({}),
  sourceMaterial: worldSourceMaterialSchema.optional()
}).passthrough();

/** Require each entity-to-roster link to resolve within this draft or immutable version. */
export function validateWorldCharacterLinks<T extends { playableCharacters: readonly { id: string }[]; entities: readonly unknown[] }>(content: T): T {
  const ids = new Set(content.playableCharacters.map((character) => character.id));
  for (const entity of content.entities) {
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) continue;
    const link = (entity as Record<string, unknown>).linkedCharacterId;
    if (link !== undefined && (typeof link !== "string" || !ids.has(link))) {
      throw new Error("Entity linkedCharacterId must reference a character in this world.");
    }
  }
  return content;
}

export type WorldContent = z.infer<typeof worldContentSchema>;
export type WorldSourceMaterial = z.infer<typeof worldSourceMaterialSchema>;

/**
 * Produces the canonical stored representation for new and updated world content.
 * Older positive schema versions remain readable through worldContentSchema, while
 * every write path can converge on the current representation without discarding
 * passthrough lore fields that this application does not yet understand.
 */
export function canonicalizeWorldContent(content: unknown): WorldContent {
  const parsed = worldContentSchema.parse(content);
  const world = { ...parsed.world };
  delete world.character;
  return {
    ...parsed,
    schemaVersion: WORLD_CONTENT_SCHEMA_VERSION,
    world
  };
}

export const worldCreateSchema = z.object({
  title,
  content: worldContentSchema.optional()
});

export const worldGenerationPreviewRequestSchema = z.object({
  title: z.string().trim().max(200).default(""),
  prompt: z.string().trim().min(1).max(20_000),
  progressKey: z.string().trim().max(512).optional()
}).strict();

export const worldDraftUpdateSchema = z.object({
  expectedRevision: z.coerce.number().int().positive(),
  title: title.optional(),
  content: worldContentSchema
});

export const worldPublishSchema = z.object({
  expectedRevision: z.coerce.number().int().positive(),
  releaseNotes: z.string().trim().max(10_000).default("")
});

export const playableCharacterGenerationRequestSchema = z.object({
  expectedRevision: z.coerce.number().int().positive(),
  prompt: z.string().trim().min(1).max(20_000),
  characterId: characterId.optional()
}).strict();

export const characterProfileEditSourceSchema = z.enum(["manual", "ai_organized", "imported"]);

export const campaignCharacterProfileSchema = z.object({
  name: z.string().trim().min(1).max(200),
  profile: characterProfileSchema
}).strict();

export const campaignCharacterProfileUpdateSchema = campaignCharacterProfileSchema.extend({
  expectedRevision: z.coerce.number().int().min(0),
  editSource: characterProfileEditSourceSchema.default("manual"),
  organizerProtocolVersion: z.string().trim().min(1).max(100).optional()
}).strict();

export const characterProfileOrganizationRequestSchema = z.object({
  expectedRevision: z.coerce.number().int().min(0),
  character: playableCharacterSchema
}).strict();

export const characterProfileEvidenceSchema = z.object({
  path: z.string().trim().min(1).max(300),
  source: z.string().trim().min(1).max(100),
  quote: z.string().trim().min(1).max(4_000)
}).strict();

export const characterProfileOrganizationResultSchema = z.object({
  candidate: characterProfileSchema,
  evidence: z.array(characterProfileEvidenceSchema).max(500),
  unassignedText: z.array(z.string().max(20_000)).max(100),
  conflicts: z.array(z.string().max(4_000)).max(100),
  warnings: z.array(z.string().max(4_000)).max(100),
  protocolVersion: z.string().trim().min(1).max(100)
}).strict();

export function worldCharacterNames(content: WorldContent, excludeCharacterId?: string): string[] {
  const names = content.playableCharacters.filter((character) => character.id !== excludeCharacterId).map((character) => character.name);
  for (const value of content.entities) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entity = value as Record<string, unknown>;
    if (!["character", "person", "npc"].includes(String(entity.kind ?? entity.type ?? entity.category ?? "").trim().toLowerCase())) continue;
    const name = entity.name ?? entity.title ?? entity.label;
    if (typeof name === "string" && name.trim()) names.push(name.trim());
  }
  return names;
}

export const castSuggestionSeedSchema = z.object({ name: z.string().trim().min(1).max(200), role: z.string().trim().min(1).max(2000), concept: z.string().trim().min(1).max(1000) }).strict();
export const castSuggestionPreviewRequestSchema = z.object({ content: worldContentSchema, direction: z.string().trim().max(10000).optional(), count: z.number().int().min(3).max(8) }).strict();
export const castSuggestionPreviewResponseSchema = z.object({ seeds: z.array(castSuggestionSeedSchema.extend({ seedId: z.uuid() })).max(8) }).strict();

export const playableCharacterGenerationPreviewRequestSchema = z.object({
  content: worldContentSchema,
  prompt: z.string().trim().min(1).max(20_000),
  seed: castSuggestionSeedSchema.optional(),
  campaignUse: z.literal("supporting").optional(),
  characterId: characterId.optional(),
  /** Builds the complete character from what an import stored for the selected one. */
  completeImport: z.literal(true).optional(),
  progressKey: z.string().trim().min(1).max(512).optional()
}).strict().refine((request) => !request.completeImport || (request.characterId !== undefined && !request.seed && !request.campaignUse), {
  path: ["completeImport"], message: "Completing an import needs a selected character, without a seed or character use."
});

export const playableCharacterGenerationPreviewResponseSchema = z.object({
  character: playableCharacterSchema
}).strict();

export const worldForkSchema = z.object({
  title,
  sourceWorldVersionId: z.uuid().optional()
});

export const worldStatusUpdateSchema = z.object({
  title: title.optional(),
  status: z.enum(["draft", "active", "archived"]).optional()
}).refine((value) => value.title !== undefined || value.status !== undefined, "At least one field is required.");

export const portableWorldSchema = z.object({
  format: z.literal("infinite-quest-world"),
  formatVersion: z.literal(1),
  title,
  content: worldContentSchema
});

export const worldImportRequestSchema = z.object({
  sourceName: z.string().trim().max(512).default("world.json"),
  worldExport: portableWorldSchema
});

export const campaignCreateSchema = z.object({
  worldVersionId: z.uuid(),
  title,
  selectedCharacterId: characterId.optional(),
  startingCast: z.array(z.object({ characterId, alwaysInContext: z.boolean().default(false) }).strict()).max(30).optional(),
  storyLengthProfile: storyLengthProfileSchema.default(DEFAULT_STORY_LENGTH_PROFILE),
  storyContextBudgetTokens: storyContextBudgetTokensSchema.default(DEFAULT_STORY_CONTEXT_BUDGET_TOKENS),
  turnControlStyle: campaignTurnControlStyleSchema.default("flexible_action"),
  characterTracking: characterTrackingSettingSchema.optional(),
  characterMatching: characterMatchingSettingSchema.optional()
});

export const campaignUpdateSchema = z.object({
  title: title.optional(),
  status: z.enum(["active", "archived"]).optional(),
  textProviderProfileId: z.uuid().nullable().optional(),
  imageProviderProfileId: z.uuid().nullable().optional(),
  /** Only an older client sends this one. Null is its choice of the story text provider, so it is stored as `story`. */
  characterTrackingProviderProfileId: z.uuid().nullable().optional(),
  characterTrackingProviderChoice: characterTrackingProviderChoiceSchema.optional(),
  auxiliaryModelChoice: auxiliaryModelChoiceSchema.optional(),
  storyLengthProfile: storyLengthProfileSchema.optional(),
  storyContextBudgetTokens: storyContextBudgetTokensSchema.optional(),
  turnControlStyle: campaignTurnControlStyleSchema.optional(),
  characterTracking: characterTrackingSettingSchema.optional(),
  characterMatching: characterMatchingSettingSchema.optional(),
  autoFleshOutNewCharacters: z.boolean().optional(),
  autoPhotoNewCharacters: z.boolean().optional(),
  expectedTurnControlStyle: campaignTurnControlStyleSchema.optional(),
  expectedActiveTurnNumber: z.coerce.number().int().min(0).optional(),
  expectedStateRevision: z.coerce.number().int().min(0).optional()
}).refine((value) => (
  value.title !== undefined ||
  value.status !== undefined ||
  value.textProviderProfileId !== undefined ||
  value.imageProviderProfileId !== undefined ||
  value.characterTrackingProviderProfileId !== undefined ||
  value.characterTrackingProviderChoice !== undefined ||
  value.auxiliaryModelChoice !== undefined ||
  value.storyLengthProfile !== undefined ||
  value.storyContextBudgetTokens !== undefined ||
  value.turnControlStyle !== undefined ||
  value.characterTracking !== undefined ||
  value.characterMatching !== undefined ||
  value.autoFleshOutNewCharacters !== undefined ||
  value.autoPhotoNewCharacters !== undefined
), "At least one field is required.").refine((value) => (
  value.characterTrackingProviderProfileId === undefined || value.characterTrackingProviderChoice === undefined
), { path: ["characterTrackingProviderChoice"], message: "Send the tracking provider in one field only." });

export const campaignWorldMigrationSchema = z.object({
  worldVersionId: z.uuid(),
  note: z.string().trim().max(10_000).default("")
});

export const resourceDeleteSchema = z.object({
  confirmation: z.literal("DELETE"),
  expectedTitle: title
});

export const worldVersionDeleteSchema = z.object({
  confirmation: z.literal("DELETE"),
  expectedVersionNumber: z.coerce.number().int().positive()
});

const worldSummaryPreviewSchema = z.object({
  title: z.string(),
  genre: z.string(),
  tone: z.string(),
  premise: z.string(),
  backgroundStory: z.string(),
  firstAction: z.string(),
  rules: z.string().optional()
}).passthrough();

export const worldSummarySchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1),
  status: z.enum(["draft", "active", "archived"]),
  imageUrl: z.string(),
  forkedFromWorldId: z.uuid().nullable(),
  forkedFromWorldVersionId: z.uuid().nullable(),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema,
  draftRevision: z.number().int().positive().nullable(),
  draftUpdatedAt: apiTimestampSchema.nullable(),
  draftPreview: worldSummaryPreviewSchema.nullable(),
  latestVersionId: z.uuid().nullable(),
  latestVersionNumber: z.number().int().positive().nullable(),
  latestPublishedAt: apiTimestampSchema.nullable(),
  latestPreview: worldSummaryPreviewSchema.nullable(),
  campaignCount: z.number().int().min(0)
});

export const worldListResponseSchema = z.object({
  worlds: z.array(worldSummarySchema)
});

export type PlayableCharacter = z.infer<typeof playableCharacterSchema>;
export type CharacterProfile = z.infer<typeof characterProfileSchema>;
export type CampaignCharacterProfile = z.infer<typeof campaignCharacterProfileSchema>;
export type CampaignCharacterProfileUpdate = z.infer<typeof campaignCharacterProfileUpdateSchema>;
export type CharacterProfileOrganizationRequest = z.infer<typeof characterProfileOrganizationRequestSchema>;
export type CharacterProfileOrganizationResult = z.infer<typeof characterProfileOrganizationResultSchema>;
export type WorldCreateRequest = z.infer<typeof worldCreateSchema>;
export type WorldGenerationPreviewRequest = z.infer<typeof worldGenerationPreviewRequestSchema>;
export type WorldDraftUpdateRequest = z.infer<typeof worldDraftUpdateSchema>;
export type WorldPublishRequest = z.infer<typeof worldPublishSchema>;
export type PlayableCharacterGenerationRequest = z.infer<typeof playableCharacterGenerationRequestSchema>;
export type PlayableCharacterGenerationPreviewRequest = z.infer<typeof playableCharacterGenerationPreviewRequestSchema>;
export type PlayableCharacterGenerationPreviewResponse = z.infer<typeof playableCharacterGenerationPreviewResponseSchema>;
export type WorldForkRequest = z.infer<typeof worldForkSchema>;
export type WorldStatusUpdateRequest = z.infer<typeof worldStatusUpdateSchema>;
export type WorldImportRequest = z.infer<typeof worldImportRequestSchema>;
export type CampaignCreateRequest = z.infer<typeof campaignCreateSchema>;
export type CampaignUpdateRequest = z.infer<typeof campaignUpdateSchema>;
export type CampaignWorldMigrationRequest = z.infer<typeof campaignWorldMigrationSchema>;
export type ResourceDeleteRequest = z.infer<typeof resourceDeleteSchema>;
export type WorldVersionDeleteRequest = z.infer<typeof worldVersionDeleteSchema>;
export type WorldSummary = z.infer<typeof worldSummarySchema>;
export type WorldListResponse = z.infer<typeof worldListResponseSchema>;

export type CastSuggestionPreviewRequest = z.infer<typeof castSuggestionPreviewRequestSchema>;
export type CastSuggestionPreviewResponse = z.infer<typeof castSuggestionPreviewResponseSchema>;
