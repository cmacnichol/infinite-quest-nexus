import { observationDecisionRequestSchema, observationDecisionPreviewSchema, observationDecisionResultSchema, type ObservationDecisionRequest } from "@infinite-quest/contracts";
import { reviewDecisionRequestSchema, reviewDecisionResultSchema, dismissedReviewQuerySchema, dismissedReviewPageSchema, type ReviewDecisionRequest } from "@infinite-quest/contracts";
import { castLifecycleChangeSchema, castMergeRequestSchema, castMergePreviewSchema, castUnmergePreviewSchema, castUnmergeRequestSchema,
  castPromotionPreviewSchema, castPromoteSchema, castPromoteResultSchema, type CastLifecycleChange, type CastMergeRequest,
  type CastUnmergeRequest, type CastPromote } from "@infinite-quest/contracts";
import { castWorldChoicesSchema, pointOfViewSelectionSchema } from "@infinite-quest/contracts";
import { castAutomationRequestSchema, fleshOutPreviewRequestSchema, fleshOutPreviewResponseSchema, fleshOutReviewItemSchema, resolveFleshOutSchema, createSceneCharacterSchema, sceneSuggestionsRequestSchema, sceneSuggestionsResponseSchema, type CreateSceneCharacter, type SceneSuggestionsRequest, type CastAutomationRequest, type FleshOutPreviewRequest, type ResolveFleshOut } from "@infinite-quest/contracts";
import { castFromWorldPreviewQuerySchema, castFromWorldPreviewSchema, castFromWorldSchema, editAuthoredCastProfileSchema,
  type CastFromWorld, type CastFromWorldPreviewQuery, type EditAuthoredCastProfile } from "@infinite-quest/contracts";
import { castContextPreviewRequestSchema, castContextExplanationSchema, type CastContextPreviewRequest } from "@infinite-quest/contracts";
import { reviewCastDetailSchema, reviewCastDetailResultSchema, type ReviewCastDetail } from "@infinite-quest/contracts";
import { detachCastAttachmentSchema, detachCastAttachmentResultSchema, type DetachCastAttachment } from "@infinite-quest/contracts";
import { editStartingProfileSchema, editStartingProfileResultSchema, type EditStartingProfile } from "@infinite-quest/contracts";
import { z } from "zod";
import { NexusApiError } from "@infinite-quest/client-core";
import { charactersWorkspaceStatusSchema } from "@infinite-quest/contracts";
import { castRosterCharacterSchema, castSnapshotSchema, castDetailSchema, castListQuerySchema, createCastCharacterSchema, editCastCharacterSchema, castDiscoveryStatusSchema,
  castCandidateQuerySchema, castCandidateListSchema, resolveCastCandidateSchema, castCandidateResolutionSchema, type CastCandidateQuery, type ResolveCastCandidate,
  castWriteResultSchema, retryCastDiscoverySchema, castDiscoveryRetryResultSchema, type RetryCastDiscovery, castDiscoveryDismissResultSchema,
  type CastListQuery, type CreateCastCharacter, type EditCastCharacter } from "@infinite-quest/contracts";
import { createNexusHttpClient, type NexusHttpClientOptions } from "./http-client.js";
import { validatedRequest } from "./api-client.js";
import { campaignCharacterPhotos } from "./character-photo-api.js";
import { readerTurnResponseSchema, readerTurnNumberSchema } from "@infinite-quest/contracts";
import { campaignTrackingDefaultSchema, castAutomaticScanSchema, castBackfillRequestSchema, castBackfillPreviewSchema, castBackfillProgressSchema, castBackfillRetrySchema, castBackfillRetryAllSchema, castBackfillResumeSchema, type CastBackfillRetryAll, type CastBackfillResume,
  type CastBackfillRequest, type CastBackfillRetry } from "@infinite-quest/contracts";
import { campaignUpdateSchema, castMatchPageSchema, castMatchQuerySchema, forgetCastAliasSchema, nonCharacterRuleListSchema, nonCharacterRuleRequestSchema,
  type CharacterMatchingSetting, type ForgetCastAlias } from "@infinite-quest/contracts";

const capabilities = z.object({ castEditing: z.boolean(), castPresets: z.boolean().optional(), castLifecycle: z.boolean().optional(), castReviewDecisions: z.boolean().optional(), castObservationDecisions: z.boolean().optional(), castReviewDecisionReadVersion: z.literal(1).optional() });
export const castListResponseSchema = castSnapshotSchema.extend({ characters: z.array(castRosterCharacterSchema), nextCursor: z.uuid().nullable(), recentWindow: z.number().int().positive().optional(), capabilities,
  attention: z.array(z.object({ characterId: z.uuid(), review: z.boolean(), conflict: z.boolean(), reviewCount: z.number().int().nonnegative().optional(), conflictCount: z.number().int().nonnegative().optional() }).strict()).max(50).optional() });
export const castDetailResponseSchema = castDetailSchema.extend({ capabilities,
  /** A finished automatic Flesh out run that waits for an answer. */
  fleshOut: fleshOutReviewItemSchema.optional() });
export function createCampaignCastApi(options: NexusHttpClientOptions = {
  basePath: "/api/v1", session: { authorization: async () => ({}), onUnauthorized: async () => false }
}) {
  const http = createNexusHttpClient(options);
  const pathFor = (campaignId: string) => `/campaigns/${encodeURIComponent(campaignId)}/cast`;
  const characterPath = (campaign: string, id: string) => pathFor(campaign) + "/" + encodeURIComponent(id);
  return {
    lifecycle: {
      changeRemoval(campaign: string, id: string, action: "remove" | "restore", input: CastLifecycleChange) {
        return http.request({ method: "POST", path: characterPath(campaign, id) + "/" + action, body: { kind: "json", value: castLifecycleChangeSchema.parse(input) }, responseSchema: castWriteResultSchema });
      },
      mergePreview(campaign: string, id: string, sourceId: string) {
        return http.request({ method: "GET", path: characterPath(campaign, id) + "/merge-preview?" + new URLSearchParams({ sourceCharacterId: sourceId }), responseSchema: castMergePreviewSchema });
      },
      merge(campaign: string, id: string, input: CastMergeRequest) {
        return http.request({ method: "POST", path: characterPath(campaign, id) + "/merge", body: { kind: "json", value: castMergeRequestSchema.parse(input) }, responseSchema: castWriteResultSchema });
      },
      unmergePreview(campaign: string, id: string, eventId: string) {
        return http.request({ method: "GET", path: characterPath(campaign, id) + "/unmerge-preview?" + new URLSearchParams({ mergeEventId: eventId }),
          responseSchema: castUnmergePreviewSchema });
      },
      unmerge(campaign: string, id: string, input: CastUnmergeRequest) {
        return http.request({ method: "POST", path: characterPath(campaign, id) + "/unmerge", body: { kind: "json", value: castUnmergeRequestSchema.parse(input) }, responseSchema: castWriteResultSchema });
      },
      async worlds(campaign: string) {
        const [worlds, campaigns] = await Promise.all([
          http.request({ method: "GET", path: "/worlds", responseSchema: z.object({ worlds: z.array(z.object({ id: z.uuid(), title: z.string(), status: z.string() })) }) }),
          http.request({ method: "GET", path: "/campaigns", responseSchema: z.object({ campaigns: z.array(z.object({ id: z.uuid(), worldId: z.uuid() })) }) })
        ]);
        return { worlds: worlds.worlds.filter(world => world.status !== "archived"), sourceWorldId: campaigns.campaigns.find(row => row.id === campaign)?.worldId };
      },
      promotionPreview(campaign: string, id: string, worldId: string) {
        return http.request({ method: "GET", path: characterPath(campaign, id) + "/promotion-preview?" + new URLSearchParams({ worldId }), responseSchema: castPromotionPreviewSchema });
      },
      promote(campaign: string, id: string, input: CastPromote) {
        return http.request({ method: "POST", path: characterPath(campaign, id) + "/promote", body: { kind: "json", value: castPromoteSchema.parse(input) }, responseSchema: castPromoteResultSchema });
      }
    },
    fleshOutPreview(campaignId: string, id: string, input: FleshOutPreviewRequest, signal?: AbortSignal) {
      const path = `${pathFor(campaignId)}/${encodeURIComponent(id)}/flesh-out-preview`, value = validatedRequest(fleshOutPreviewRequestSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: fleshOutPreviewResponseSchema, ...(signal ? { signal } : {}) });
    },
    /** Answers an automatic run. An empty `accept` dismisses it. */
    resolveFleshOut(campaignId: string, jobId: string, input: ResolveFleshOut) {
      const path = `${pathFor(campaignId)}/flesh-out/${encodeURIComponent(jobId)}/resolve`, value = validatedRequest(resolveFleshOutSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    /** Up to four people who could join the current scene. It writes nothing. */
    sceneSuggestions(campaignId: string, input: SceneSuggestionsRequest) {
      const path = `${pathFor(campaignId)}/scene-suggestions`, value = validatedRequest(sceneSuggestionsRequestSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: sceneSuggestionsResponseSchema });
    },
    createSceneCharacter(campaignId: string, input: CreateSceneCharacter) {
      const path = `${pathFor(campaignId)}/scene-characters`, value = validatedRequest(createSceneCharacterSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    photos: (campaignId: string, id: string) => campaignCharacterPhotos(http, campaignId, id),
    setAutomation(campaignId: string, id: string, input: CastAutomationRequest) {
      const path = `${characterPath(campaignId, id)}/automation`, value = validatedRequest(castAutomationRequestSchema, input, "PUT", path);
      return http.request({ method: "PUT", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    pointOfView: (campaignId: string, signal?: AbortSignal) => http.request({ method: "GET", path: `${pathFor(campaignId)}/point-of-view`,
      responseSchema: pointOfViewSelectionSchema, ...(signal ? { signal } : {}) }),
    sourceTurn: (campaignId: string, turnNumber: number) => http.request({ method: "GET",
      path: `/campaigns/${encodeURIComponent(campaignId)}/reader/turns/${readerTurnNumberSchema.parse(turnNumber)}?sourceHash=1`,
      responseSchema: readerTurnResponseSchema.extend({ sourceHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() }) }),
    async contextPreview(campaignId: string, input: Partial<CastContextPreviewRequest> = {}, signal?: AbortSignal) {
      const value = castContextPreviewRequestSchema.parse(input);
      const search = new URLSearchParams({ view: "characters", query: value.query, inputMode: value.inputMode });
      if (value.budgetTokens !== undefined) search.set("budgetTokens", String(value.budgetTokens));
      return http.request({ method: "GET", path: `/campaigns/${encodeURIComponent(campaignId)}/memory/context-preview?${search}`,
        responseSchema: castContextExplanationSchema, ...(signal ? { signal } : {}) });
    },
    /** Who tracks characters when the campaign leaves it to the default. */
    trackingDefault: {
      get: (campaignId: string) => http.request({ method: "GET", path: `${pathFor(campaignId)}/tracking-default`, responseSchema: campaignTrackingDefaultSchema }),
      /** Asks the Auxiliary model again with a short made-up text. The answer can take minutes. */
      check: (campaignId: string) => http.request({ method: "POST", path: `${pathFor(campaignId)}/tracking-default/check`, body: { kind: "json", value: {} }, responseSchema: campaignTrackingDefaultSchema })
    },
    scans: {
      latest: (campaignId: string) => http.request({ method: "GET", path: `${pathFor(campaignId)}/scans`,
        responseSchema: z.object({ scan: castBackfillProgressSchema.nullable(), capabilities: z.object({ castBackfill: z.boolean() }),
          /** Absent from an older server. */
          automatic: castAutomaticScanSchema.optional() }) }),
      /** Asks for every earlier turn that was not read. The server starts the scan by itself, also after a Cancel. */
      readEarlier: (campaignId: string) => http.request({ method: "POST", path: `${pathFor(campaignId)}/scans/automatic`, body: { kind: "json", value: {} },
        responseSchema: z.object({ automatic: castAutomaticScanSchema }) }),
      get: (campaignId: string, id: string) => http.request({ method: "GET", path: `${pathFor(campaignId)}/scans/${encodeURIComponent(id)}`, responseSchema: castBackfillProgressSchema }),
      async preview(campaignId: string, input: CastBackfillRequest) {
        const path = `${pathFor(campaignId)}/scans/preview`, value = validatedRequest(castBackfillRequestSchema, input, "POST", path);
        return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castBackfillPreviewSchema });
      },
      async start(campaignId: string, input: CastBackfillRequest) {
        const path = `${pathFor(campaignId)}/scans`, value = validatedRequest(castBackfillRequestSchema, input, "POST", path);
        return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castBackfillProgressSchema });
      },
      /** `options` is for resume only: a scan stopped by its request budget needs a larger one, or null for none. */
      async control(campaignId: string, id: string, action: "pause" | "resume" | "cancel", options: CastBackfillResume = {}) {
        const operation = z.enum(["pause", "resume", "cancel"]).parse(action);
        return http.request({ method: "POST", path: `${pathFor(campaignId)}/scans/${encodeURIComponent(id)}/${operation}`,
          body: { kind: "json", value: operation === "resume" ? castBackfillResumeSchema.parse(options) : {} }, responseSchema: castBackfillProgressSchema });
      },
      async retry(campaignId: string, id: string, input: CastBackfillRetry) {
        const path = `${pathFor(campaignId)}/scans/${encodeURIComponent(id)}/retry`, value = validatedRequest(castBackfillRetrySchema, input, "POST", path);
        return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castBackfillProgressSchema });
      },
      /** Retries every failed turn of the scan that can be sent again. */
      async retryFailed(campaignId: string, id: string, input: CastBackfillRetryAll) {
        const path = `${pathFor(campaignId)}/scans/${encodeURIComponent(id)}/retry-failed`, value = validatedRequest(castBackfillRetryAllSchema, input, "POST", path);
        return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castBackfillProgressSchema });
      }
    },
    retryDiscovery: (campaignId: string, id: string, input: RetryCastDiscovery) => {
      const path = `${pathFor(campaignId)}/discovery/${encodeURIComponent(id)}/retry`, value = validatedRequest(retryCastDiscoverySchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castDiscoveryRetryResultSchema });
    },
    dismissFailedDiscovery: (campaignId: string) => http.request({ method: "POST", path: `${pathFor(campaignId)}/discovery/dismiss-failed`,
      body: { kind: "json", value: {} }, responseSchema: castDiscoveryDismissResultSchema }),
    candidates: (campaignId: string, input: Partial<CastCandidateQuery> = {}) => {
      const path = `${pathFor(campaignId)}/candidates`, query = validatedRequest(castCandidateQuerySchema, input, "GET", path);
      const search = new URLSearchParams({ limit: String(query.limit), view: query.view, ...(query.cursor ? { cursor: query.cursor } : {}) });
      return http.request({ method: "GET", path: `${path}?${search}`, responseSchema: castCandidateListSchema });
    },
    async previewObservationDecision(campaignId: string, characterId: string, observationId: string, input: ObservationDecisionRequest) {
      const path = `${pathFor(campaignId)}/characters/${encodeURIComponent(characterId)}/observations/${encodeURIComponent(observationId)}/decision-preview`;
      const value = validatedRequest(observationDecisionRequestSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: observationDecisionPreviewSchema });
    },
    async applyObservationDecision(campaignId: string, characterId: string, observationId: string, input: ObservationDecisionRequest) {
      const path = `${pathFor(campaignId)}/characters/${encodeURIComponent(characterId)}/observations/${encodeURIComponent(observationId)}/decision`;
      const value = validatedRequest(observationDecisionRequestSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: observationDecisionResultSchema });
    },
    reviewDecision: (campaignId: string, id: string, input: ReviewDecisionRequest) => {
      const path = `${pathFor(campaignId)}/candidates/${encodeURIComponent(id)}/review-decisions`, value = validatedRequest(reviewDecisionRequestSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: reviewDecisionResultSchema });
    },
    dismissedReview: async (campaignId: string, input: { cursor?: string; limit?: number } = {}) => {
      const path = `${pathFor(campaignId)}/review-decisions`, query = validatedRequest(dismissedReviewQuerySchema, input, "GET", path);
      const search = new URLSearchParams({ view: "dismissed", limit: String(query.limit), ...(query.cursor ? { cursor: query.cursor } : {}) });
      return http.request({ method: "GET", path: `${path}?${search}`, responseSchema: dismissedReviewPageSchema });
    },
    resolveCandidate: (campaignId: string, id: string, input: ResolveCastCandidate) => {
      const path = `${pathFor(campaignId)}/candidates/${encodeURIComponent(id)}/resolve`, value = validatedRequest(resolveCastCandidateSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castCandidateResolutionSchema });
    },
    discoveryStatus: (campaignId: string) => http.request({ method: "GET", path: `${pathFor(campaignId)}/discovery`, responseSchema: castDiscoveryStatusSchema }),
    async workspaceStatus(campaignId: string, signal?: AbortSignal) {
      const path = pathFor(campaignId), requestSignal = signal ? { signal } : {};
      try {
        return await http.request({ method: "GET", path: `${path}/workspace-status`, responseSchema: charactersWorkspaceStatusSchema, ...requestSignal });
      } catch (error) {
        if (!(error instanceof NexusApiError) || error.statusCode !== 404) throw error;
        const [roster, tracking] = await Promise.all([
          http.request({ method: "GET", path, responseSchema: castListResponseSchema, ...requestSignal }),
          http.request({ method: "GET", path: `${path}/discovery`, responseSchema: castDiscoveryStatusSchema, ...requestSignal }).catch(error => {
            if (error instanceof NexusApiError && error.statusCode === 404) return null;
            throw error;
          })
        ]);
        return charactersWorkspaceStatusSchema.parse({ revision: roster.revision, boundary: roster.boundary,
          capabilities: { editing: roster.capabilities.castEditing, discovery: null, autoMatch: null, backfill: null, context: null },
          contextDisabledReason: null, counts: { identities: null, details: null, conflicts: null }, legacyServer: true, tracking });
      }
    },
    async list(campaignId: string, input: Partial<CastListQuery> = {}, signal?: AbortSignal) {
      const path = pathFor(campaignId), query = validatedRequest(castListQuerySchema, input, "GET", path);
      const search = new URLSearchParams({ limit: String(query.limit), query: query.query });
      if (query.cursor) search.set("cursor", query.cursor);
      if (query.filter !== "all") search.set("filter", query.filter);
      if (query.expectedRevision !== undefined) search.set("expectedRevision", String(query.expectedRevision));
      if (query.expectedTurnNumber !== undefined) search.set("expectedTurnNumber", String(query.expectedTurnNumber));
      if (query.expectedTimelineRevision !== undefined) search.set("expectedTimelineRevision", String(query.expectedTimelineRevision));
      return http.request({ method: "GET", path: `${path}?${search}`, responseSchema: castListResponseSchema, ...(signal ? { signal } : {}) });
    },
    detail: (campaignId: string, id: string, signal?: AbortSignal) => http.request({ method: "GET", path: `${pathFor(campaignId)}/${encodeURIComponent(id)}`, responseSchema: castDetailResponseSchema, ...(signal ? { signal } : {}) }),
    worldChoices: (campaignId: string) => http.request({ method: "GET", path: `${pathFor(campaignId)}/from-world`, responseSchema: castWorldChoicesSchema }),
    async fromWorldPreview(campaignId: string, input: CastFromWorldPreviewQuery) {
      const path = pathFor(campaignId) + "/from-world-preview";
      const query = validatedRequest(castFromWorldPreviewQuerySchema, input, "GET", path);
      const search = new URLSearchParams({ characterId: query.characterId });
      if (query.targetCastCharacterId) search.set("targetCastCharacterId", query.targetCastCharacterId);
      return http.request({ method: "GET", path: path + "?" + search, responseSchema: castFromWorldPreviewSchema });
    },
    async fromWorld(campaignId: string, input: CastFromWorld) {
      const path = pathFor(campaignId) + "/from-world";
      const value = validatedRequest(castFromWorldSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    async editAuthoredProfile(campaignId: string, id: string, input: EditAuthoredCastProfile) {
      const path = pathFor(campaignId) + "/" + encodeURIComponent(id) + "/authored-profile";
      const value = validatedRequest(editAuthoredCastProfileSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    async create(campaignId: string, input: CreateCastCharacter) {
      const path = pathFor(campaignId), value = validatedRequest(createCastCharacterSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    async resolveDetail(campaignId: string, candidateId: string, input: ReviewCastDetail) {
      const path = `${pathFor(campaignId)}/candidates/${encodeURIComponent(candidateId)}/details/resolve`;
      const value = validatedRequest(reviewCastDetailSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: reviewCastDetailResultSchema });
    },
    async detachAttachment(campaignId: string, characterId: string, eventId: string, input: DetachCastAttachment) {
      const path = `${pathFor(campaignId)}/${encodeURIComponent(characterId)}/attachments/${encodeURIComponent(eventId)}/detach`;
      const value = validatedRequest(detachCastAttachmentSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: detachCastAttachmentResultSchema });
    },
    async matches(campaignId: string, input: { cursor?: string; limit?: number } = {}) {
      const path = `${pathFor(campaignId)}/matches`, query = validatedRequest(castMatchQuerySchema, input, "GET", path);
      const search = new URLSearchParams({ limit: String(query.limit), ...(query.cursor ? { cursor: query.cursor } : {}) });
      return http.request({ method: "GET", path: `${path}?${search}`, responseSchema: castMatchPageSchema });
    },
    async editStartingProfile(campaignId: string, characterId: string, input: EditStartingProfile) {
      const path = `${characterPath(campaignId, characterId)}/starting-profile`, value = validatedRequest(editStartingProfileSchema, input, "PUT", path);
      return http.request({ method: "PUT", path, body: { kind: "json", value }, responseSchema: editStartingProfileResultSchema });
    },
    async forgetAlias(campaignId: string, characterId: string, input: ForgetCastAlias) {
      const path = `${characterPath(campaignId, characterId)}/forget-alias`, value = validatedRequest(forgetCastAliasSchema, input, "POST", path);
      return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    },
    nonCharacterRules: {
      list: (campaignId: string) => http.request({ method: "GET", path: `${pathFor(campaignId)}/non-character-rules`, responseSchema: nonCharacterRuleListSchema }),
      async add(campaignId: string, phrase: string) {
        const path = `${pathFor(campaignId)}/non-character-rules`, value = validatedRequest(nonCharacterRuleRequestSchema, { phrase }, "POST", path);
        return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: nonCharacterRuleListSchema });
      },
      async remove(campaignId: string, phrase: string) {
        const path = `${pathFor(campaignId)}/non-character-rules/remove`, value = validatedRequest(nonCharacterRuleRequestSchema, { phrase }, "POST", path);
        return http.request({ method: "POST", path, body: { kind: "json", value }, responseSchema: nonCharacterRuleListSchema });
      }
    },
    /** PATCH /campaigns/:id with only `characterMatching`. */
    async setCharacterMatching(campaignId: string, characterMatching: CharacterMatchingSetting): Promise<void> {
      const path = `/campaigns/${encodeURIComponent(campaignId)}`, value = validatedRequest(campaignUpdateSchema, { characterMatching }, "PATCH", path);
      await http.request({ method: "PATCH", path, body: { kind: "json", value }, responseKind: "empty" });
    },
    async edit(campaignId: string, id: string, input: EditCastCharacter) {
      const path = `${pathFor(campaignId)}/${encodeURIComponent(id)}`, value = validatedRequest(editCastCharacterSchema, input, "PATCH", path);
      return http.request({ method: "PATCH", path, body: { kind: "json", value }, responseSchema: castWriteResultSchema });
    }
  };
}
export type CampaignCastApi = ReturnType<typeof createCampaignCastApi>;
