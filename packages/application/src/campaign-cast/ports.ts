import type { ReviewCastDetail, ReviewCastDetailResult } from "@infinite-quest/contracts";
import type { CastScope, CastBoundary, CastSnapshot, CastBatch, CastBatchReceipt } from "./types.js";
import type { CreateCastCharacter, EditCastCharacter, CastWriteResult, CastDetail, CastDiscoveryStatus,
  CastCandidateList, CastCandidateQuery, ResolveCastCandidate, CastCandidateResolution } from "@infinite-quest/contracts";

/** What Flesh out may read about one character. `starting` is the effective profile of the Starting Character, and null for anyone else. */
export type CastFleshOutContext = { character: import("@infinite-quest/contracts").CastCharacter; boundary: CastBoundary; castRevision: number;
  evidence: import("@infinite-quest/contracts").CastDraftPreviewResponse["evidence"]; observedPaths: string[];
  starting: { name: string; profile: import("@infinite-quest/contracts").CharacterProfile; legacyCharacterText: string; revision: number } | null;
  /** Whom "you" names. A world speaks to the Starting Character, and a scene to the character who led its turn. */
  you: { world: string | null; latestScene: string | null };
  textProviderProfileId: string | null; worldContent: unknown; storyStyle: string; latestScene: string };

/** What scene suggestions may read. `knownNames` holds every name in the campaign and its world, also of ignored and removed characters. */
export type CastSceneContext = { boundary: CastBoundary; castRevision: number; knownNames: string[]; nonCharacterRules: string[]; location: string;
  textProviderProfileId: string | null; worldContent: unknown; storyStyle: string; latestScene: string };

export interface CampaignCastWritePort {
  previewObservationDecision?(scope: CastScope, characterId: string, observationId: string, request: import("@infinite-quest/contracts").ObservationDecisionRequest): Promise<import("@infinite-quest/contracts").ObservationDecisionPreview>;
  applyObservationDecision?(scope: CastScope, characterId: string, observationId: string, request: import("@infinite-quest/contracts").ObservationDecisionRequest): Promise<import("@infinite-quest/contracts").ObservationDecisionResult>;
  promotionPreview?(scope: CastScope, id: string, worldId: string): Promise<import("@infinite-quest/contracts").CastPromotionPreview>;
  promote?(scope: CastScope, id: string, request: import("@infinite-quest/contracts").CastPromote): Promise<import("@infinite-quest/contracts").CastPromoteResult>;
  unmergePreview?(scope: CastScope, targetId: string, mergeEventId: string): Promise<import("@infinite-quest/contracts").CastUnmergePreview>;
  mergePreview?(scope: CastScope, targetId: string, sourceId: string): Promise<import("@infinite-quest/contracts").CastMergePreview>;
  merge?(scope: CastScope, targetId: string, request: import("@infinite-quest/contracts").CastMergeRequest): Promise<CastWriteResult>;
  unmerge?(scope: CastScope, targetId: string, request: import("@infinite-quest/contracts").CastUnmergeRequest): Promise<CastWriteResult>;
  changeRemoval?(scope: CastScope, id: string, action: "remove" | "restore", request: import("@infinite-quest/contracts").CastLifecycleChange): Promise<CastWriteResult>;
  /** `expectedCharacterRevision` is absent for Flesh out: the cast revision already covers the character. */
  draftPreviewContext?(scope: CastScope, id: string, input: { expectedCastRevision: number; expectedBoundary: CastBoundary; expectedCharacterRevision?: number | undefined }): Promise<CastFleshOutContext>;
  sceneContext(scope: CastScope, input: { expectedCastRevision: number; expectedBoundary: CastBoundary }): Promise<CastSceneContext>;
  createSceneCharacter(scope: CastScope, request: import("@infinite-quest/contracts").CreateSceneCharacter): Promise<CastWriteResult>;
  worldChoices?(scope: CastScope): Promise<import("@infinite-quest/contracts").CastWorldChoices>;
  fromWorldPreview?(scope: CastScope, input: import("@infinite-quest/contracts").CastFromWorldPreviewQuery): Promise<import("@infinite-quest/contracts").CastFromWorldPreview>;
  fromWorld?(scope: CastScope, input: import("@infinite-quest/contracts").CastFromWorld): Promise<CastWriteResult>;
  editAuthoredProfile?(scope: CastScope, id: string, input: import("@infinite-quest/contracts").EditAuthoredCastProfile): Promise<CastWriteResult>;
  pointOfViewSelection?(scope: CastScope): Promise<import("@infinite-quest/contracts").PointOfViewSelection>;
  workspaceRead?(scope: CastScope, statusOnly?: boolean): Promise<{ snapshot: CastSnapshot; reviewIds: string[]; conflictIds: string[]; attentionCounts?: Record<string, { review: number; conflict: number }>; status: import("@infinite-quest/contracts").CharactersWorkspaceStatus }>;
  detachAttachment(scope: CastScope, characterId: string, eventId: string, request: import("@infinite-quest/contracts").DetachCastAttachment): Promise<import("@infinite-quest/contracts").DetachCastAttachmentResult>;
  editStartingProfile?(scope: CastScope, characterId: string, request: import("@infinite-quest/contracts").EditStartingProfile): Promise<import("@infinite-quest/contracts").EditStartingProfileResult>;
  forgetAlias(scope: CastScope, characterId: string, request: import("@infinite-quest/contracts").ForgetCastAlias): Promise<CastWriteResult>;
  readNonCharacterRules(scope: CastScope): Promise<import("@infinite-quest/contracts").NonCharacterRuleList>;
  addNonCharacterRule(scope: CastScope, request: import("@infinite-quest/contracts").NonCharacterRuleRequest): Promise<import("@infinite-quest/contracts").NonCharacterRuleList>;
  removeNonCharacterRule(scope: CastScope, request: import("@infinite-quest/contracts").NonCharacterRuleRequest): Promise<import("@infinite-quest/contracts").NonCharacterRuleList>;
  resolveDetail?(scope: CastScope, id: string, request: ReviewCastDetail): Promise<ReviewCastDetailResult>;
  reviewDecision(scope: CastScope, id: string, request: import("@infinite-quest/contracts").ReviewDecisionRequest): Promise<import("@infinite-quest/contracts").ReviewDecisionResult>;
  dismissedReview(scope: CastScope, query: { cursor?: string; limit?: number }): Promise<import("@infinite-quest/contracts").DismissedReviewPage>;
  candidates(scope: CastScope, query: Partial<CastCandidateQuery>): Promise<CastCandidateList>;
  resolveCandidate(scope: CastScope, id: string, request: ResolveCastCandidate): Promise<CastCandidateResolution>;
  discoveryStatus(scope: CastScope): Promise<CastDiscoveryStatus>;
  create(scope: CastScope, request: CreateCastCharacter): Promise<CastWriteResult>;
  edit(scope: CastScope, id: string, request: EditCastCharacter): Promise<CastWriteResult>;
  current(scope: CastScope): Promise<CastSnapshot>;
  detail(scope: CastScope, id: string): Promise<CastDetail>;
  /** The finished automatic run of one character, or null. */
  fleshOutReview(scope: CastScope, id: string): Promise<import("@infinite-quest/contracts").FleshOutReviewItem | null>;
  setAutomation(scope: CastScope, id: string, request: import("@infinite-quest/contracts").CastAutomationRequest): Promise<CastWriteResult>;
  resolveFleshOut(scope: CastScope, jobId: string, request: import("@infinite-quest/contracts").ResolveFleshOut): Promise<CastWriteResult>;
  matches(scope: CastScope, query: Partial<import("@infinite-quest/contracts").CastMatchQuery>): Promise<import("@infinite-quest/contracts").CastMatchPage>;
}

export class CampaignCastError extends Error {
  /** Text a player can act on, where the code alone does not say enough. */
  readonly explanation: string | undefined = undefined;
  constructor(readonly code: "cast_lifecycle_disabled" | "cast_character_removed" | "cast_character_merged" | "cast_not_found" | "cast_revision_conflict" | "cast_promotion_conflict" | "cast_generation_active"
    | "cast_idempotency_conflict" | "cast_invalid_request" | "cast_editing_disabled" | "cast_starting_character_fixed" | "cast_not_starting_character"
    | "cast_merge_invalid" | "cast_not_seeded" | "cast_invalid_field_class" | "cast_fixed_field_override" | "cast_world_character_unavailable"
    | "cast_presets_disabled" | "cast_world_preview_changed" | "cast_discovery_disabled" | "cast_discovery_admission_required" | "cast_discovery_unavailable" | "cast_model_unverified" | "cast_draft_evidence_changed" | "cast_non_character_known_name"
    | "campaign_tracking_off" | keyof typeof import("@infinite-quest/contracts").castPhotoErrorMessages, readonly fields: { path: string; code: string }[] = []) {
    super(code.replaceAll("_", " "));
  }
}

export interface CampaignCastReadPort {
  loadSnapshot(scope: CastScope, boundary: CastBoundary): Promise<CastSnapshot>;
}

/** Internal foundation port. Callers must not expose writes before phase 02 gates. */
export interface CampaignCastRepositoryPort extends CampaignCastReadPort {
  initialize(scope: CastScope): Promise<CastSnapshot>;
  applyBatch(scope: CastScope, batch: CastBatch): Promise<CastBatchReceipt>;
  rebuild(scope: CastScope): Promise<CastSnapshot>;
}
