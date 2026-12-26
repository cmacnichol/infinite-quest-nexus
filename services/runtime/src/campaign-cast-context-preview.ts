import { providerStreamingEnabled } from "../../../packages/contracts/src/provider-capability-identity.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../../packages/contracts/src/text-provider-capabilities.js";
import { castContextVersionForProtocol, isHistoryCoverageContextProtocol } from "../../../packages/contracts/src/story-memory-policy.js";
import { isPointOfViewStoryProtocol, castStoryMemoryProtocolVersion } from "../../../packages/contracts/src/story-prompt.js";
import { resolveCharacterTracking } from "../../../packages/contracts/src/campaign-character-settings.js";
import { randomUUID } from "node:crypto";
import { readFrozenCacheMarkerModel } from "../../../packages/application/src/memory/generation-context.js";
import { estimateContinuityReviewPlanningTokens } from "./story-continuity-review-adapter.js";
import { readTextExecutionRouteBasis } from "../../../packages/contracts/src/text-execution-plan.js";
import { readFrozenResponseContractsV2 } from "../../../packages/contracts/src/generation-response-contract.js";
import { continuityReviewExecutionSnapshotSchema } from "../../../packages/contracts/src/continuity-review-execution.js";
import { prepareFrozenContinuityReviewRequest } from "./continuity-review-execution.js";
import type { MemoryGenerationAuthorityContext, MemoryGenerationTransactionPort, MemoryGenerationAuthorityScope } from "../../../packages/application/src/index.js";
import { storyContextPreviewSchema, type StoryContextPreviewRequest, type StoryContextPreview } from "../../../packages/contracts/src/memory.js";
import { readAcceptedStoryContext, summarizeStoryPlan } from "./story-context-report.js";
import { deriveCampaignTextExecutionPlan, serializeFrozenCampaignRequest, storyRetrievalBudget } from "./generation-executor-adapter.js";
import type { GenerationExecutionPayload } from "../../../packages/database/src/generation-execution-repository.js";
import { castContextExplanationSchema, type CastContextPreviewRequest } from "../../../packages/contracts/src/memory.js";
import { withTransaction, type DatabasePool } from "../../../packages/database/src/pool.js";
import type { RuntimeConfig } from "../../../packages/database/src/config.js";
import { matchesSavedProviderRevision } from "../../../packages/database/src/provider-repository.js";
import { resolveStoryMemoryPolicySnapshot } from "../../../packages/database/src/story-memory-policy-repository.js";
import { resolveGenerationAuthoritySnapshot } from "../../../packages/database/src/generation-authority.js";
import { loadPostgresChronicleGenerationAuthorityContext } from "../../../packages/database/src/chronicle-generation-context.js";
import { resolveStoryMemoryPromptSnapshot } from "../../../packages/database/src/prompt-repository.js";
import { resolveJobPointOfView } from "../../../packages/database/src/point-of-view-repository.js";
import { planGenerationPromptContext, storyDirection } from "./generation-context-planner.js";
import { storyLengthProfileFromUnknown, storyLengthWordRange } from "../../../packages/contracts/src/story-settings.js";
import { appendStoryOutputEncodingContract, storyOutputEncodingContract, STORY_PARAGRAPH_WIRE_SCHEMA_VERSION } from "../../../packages/contracts/src/story-prompt.js";
import { composeEffectiveStorySystemPrompt, currentStoryOnlyGenerationPolicy } from "../../../packages/story-engine/src/index.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { storytellerTrackersInactive, type GenerationPolicySnapshot } from "../../../packages/contracts/src/campaign-generation-policy.js";

/** Select the next turn's contract and estimate the same wire bytes, including campaign cache identity. */
export function castPreviewDelivery(profile: RuntimeTextExecution,
  job: Pick<GenerationExecutionPayload, "owner_user_id" | "campaign_id" | "orchestration_private">) {
  const provider = { ...profile, dialectRevision: CURRENT_TEXT_DIALECT_REVISION };
  const streaming = providerStreamingEnabled(profile.configuration);
  const frozen = job.orchestration_private?.frozenResponseContracts;
  return {
    provider,
    storyContract: frozen?.version === 2 ? frozen.contracts[streaming ? "story:stream" : "story:nonstream"] : undefined,
    storyBody: (systemPrompt: string, input: string) => serializeFrozenCampaignRequest(provider, job, "story_generation", {
      systemPrompt, input, ...(streaming ? { onChunk: () => undefined } : {})
    }).body
  };
}

type StoryOnlyPolicy = Extract<GenerationPolicySnapshot, { playMode: "story_only" }>;

/** The preview estimates the next turn, which freezes the campaign's current policy. The cached route job only supplies
 * routing metadata: it may be a completed job from an older protocol, so its generation policy never applies here. */
export function castPreviewPolicy(turnControlStyle: string): { storyOnlyPolicy: StoryOnlyPolicy | null; trackersInactive: boolean } {
  const storyOnlyPolicy = turnControlStyle === "flexible_scene" ? currentStoryOnlyGenerationPolicy() : null;
  return { storyOnlyPolicy, trackersInactive: storytellerTrackersInactive(storyOnlyPolicy) };
}

/** Provider-free estimate using current scoped authority and the generation planner.
 * Unsupported routes are explicitly unavailable rather than assigned a guessed budget. */
type PreviewConfig = Pick<RuntimeConfig,
  "castContextEnabled" | "castEditingEnabled" | "castDiscoveryEnabled" | "storyMemoryCapability" | "storyMemoryEnforceEnabled" | "historyCoverageEnabled">;

function prepareContextPreview(pool: DatabasePool, config: PreviewConfig, characters: boolean) {
  return async (ownerUserId: string, campaignId: string, request: CastContextPreviewRequest) => withTransaction(pool, async client => {
    const campaign = (await client.query(`SELECT c.*,s.revision AS cast_revision,s.timeline_revision FROM campaigns c
      LEFT JOIN campaign_cast_state s ON s.campaign_id=c.id AND s.owner_user_id=c.owner_user_id
      WHERE c.id=$1 AND c.owner_user_id=$2 FOR UPDATE OF c`, [campaignId, ownerUserId])).rows[0];
    if (!campaign) throw Object.assign(new Error("Campaign not found."), { statusCode: 404 });
    const disabled = (reason: string) => castContextExplanationSchema.parse({ mode: "estimate",
      boundary: { turnNumber: campaign.active_turn_number, timelineRevision: campaign.timeline_revision ?? 0 },
      castRevision: campaign.cast_revision ?? 0, budgetTokens: 0, usedTokens: 0, selected: [], omitted: [],
      coverage: { fromTurn: null, throughTurn: null, baseTurn: campaign.active_turn_number, current: false }, disabledReason: reason });
    if (!config.storyMemoryCapability || (characters && !config.castContextEnabled)) return disabled("Context preview is disabled by the operator.");
    // The installation grants context here, so only the campaign's level can withhold it.
    if (characters && !resolveCharacterTracking({ castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: false, castContextEnabled: true },
      campaign.character_tracking ?? null).castContext) return disabled("Character tracking for this campaign does not send supporting characters to the story.");
    const enrollment = (await client.query("SELECT capability,review_mode FROM campaign_story_memory_enrollments WHERE campaign_id=$1 AND owner_user_id=$2", [campaignId, ownerUserId])).rows[0];
    if (!enrollment) return disabled("Story Memory is off for this campaign.");
    const providerRow = (await client.query(`SELECT id,name,provider_type,default_model,text_selection,context_window_tokens,max_output_tokens,temperature,request_timeout_ms,configuration
      FROM provider_profiles WHERE owner_user_id=$1 AND provider_role='text' AND enabled=true
      AND ($2::uuid IS NULL OR id=$2) ORDER BY is_default DESC,name,id LIMIT 1`, [ownerUserId, campaign.text_provider_profile_id])).rows[0];
    const selectedModel = providerRow?.text_selection?.kind === "model" ? providerRow.text_selection.modelId : providerRow?.default_model;
    if (!selectedModel) return disabled("Preview needs a configured text model.");
    const cached = (await client.query(`SELECT context_options AS options, orchestration_private->'textExecutionRouteBasis' AS basis,
      orchestration_private->'frozenResponseContracts' AS contracts, orchestration_private->'continuityReviewExecution' AS reviewer
      FROM generation_jobs WHERE owner_user_id=$1 AND campaign_id=$2 AND provider_profile_id=$3
        AND context_options->>'routeSettingsSource'='profile'
        AND orchestration_private ? 'frozenResponseContracts'
      ORDER BY created_at DESC LIMIT 1`, [ownerUserId, campaignId, providerRow.id])).rows[0];
    let cacheMarkerModel: string | null = null;
    let frozenJob: Pick<GenerationExecutionPayload, "orchestration_private"> | undefined;
    let reviewer: ReturnType<typeof continuityReviewExecutionSnapshotSchema.parse>["primary"] | undefined;
    if (cached?.basis && cached.contracts) {
      // Health writes advance updated_at. Only a change to execution inputs invalidates the route.
      try {
        const basis = readTextExecutionRouteBasis(cached.basis), contracts = readFrozenResponseContractsV2(cached.contracts);
        const selectionMatches = basis.selection.kind === "model" ? basis.selection.modelId === selectedModel
          : providerRow.text_selection?.kind === "openrouter_preset" && basis.selection.slug === providerRow.text_selection.slug;
        if (basis.credentialReference === providerRow.id && contracts.queuedPolicy.providerProfileId === providerRow.id && selectionMatches
          && await matchesSavedProviderRevision(client, ownerUserId, providerRow.id, basis.profileRevision)) {
          const marker = readFrozenCacheMarkerModel(cached.options);
          if (cached.reviewer) reviewer = continuityReviewExecutionSnapshotSchema.parse(cached.reviewer).primary;
          cacheMarkerModel = marker;
          frozenJob = { orchestration_private: { textExecutionRouteBasis: basis, frozenResponseContracts: contracts } };
        }
      } catch { /* Invalid cached metadata cannot grant a preview execution route. */ }
    }
    const preset = providerRow.text_selection?.kind === "openrouter_preset" || selectedModel.startsWith("@preset/");
    if (preset && !frozenJob) return disabled("Preview needs locally saved settings for this preset. Generate a turn with these settings first.");
    if (!frozenJob && providerRow.configuration.textExecutionOverrides) return disabled("Preview needs a saved route for the current profile overrides.");
    const baseProvider: RuntimeTextExecution = { id: providerRow.id, name: providerRow.name, providerRole: "text", providerType: providerRow.provider_type,
      model: selectedModel, contextWindowTokens: providerRow.context_window_tokens, maxOutputTokens: providerRow.max_output_tokens,
      temperature: providerRow.temperature, requestTimeoutMs: providerRow.request_timeout_ms, configuration: providerRow.configuration,
      ...(cacheMarkerModel ? { cacheMarkerModel } : {}),
      async execute() { throw new Error("Context preview cannot execute a model."); } };
    const route = frozenJob?.orchestration_private?.textExecutionRouteBasis;
    const provider: RuntimeTextExecution = route ? { ...baseProvider, model: route.candidates[0]!.modelId,
      contextWindowTokens: Math.min(baseProvider.contextWindowTokens, route.candidates[0]!.contextWindowTokens),
      maxOutputTokens: route.candidates[0]!.maxOutputTokens, temperature: route.parameters.temperature ?? 0, requestTimeoutMs: route.requestTimeoutMs } : baseProvider;
    const installedCapability = config.storyMemoryCapability;
    const policy = await resolveStoryMemoryPolicySnapshot(client, { ownerUserId, campaignId, providerProfileId: provider.id, requestedModel: provider.model,
      ...(route ? { textExecutionRouteBasis: route } : {}), }, {
      installedCapability, enforceEnabled: config.storyMemoryEnforceEnabled === true,
      castContextEnabled: config.castContextEnabled === true, castEditingEnabled: config.castEditingEnabled === true, castDiscoveryEnabled: config.castDiscoveryEnabled === true, historyCoverageEnabled: config.historyCoverageEnabled !== false });
    const { storyOnlyPolicy, trackersInactive } = castPreviewPolicy(campaign.turn_control_style);
    // The character the next turn would use by default, as a submission without a choice decides it.
    const pointOfViewCharacterId = await resolveJobPointOfView(client, { ownerUserId, campaignId }, { baseTurnNumber: campaign.active_turn_number,
      playMode: storyOnlyPolicy ? "story_only" : "game",
      contextAvailable: policy?.castContext === true && isPointOfViewStoryProtocol(policy.promptProtocol) });
    if (!policy || (characters && !policy.castContext)) return disabled("Character context is unavailable for the current Story Memory settings.");
    if (policy.policy.continuityReview !== "off" && providerRow.configuration.continuityReviewExecutionPolicy && !reviewer) {
      return disabled("Preview needs locally saved settings for the configured continuity reviewer.");
    }
    const history = isHistoryCoverageContextProtocol(policy.contextProtocol);
    const scope = { ownerUserId, campaignId, operationKind: "append" as const, expectedTurnNumber: campaign.active_turn_number + 1 };
    const captured = await resolveGenerationAuthoritySnapshot(client, { ...scope, ...(pointOfViewCharacterId === null ? { baseIdentityVersion: policy.castContext ? "generation-base-v4" as const : "generation-base-v3" as const } : { baseIdentityVersion: "generation-base-v5" as const, pointOfViewCharacterId }), castContextVersion: castContextVersionForProtocol(policy.contextProtocol), contextProtocol: policy.contextProtocol, ...(policy.castDiscoveryEnabled === undefined ? {} : { castDiscoveryEnabled: policy.castDiscoveryEnabled }),
      captureRecentWindow: history ? policy.policy.capability !== "r1" : policy.policy.recentTurnTarget > 1, ...(history && policy.policy.capability !== "r1" ? { recentWindowTurns: 11 as const } : {}), captureStoryLedger: history, captureProtectedFacts: history });
    const generationScope: MemoryGenerationAuthorityScope = { ...scope, worldVersionId: campaign.world_version_id,
      historyRevision: 2,
      query: request.query, expectedBaseIdentity: captured.baseIdentity, storyMemoryPolicy: policy,
      ...(pointOfViewCharacterId === null ? {} : { pointOfView: { characterId: pointOfViewCharacterId } }) };
    const authority = await loadPostgresChronicleGenerationAuthorityContext(client, generationScope);
    const prompts = await resolveStoryMemoryPromptSnapshot(client, { scope: "campaign", ownerUserId, campaignId }, policy.policy.continuityReview, policy.castContext === true, castStoryMemoryProtocolVersion(policy.promptProtocol));
    const previewJob = { owner_user_id: ownerUserId, campaign_id: campaignId, orchestration_private: frozenJob?.orchestration_private ?? {} };
    const { provider: previewProvider, storyContract, storyBody } = castPreviewDelivery(provider, previewJob);
    if (frozenJob && !storyContract) return disabled("Saved route settings do not support the current delivery mode.");
    const systemPrompt = appendStoryOutputEncodingContract(composeEffectiveStorySystemPrompt({ writerPrompt: prompts.templates.story_system.content,
      storyOnlyPolicy, storyMemoryPromptProtocol: policy.promptProtocol, encodingContract: "" }), storyOutputEncodingContract(storyContract?.schemaVersion ?? STORY_PARAGRAPH_WIRE_SCHEMA_VERSION));
    const inputMode = campaign.turn_control_style === "flexible_scene" ? "scene" : request.inputMode;
    const length = storyLengthWordRange(storyLengthProfileFromUnknown(campaign.story_length_profile));
    const inputLimit = provider.contextWindowTokens - provider.maxOutputTokens;
    const budget = Math.max(0, request.budgetTokens ?? campaign.story_context_budget_tokens);
    if (budget === 0) return disabled("No context budget remains for this input.");
    try {
      const attempt = randomUUID();
      const plan = (inputContext: MemoryGenerationAuthorityContext) => planGenerationPromptContext(inputContext, previewProvider, systemPrompt, request.query, [], length, inputMode,
        budget, inputLimit, attempt, "story_memory", policy.policy,
        input => storyBody(systemPrompt, input),
        policy.policy.continuityReview !== "off" ? manifest => estimateContinuityReviewPlanningTokens({
          provider: reviewer ? { ...provider, model: reviewer.routeBasis.candidates[0]!.modelId,
            contextWindowTokens: reviewer.effectiveContextWindowTokens, maxOutputTokens: reviewer.effectiveOutputTokens,
            temperature: reviewer.routeBasis.parameters.temperature ?? 0, requestTimeoutMs: reviewer.routeBasis.requestTimeoutMs } : provider,
          manifest, producingRequestHash: manifest.producingRequestHash, promptSnapshot: prompts, reviewMode: policy.policy.continuityReview as "observe" | "enforce",
          direction: storyDirection(authority.authority, request.query), candidateOutputTokens: provider.maxOutputTokens,
          ...(reviewer ? { bindRequest: request => prepareFrozenContinuityReviewRequest({ ...reviewer, effectiveContextWindowTokens: Number.MAX_SAFE_INTEGER }, request, CURRENT_TEXT_DIALECT_REVISION).request,
            serializeRequest: request => prepareFrozenContinuityReviewRequest({ ...reviewer, effectiveContextWindowTokens: Number.MAX_SAFE_INTEGER }, request, CURRENT_TEXT_DIALECT_REVISION).preparedRequest }
            : frozenJob ? { prepareSystemPrompt: operationPrompt => { const plan = deriveCampaignTextExecutionPlan(frozenJob, operationPrompt); return { systemPrompt: operationPrompt, ...(plan ? { textExecutionPlan: plan } : {}) }; },
              serializeRequest: (request, plan) => serializeFrozenCampaignRequest(previewProvider, previewJob, "story_continuity_review", request, plan) } : {})
        }) : undefined,
        reviewer ? reviewer.effectiveContextWindowTokens - reviewer.effectiveOutputTokens : inputLimit, policy.contextProtocol,
        // The preview drops trackers exactly when the next turn's policy would.
        trackersInactive, history ? "stable-prefix-v1" : null, 2, undefined, 2);
      const reservation = plan(authority);
      if (!characters) {
        const retrievalBudgetTokens = storyRetrievalBudget(deriveCampaignTextExecutionPlan(previewJob, systemPrompt)?.prompt ?? systemPrompt,
          request.query, length, inputMode, true, route, provider.contextWindowTokens, inputLimit, budget);
        return { plan, authority, scope: { ...generationScope, retrievalBudgetTokens }, reservation: history ? {
          recentTurnIds: reservation.promptContext.recentTurns?.map(turn => turn.sourceId) ?? [],
          protectedFactIds: reservation.promptContext.protectedFacts?.map(fact => fact.id) ?? []
        } : undefined };
      }
      return reservation.castExplanation ? castContextExplanationSchema.parse({ ...reservation.castExplanation, note: `Estimate using configured limits ${frozenJob ? "and the saved route" : "without a matching saved route"}. Final provider routing, verified output format, action assessment, and new story state may change selection.` }) : disabled("No character context was selected.");
    } catch (error) {
      if (error instanceof Error && (error.name === "ContextBudgetError" || ("code" in error && error.code === "context_budget_invalid"))) return disabled("The current story authority exceeds the available context budget.");
      throw error;
    }
  });
}

export function createCastContextPreview(pool: DatabasePool, config: PreviewConfig) {
  const prepare = prepareContextPreview(pool, config, true);
  return async (...args: Parameters<typeof prepare>) => {
    const preview = await prepare(...args);
    if ("plan" in preview) throw new Error("Unexpected Story preview");
    return preview;
  };
}

export function createStoryContextPreview(pool: DatabasePool, config: PreviewConfig, memory: MemoryGenerationTransactionPort) {
  const prepare = prepareContextPreview(pool, config, false);
  return async (owner: string, campaign: string, request: StoryContextPreviewRequest): Promise<StoryContextPreview> => {
    const preview = await prepare(owner, campaign, request);
    const last = await readAcceptedStoryContext(pool, owner, campaign, request.turnNumber);
    if (!("plan" in preview)) return storyContextPreviewSchema.parse({ estimate: null, unavailable: preview.disabledReason, last });
    // Release the authority transaction before any query-embedding I/O, just like the worker.
    const context = await memory.loadGenerationCandidates(pool, preview.scope, preview.authority, preview.reservation);
    const planned = preview.plan(context);
    const estimate = summarizeStoryPlan(JSON.parse(planned.storyInput).authoritative_context, {
      layers: planned.layerDiagnostics, contextTokens: planned.contextPlan.contextTokens,
      requestTokens: planned.contextPlan.requestTokens, worldReferenceOmissions: planned.worldReferenceOmissions
    }, context.chronicleRetrieval);
    return storyContextPreviewSchema.parse({ estimate, unavailable: null, last });
  };
}
