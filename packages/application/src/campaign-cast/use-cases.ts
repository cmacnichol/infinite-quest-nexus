import { editStartingProfileResultSchema, editStartingProfileSchema, type EditStartingProfile } from "@infinite-quest/contracts";
import { observationDecisionRequestSchema, observationDecisionPreviewSchema, observationDecisionResultSchema, type ObservationDecisionRequest } from "@infinite-quest/contracts";
import { reviewDecisionRequestSchema, reviewDecisionResultSchema, dismissedReviewQuerySchema, dismissedReviewPageSchema, type ReviewDecisionRequest } from "@infinite-quest/contracts";
import { castPromotionPreviewSchema, castPromoteSchema, castPromoteResultSchema, type CastPromote } from "@infinite-quest/contracts";
import { castMergePreviewSchema, castMergeRequestSchema, castUnmergePreviewSchema, castUnmergeRequestSchema, type CastMergeRequest, type CastUnmergeRequest } from "@infinite-quest/contracts";
import { castWorldChoicesSchema, castFromWorldPreviewQuerySchema, castFromWorldPreviewSchema, castFromWorldSchema, editAuthoredCastProfileSchema,
  type CastFromWorld, type CastFromWorldPreviewQuery, type EditAuthoredCastProfile } from "@infinite-quest/contracts";
import { reviewCastDetailSchema, reviewCastDetailResultSchema, type ReviewCastDetail } from "@infinite-quest/contracts";
import { detachCastAttachmentSchema, detachCastAttachmentResultSchema, forgetCastAliasSchema, type DetachCastAttachment, type ForgetCastAlias } from "@infinite-quest/contracts";
import { castMatchPageSchema, castMatchQuerySchema, type CastMatchQuery } from "@infinite-quest/contracts";
import { nonCharacterRuleListSchema, nonCharacterRuleRequestSchema, type NonCharacterRuleRequest } from "@infinite-quest/contracts";
import { castRosterCharacterSchema, castScopeSchema, castListQuerySchema, createCastCharacterSchema, editCastCharacterSchema,
  castWriteResultSchema, castDetailSchema, type CastScope, type CastListQuery,
  type CreateCastCharacter, type EditCastCharacter } from "@infinite-quest/contracts";
import { CampaignCastError, type CampaignCastWritePort } from "./ports.js";
import type { CastBackfillApplication } from "./backfill.js";
import { campaignTrackingDefaultSchema, castDiscoveryStatusSchema, castCandidateQuerySchema, castCandidateListSchema, resolveCastCandidateSchema,
  castCandidateResolutionSchema, retryCastDiscoverySchema, castDiscoveryRetryResultSchema, type RetryCastDiscovery,
  castDiscoveryDismissResultSchema, type CastDiscoveryDismissResult,
  type CastDiscoveryRetryResult, type CastCandidateQuery, type ResolveCastCandidate } from "@infinite-quest/contracts";

export function createCampaignCastApplication(repository: CampaignCastWritePort,
  discovery?: { retryFailed(scope: CastScope, id: string, request: RetryCastDiscovery): Promise<CastDiscoveryRetryResult>;
    dismissFailed?(scope: CastScope): Promise<CastDiscoveryDismissResult>;
    trackingDefault?(scope: CastScope, modelCheck?: "recheck"): Promise<import("@infinite-quest/contracts").CampaignTrackingDefault> },
  scans?: CastBackfillApplication,
  fleshOut?: { preview(scope: CastScope, id: string, request: import("@infinite-quest/contracts").FleshOutPreviewRequest): Promise<import("@infinite-quest/contracts").FleshOutPreviewResponse>;
    draftPreview(scope: CastScope, id: string, request: import("@infinite-quest/contracts").CastDraftPreviewRequest): Promise<import("@infinite-quest/contracts").CastDraftPreviewResponse>;
    sceneSuggestions(scope: CastScope, request: import("@infinite-quest/contracts").SceneSuggestionsRequest): Promise<import("@infinite-quest/contracts").SceneSuggestionsResponse> }) {
  return {
    async previewObservationDecision(scope: CastScope, characterId: string, observationId: string, request: ObservationDecisionRequest) {
      if (!repository.previewObservationDecision) throw new CampaignCastError("cast_editing_disabled");
      return observationDecisionPreviewSchema.parse(await repository.previewObservationDecision(castScopeSchema.parse(scope), characterId, observationId, observationDecisionRequestSchema.parse(request)));
    },
    async applyObservationDecision(scope: CastScope, characterId: string, observationId: string, request: ObservationDecisionRequest) {
      if (!repository.applyObservationDecision) throw new CampaignCastError("cast_editing_disabled");
      return observationDecisionResultSchema.parse(await repository.applyObservationDecision(castScopeSchema.parse(scope), characterId, observationId, observationDecisionRequestSchema.parse(request)));
    },
    async promotionPreview(scope: CastScope, id: string, worldId: string) {
      if (!repository.promotionPreview) throw new CampaignCastError("cast_lifecycle_disabled");
      return castPromotionPreviewSchema.parse(await repository.promotionPreview(castScopeSchema.parse(scope), id, worldId));
    },
    async promote(scope: CastScope, id: string, request: CastPromote) {
      if (!repository.promote) throw new CampaignCastError("cast_lifecycle_disabled");
      return castPromoteResultSchema.parse(await repository.promote(castScopeSchema.parse(scope), id, castPromoteSchema.parse(request)));
    },
    async unmergePreview(scope: CastScope, targetId: string, mergeEventId: string) {
      if (!repository.unmergePreview) throw new CampaignCastError("cast_lifecycle_disabled");
      return castUnmergePreviewSchema.parse(await repository.unmergePreview(castScopeSchema.parse(scope), targetId, mergeEventId));
    },
    async mergePreview(scope: CastScope, targetId: string, sourceId: string) {
      if (!repository.mergePreview) throw new CampaignCastError("cast_lifecycle_disabled");
      return castMergePreviewSchema.parse(await repository.mergePreview(castScopeSchema.parse(scope), targetId, sourceId));
    },
    async merge(scope: CastScope, targetId: string, request: CastMergeRequest) {
      if (!repository.merge) throw new CampaignCastError("cast_lifecycle_disabled");
      return castWriteResultSchema.parse(await repository.merge(castScopeSchema.parse(scope), targetId, castMergeRequestSchema.parse(request)));
    },
    async unmerge(scope: CastScope, targetId: string, request: CastUnmergeRequest) {
      if (!repository.unmerge) throw new CampaignCastError("cast_lifecycle_disabled");
      return castWriteResultSchema.parse(await repository.unmerge(castScopeSchema.parse(scope), targetId, castUnmergeRequestSchema.parse(request)));
    },
    async changeRemoval(scope: CastScope, id: string, action: "remove" | "restore", input: unknown) {
      if (!repository.changeRemoval) throw new CampaignCastError("cast_lifecycle_disabled");
      const { castLifecycleChangeSchema } = await import("@infinite-quest/contracts");
      return castWriteResultSchema.parse(await repository.changeRemoval(castScopeSchema.parse(scope), id, action, castLifecycleChangeSchema.parse(input)));
    },
    async draftPreview(scope: CastScope, id: string, request: import("@infinite-quest/contracts").CastDraftPreviewRequest) {
      const { castDraftPreviewRequestSchema, castDraftPreviewResponseSchema } = await import("@infinite-quest/contracts");
      if (!fleshOut) throw new CampaignCastError("cast_discovery_unavailable");
      return castDraftPreviewResponseSchema.parse(await fleshOut.draftPreview(castScopeSchema.parse(scope), id, castDraftPreviewRequestSchema.parse(request)));
    },
    async fleshOutPreview(scope: CastScope, id: string, input: unknown) {
      const { fleshOutPreviewRequestSchema, fleshOutPreviewResponseSchema } = await import("@infinite-quest/contracts");
      if (!fleshOut) throw new CampaignCastError("cast_discovery_unavailable");
      return fleshOutPreviewResponseSchema.parse(await fleshOut.preview(castScopeSchema.parse(scope), id, fleshOutPreviewRequestSchema.parse(input)));
    },
    async sceneSuggestions(scope: CastScope, input: unknown) {
      const { sceneSuggestionsRequestSchema, sceneSuggestionsResponseSchema } = await import("@infinite-quest/contracts");
      if (!fleshOut) throw new CampaignCastError("cast_discovery_unavailable");
      return sceneSuggestionsResponseSchema.parse(await fleshOut.sceneSuggestions(castScopeSchema.parse(scope), sceneSuggestionsRequestSchema.parse(input)));
    },
    async createSceneCharacter(scope: CastScope, input: unknown) {
      const { createSceneCharacterSchema } = await import("@infinite-quest/contracts");
      return castWriteResultSchema.parse(await repository.createSceneCharacter(castScopeSchema.parse(scope), createSceneCharacterSchema.parse(input)));
    },
    fleshOutReview: (scope: CastScope, id: string) => repository.fleshOutReview(castScopeSchema.parse(scope), id),
    async setAutomation(scope: CastScope, id: string, input: unknown) {
      const { castAutomationRequestSchema } = await import("@infinite-quest/contracts");
      return castWriteResultSchema.parse(await repository.setAutomation(castScopeSchema.parse(scope), id, castAutomationRequestSchema.parse(input)));
    },
    async resolveFleshOut(scope: CastScope, jobId: string, input: unknown) {
      const { resolveFleshOutSchema } = await import("@infinite-quest/contracts");
      return castWriteResultSchema.parse(await repository.resolveFleshOut(castScopeSchema.parse(scope), jobId, resolveFleshOutSchema.parse(input)));
    },
    ...(scans ? { scans } : {}),
    async retryDiscovery(scope: CastScope, id: string, request: RetryCastDiscovery) {
      const parsedScope = castScopeSchema.parse(scope), parsedRequest = retryCastDiscoverySchema.parse(request);
      if (!discovery) throw new CampaignCastError("cast_discovery_disabled");
      return castDiscoveryRetryResultSchema.parse(await discovery.retryFailed(parsedScope, id, parsedRequest));
    },
    async dismissFailedDiscovery(scope: CastScope) {
      const parsedScope = castScopeSchema.parse(scope);
      if (!discovery?.dismissFailed) throw new CampaignCastError("cast_discovery_disabled");
      return castDiscoveryDismissResultSchema.parse(await discovery.dismissFailed(parsedScope));
    },
    /** Who tracks characters when the campaign leaves it to the default. With `recheck` a short test request asks the Auxiliary model again. */
    async trackingDefault(scope: CastScope, modelCheck?: "recheck") {
      const parsedScope = castScopeSchema.parse(scope);
      if (!discovery?.trackingDefault) throw new CampaignCastError("cast_discovery_disabled");
      return campaignTrackingDefaultSchema.parse(await discovery.trackingDefault(parsedScope, modelCheck));
    },
    async detachAttachment(scope: CastScope, characterId: string, eventId: string, input: DetachCastAttachment) {
      return detachCastAttachmentResultSchema.parse(await repository.detachAttachment(castScopeSchema.parse(scope), characterId, eventId, detachCastAttachmentSchema.parse(input)));
    },
    async editStartingProfile(scope: CastScope, characterId: string, input: EditStartingProfile) {
      if (!repository.editStartingProfile) throw new CampaignCastError("cast_editing_disabled");
      return editStartingProfileResultSchema.parse(await repository.editStartingProfile(castScopeSchema.parse(scope), characterId, editStartingProfileSchema.parse(input)));
    },
    async forgetAlias(scope: CastScope, characterId: string, input: ForgetCastAlias) {
      return castWriteResultSchema.parse(await repository.forgetAlias(castScopeSchema.parse(scope), characterId, forgetCastAliasSchema.parse(input)));
    },
    async matches(scope: CastScope, query: Partial<CastMatchQuery> = {}) {
      return castMatchPageSchema.parse(await repository.matches(castScopeSchema.parse(scope), castMatchQuerySchema.parse(query)));
    },
    async nonCharacterRules(scope: CastScope) {
      return nonCharacterRuleListSchema.parse(await repository.readNonCharacterRules(castScopeSchema.parse(scope)));
    },
    async addNonCharacterRule(scope: CastScope, input: NonCharacterRuleRequest) {
      return nonCharacterRuleListSchema.parse(await repository.addNonCharacterRule(castScopeSchema.parse(scope), nonCharacterRuleRequestSchema.parse(input)));
    },
    async removeNonCharacterRule(scope: CastScope, input: NonCharacterRuleRequest) {
      return nonCharacterRuleListSchema.parse(await repository.removeNonCharacterRule(castScopeSchema.parse(scope), nonCharacterRuleRequestSchema.parse(input)));
    },
    async reviewDecision(scope: CastScope, id: string, request: ReviewDecisionRequest) {
      return reviewDecisionResultSchema.parse(await repository.reviewDecision(castScopeSchema.parse(scope), id, reviewDecisionRequestSchema.parse(request)));
    },
    async dismissedReview(scope: CastScope, query: { cursor?: string; limit?: number } = {}) {
      const parsed = dismissedReviewQuerySchema.parse(query);
      return dismissedReviewPageSchema.parse(await repository.dismissedReview(castScopeSchema.parse(scope), { limit: parsed.limit, ...(parsed.cursor ? { cursor: parsed.cursor } : {}) }));
    },
    async candidates(scope: CastScope, query: Partial<CastCandidateQuery> = {}) {
      return castCandidateListSchema.parse(await repository.candidates(castScopeSchema.parse(scope), castCandidateQuerySchema.parse(query)));
    },
    async resolveDetail(scope: CastScope, id: string, request: ReviewCastDetail) {
      if (!repository.resolveDetail) throw new CampaignCastError("cast_invalid_request");
      return reviewCastDetailResultSchema.parse(await repository.resolveDetail(castScopeSchema.parse(scope), id, reviewCastDetailSchema.parse(request)));
    },
    async resolveCandidate(scope: CastScope, id: string, request: ResolveCastCandidate) {
      return castCandidateResolutionSchema.parse(await repository.resolveCandidate(castScopeSchema.parse(scope), id, resolveCastCandidateSchema.parse(request)));
    },
    async discoveryStatus(scope: CastScope) {
      return castDiscoveryStatusSchema.parse(await repository.discoveryStatus(castScopeSchema.parse(scope)));
    },
    async pointOfViewSelection(scope: CastScope) {
      if (!repository.pointOfViewSelection) throw new CampaignCastError("cast_not_found");
      return repository.pointOfViewSelection(castScopeSchema.parse(scope));
    },
    async workspaceStatus(scope: CastScope) {
      if (!repository.workspaceRead) throw new CampaignCastError("cast_discovery_unavailable");
      return (await repository.workspaceRead(castScopeSchema.parse(scope), true)).status;
    },
    async list(scope: CastScope, input: Partial<CastListQuery> = {}) {
      const query = castListQuerySchema.parse(input);
      const parsedScope = castScopeSchema.parse(scope);
      const workspace = repository.workspaceRead ? await repository.workspaceRead(parsedScope) : null;
      const value = workspace?.snapshot ?? await repository.current(parsedScope);
      if (query.expectedRevision !== undefined && query.expectedRevision !== value.revision
        || query.expectedTurnNumber !== undefined && query.expectedTurnNumber !== value.boundary.turnNumber
        || query.expectedTimelineRevision !== undefined && query.expectedTimelineRevision !== value.boundary.timelineRevision) throw new CampaignCastError("cast_revision_conflict");
      const matches = value.characters.filter(person => !person.mergedIntoCharacterId &&
        (query.filter === "removed" ? person.removed : !person.removed && (query.filter === "all" || (query.filter === "ignored" ? person.ignored : !person.ignored))))
        .filter((person) => query.filter === "main" ? person.origin.kind === "protagonist"
          : query.filter === "pinned" ? person.pinned
          : query.filter === "conflicts" ? workspace?.conflictIds.includes(person.id) === true
          : query.filter === "needs_review" ? workspace?.reviewIds.includes(person.id) === true
          : query.filter === "recent" ? Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0) > 0 && Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0) >= Math.max(1, value.boundary.turnNumber - 9)
          : true)
        .filter((person) => [person.name, ...person.aliases]
        .some((name) => name.toLocaleLowerCase("en-US").includes(query.query.toLocaleLowerCase("en-US"))))
        .sort((a, b) => Number(b.origin.kind === "protagonist") - Number(a.origin.kind === "protagonist") || a.id.localeCompare(b.id));
      const offset = query.cursor ? matches.findIndex((person) => person.id === query.cursor) + 1 : 0;
      if (query.cursor && offset === 0) throw new CampaignCastError("cast_revision_conflict");
      const characters = matches.slice(offset, offset + query.limit).map(person => castRosterCharacterSchema.parse(person));
      const attention = characters.map((person) => ({ characterId: person.id, review: workspace?.reviewIds.includes(person.id) === true,
        conflict: workspace?.conflictIds.includes(person.id) === true,
        ...(workspace?.attentionCounts?.[person.id] ? { reviewCount: workspace.attentionCounts[person.id]!.review, conflictCount: workspace.attentionCounts[person.id]!.conflict } : {}) })).filter((item) => item.review || item.conflict);
      return { ...value, characters, attention, recentWindow: 10, nextCursor: offset + characters.length < matches.length ? characters.at(-1)!.id : null };
    },
    async detail(scope: CastScope, id: string) {
      return castDetailSchema.parse(await repository.detail(castScopeSchema.parse(scope), id));
    },
    async worldChoices(scope: CastScope) {
      if (!repository.worldChoices) throw new CampaignCastError("cast_presets_disabled");
      return castWorldChoicesSchema.parse(await repository.worldChoices(castScopeSchema.parse(scope)));
    },
    async fromWorldPreview(scope: CastScope, query: CastFromWorldPreviewQuery) {
      if (!repository.fromWorldPreview) throw new CampaignCastError("cast_presets_disabled");
      return castFromWorldPreviewSchema.parse(await repository.fromWorldPreview(castScopeSchema.parse(scope), castFromWorldPreviewQuerySchema.parse(query)));
    },
    async fromWorld(scope: CastScope, input: CastFromWorld) {
      if (!repository.fromWorld) throw new CampaignCastError("cast_presets_disabled");
      return castWriteResultSchema.parse(await repository.fromWorld(castScopeSchema.parse(scope), castFromWorldSchema.parse(input)));
    },
    async editAuthoredProfile(scope: CastScope, id: string, input: EditAuthoredCastProfile) {
      if (!repository.editAuthoredProfile) throw new CampaignCastError("cast_not_seeded");
      return castWriteResultSchema.parse(await repository.editAuthoredProfile(castScopeSchema.parse(scope), id, editAuthoredCastProfileSchema.parse(input)));
    },
    async create(scope: CastScope, input: CreateCastCharacter) {
      const parsedScope = castScopeSchema.parse(scope), parsedInput = createCastCharacterSchema.parse(input);
      return castWriteResultSchema.parse(await repository.create(parsedScope, parsedInput));
    },
    async edit(scope: CastScope, id: string, input: EditCastCharacter) {
      const parsedScope = castScopeSchema.parse(scope), parsedInput = editCastCharacterSchema.parse(input);
      return castWriteResultSchema.parse(await repository.edit(parsedScope, id, parsedInput));
    }
  };
}
export type CampaignCastApplication = ReturnType<typeof createCampaignCastApplication>;
