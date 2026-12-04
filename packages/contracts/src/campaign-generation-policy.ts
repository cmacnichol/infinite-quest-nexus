import { z } from "zod";

export const campaignTurnControlStyleSchema = z.enum([
  "action_only",
  "flexible_action",
  "flexible_scene"
]);

export const historicalCampaignTurnControlStyleSchema = z.enum([
  "action_only",
  "flexible_auto",
  "flexible_action",
  "flexible_scene"
]);

/** v1 jobs keep executing as frozen; v2 is the protocol new Story Direction jobs freeze. */
export const storyOnlyProtocolVersionSchema = z.enum(["story-only-v1", "story-only-v2"]);
export type StoryOnlyProtocolVersion = z.infer<typeof storyOnlyProtocolVersionSchema>;

/** The Story Direction protocol every new job freezes. */
export const CURRENT_STORY_ONLY_PROTOCOL_VERSION = "story-only-v2" as const;

/** The Story Direction protocols this build can execute. */
export const EXECUTABLE_STORY_ONLY_PROTOCOL_VERSIONS: readonly StoryOnlyProtocolVersion[] = ["story-only-v1", "story-only-v2"];

/** True when a parsed job snapshot was frozen under a Story Direction protocol this build reads but must not execute (the hook for a later v3). */
export function generationPolicyRequiresProtocolUpgrade(policy: { playMode: string; protocolVersion?: string | null }): boolean {
  return policy.playMode === "story_only"
    && !(EXECUTABLE_STORY_ONLY_PROTOCOL_VERSIONS as readonly (string | null | undefined)[]).includes(policy.protocolVersion);
}

/** True when trackers are inactive for this frozen policy: Storyteller frozen under v2 or later. */
export function storytellerTrackersInactive(policy: GenerationPolicySnapshot | null): boolean {
  return policy !== null && policy.playMode === "story_only" && policy.protocolVersion !== "story-only-v1";
}

export const storyOnlyPromptSnapshotSchema = z.object({
  systemSupplement: z.string(),
  systemSupplementHash: z.string(),
  choiceRepairSystem: z.string(),
  choiceRepairSystemHash: z.string()
}).strict();

export const generationPolicySnapshotSchema = z.discriminatedUnion("playMode", [
  z.object({
    version: z.literal(1),
    playMode: z.literal("legacy"),
    turnControlStyle: z.enum(["action_only", "flexible_action"])
  }).strict(),
  z.object({
    version: z.literal(1),
    playMode: z.literal("story_only"),
    turnControlStyle: z.literal("flexible_scene"),
    protocolVersion: storyOnlyProtocolVersionSchema,
    prompts: storyOnlyPromptSnapshotSchema
  }).strict()
]);

/**
 * The small, safe record retained with an accepted turn in a portable archive.
 * This intentionally does not include the runtime policy's prompt snapshots.
 */
export const portableAcceptedGenerationPolicyProvenanceSchema = z.union([
  z.null(),
  z.object({
    version: z.literal(1),
    playMode: z.literal("legacy"),
    turnControlStyle: z.enum(["action_only", "flexible_action"]),
    protocolVersion: z.null()
  }).strict(),
  z.object({
    version: z.literal(1),
    playMode: z.literal("story_only"),
    turnControlStyle: z.literal("flexible_scene"),
    protocolVersion: storyOnlyProtocolVersionSchema
  }).strict()
]);

/** Redacts an accepted runtime snapshot, or validates the retained imported record. */
export function portableAcceptedGenerationPolicyProvenance(
  runtimePolicy: unknown,
  retainedProvenance: unknown = null,
): PortableAcceptedGenerationPolicyProvenance {
  if (runtimePolicy === null || runtimePolicy === undefined) {
    return portableAcceptedGenerationPolicyProvenanceSchema.parse(retainedProvenance);
  }
  const policy = generationPolicySnapshotSchema.parse(runtimePolicy);
  return portableAcceptedGenerationPolicyProvenanceSchema.parse({
    version: policy.version,
    playMode: policy.playMode,
    turnControlStyle: policy.turnControlStyle,
    protocolVersion: policy.playMode === "story_only" ? policy.protocolVersion : null
  });
}

/**
 * Retain accepted metadata without carrying a runtime generation snapshot into
 * a branch, transfer, or archive. The portable provenance is the sole policy
 * representation allowed outside the source runtime.
 */
export function portableAcceptedTurnModelMetadata(
  metadata: Record<string, unknown>,
  runtimePolicy: unknown,
): Record<string, unknown> {
  const { generationPolicy: _runtimePolicyMetadata, ...portableMetadata } = metadata;
  return {
    ...portableMetadata,
    portableAcceptedGenerationPolicyProvenance: portableAcceptedGenerationPolicyProvenance(
      runtimePolicy,
      metadata.portableAcceptedGenerationPolicyProvenance ?? null,
    ),
  };
}

export type CampaignPlayMode = "legacy" | "story_only";
export type CampaignTurnControlStyle = z.infer<typeof campaignTurnControlStyleSchema>;
export type HistoricalCampaignTurnControlStyle = z.infer<typeof historicalCampaignTurnControlStyleSchema>;

/** Game and Storyteller are presentations of the turn-control styles: Storyteller is `flexible_scene`. */
export type PlayMode = "game" | "storyteller";

export function playModeOfTurnControlStyle(style: CampaignTurnControlStyle): PlayMode {
  return style === "flexible_scene" ? "storyteller" : "game";
}

export function changesPlayMode(from: CampaignTurnControlStyle, to: CampaignTurnControlStyle): boolean {
  return playModeOfTurnControlStyle(from) !== playModeOfTurnControlStyle(to);
}

/** Play Mode is fixed once the first turn is accepted. */
export function playModeLocked(activeTurnNumber: number): boolean {
  return activeTurnNumber > 0;
}
export type StoryOnlyPromptSnapshot = Readonly<z.infer<typeof storyOnlyPromptSnapshotSchema>>;
export type GenerationPolicySnapshot = Readonly<z.infer<typeof generationPolicySnapshotSchema>>;
export type PortableAcceptedGenerationPolicyProvenance = Readonly<z.infer<typeof portableAcceptedGenerationPolicyProvenanceSchema>>;
