import { captureImageActivity, captureSegmentActivity } from "../../../packages/database/src/illustration-activity.js";
import type {
  IllustrationBackfillRequest,
  IllustrationConfig,
  IllustrationSegmentImageRequest,
  IllustrationSegmentRequest
} from "../../../packages/contracts/src/generation.js";
import {
  DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT,
  DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT
} from "../../../packages/contracts/src/generation.js";
import type { IllustrationCostPort, IllustrationPromptRefinementPort } from "../../../packages/application/src/index.js";
import { logger } from "../../../packages/logger/src/index.js";
import type { DatabaseClient, DatabasePool } from "../../../packages/database/src/pool.js";
import { initialOwnerId, withTransaction } from "../../../packages/database/src/pool.js";
import { readTurnVisualReference } from "../../../packages/database/src/turn-visual-reference.js";
import {
  characterVisualReference,
  composeIllustrationProviderPrompt,
  directIllustrationPrompt,
  isIllustrationSegmentEligible,
  segmentIllustrationText,
  sha256,
  stableStringify,
  stripMechanicsLeakage,
  truncateAtBoundary,
  truncateTailAtBoundary
} from "../../../packages/domain/src/index.js";
import {
  containsMechanicsLanguage,
  logProviderTransportError
} from "../../../packages/story-engine/src/index.js";
import { insertImageJob } from "./illustration-image-job-adapter.js";
import type { IllustrationProviderCollaborators } from "./provider-application-composition.js";
import { prepareAuthoringResponseContractExecution } from "./authoring-text-execution-preparation.js";
import {
  frozenResponseProviderType,
  textExecutionPlanSchema,
  textExecutionRouteBasisSchema,
  type FrozenResponseContractsV2,
  type TextExecutionPlan,
  type TextExecutionRouteBasis
} from "@infinite-quest/contracts";
import { deriveTextExecutionPlan } from "./provider-preset-resolution.js";
import { bindFrozenResponseContractInvocationV2, readFrozenResponseContractsV2 } from "../../../packages/contracts/src/generation-response-contract.js";
import { normalizeTextSelection } from "../../../packages/contracts/src/provider-selection.js";
import type { ResponseContractProviderType } from "../../../packages/contracts/src/text-provider-capabilities.js";

function promptContent(snapshot: Record<string, any> | undefined, key: string): string {
  const entry = snapshot?.[key];
  return entry && typeof entry === "object" && typeof entry.content === "string" ? entry.content : "";
}

function promptSnapshotForTextExecution(
  loaded: Record<string, any>,
  snapshot: IllustrationTextExecutionSnapshot | undefined,
) {
  return snapshot?.state === "prepared"
    && promptContent(loaded, "illustration_refinement") !== snapshot.operationPrompt
    ? {
      ...loaded,
      illustration_refinement: {
        ...(loaded.illustration_refinement && typeof loaded.illustration_refinement === "object"
          ? loaded.illustration_refinement : {}),
        content: snapshot.operationPrompt
      }
    }
    : loaded;
}

function frozenTextProvider(snapshot: IllustrationTextExecutionSnapshot | undefined) {
  if (snapshot?.state !== "prepared") return null;
  const providerProfileId = snapshot.routeBasis.credentialReference;
  const model = snapshot.plan.candidates[0]?.modelId;
  return providerProfileId && model ? { providerProfileId, model } : null;
}

export type SegmentConfigRow = {
  enabled: boolean;
  source_policy: "off" | "library_only" | "library_then_generate" | "generate_only";
  matching_scope: IllustrationConfig["matchingScope"];
  confidence_profile: IllustrationConfig["confidenceProfile"];
  repetition_window: number;
  provider_profile_id: string | null;
  campaign_image_provider_id: string | null;
  campaign_text_provider_id: string | null;
  model: string;
  size: string;
  aspect_ratio: string;
  quality: IllustrationConfig["quality"];
  output_format: IllustrationConfig["outputFormat"];
  max_attempts: number;
  segment_word_count: number;
  images_per_segment: 1 | 2;
  segment_prompt_mode: IllustrationConfig["segmentPromptMode"];
  refinement_prompt: string;
  art_style: string;
  negative_prompt: string;
  updated_at: Date;
};

type SegmentRow = {
  id: string;
  owner_user_id: string;
  campaign_id: string;
  turn_id: string | null;
  generation_job_id: string | null;
  illustration_set_id: string;
  source_text: string;
  direct_prompt: string;
  resolved_prompt: string;
  character_visual_reference: string;
};

/** Private v3 evidence. NULL and plan-only v2 remain explicit historical branches. */
export type IllustrationTextExecutionSnapshot = Readonly<{
  version: 3;
  state: "prepared";
  ownerUserId: string;
  operationPrompt: string;
  providerType: ResponseContractProviderType;
  requestConfiguration: Readonly<{ httpReferer?: string }>;
  routeBasis: TextExecutionRouteBasis;
  plan: TextExecutionPlan;
  frozenResponseContracts: FrozenResponseContractsV2;
  trustedOperationPrompt: string;
}> | Readonly<{
  version: 2;
  state: "prepared";
  ownerUserId: string;
  operationPrompt: string;
  routeBasis: TextExecutionRouteBasis;
  plan: TextExecutionPlan;
}> | Readonly<{
  version: 3;
  state: "unavailable";
  errorCode: "illustration_text_route_unavailable";
}> | Readonly<{
  version: 2;
  state: "unavailable";
  errorCode: "illustration_text_route_unavailable";
}>;

function hasExactObjectKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  return actual.length === required.length && actual.every((key, index) => key === required[index]);
}

function readIllustrationTextExecutionSnapshot(
  value: unknown,
  claimedOwnerUserId: string,
  claimedProviderProfileId: string,
  operationPrompt: string,
): IllustrationTextExecutionSnapshot | null {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object") throw new Error("The saved illustration text execution snapshot is invalid.");
  const snapshot = value as { version?: unknown; state?: unknown; ownerUserId?: unknown; operationPrompt?: unknown; providerType?: unknown; requestConfiguration?: unknown; routeBasis?: unknown; plan?: unknown; frozenResponseContracts?: unknown; trustedOperationPrompt?: unknown; errorCode?: unknown };
  if (snapshot.version !== 2 && snapshot.version !== 3) throw new Error("The saved illustration text execution snapshot is invalid.");
  if (snapshot.state === "unavailable" && snapshot.errorCode === "illustration_text_route_unavailable"
    && hasExactObjectKeys(snapshot, ["version", "state", "errorCode"])) {
    return { version: snapshot.version, state: "unavailable", errorCode: snapshot.errorCode };
  }
  if (snapshot.state !== "prepared" || typeof snapshot.ownerUserId !== "string" || snapshot.ownerUserId !== claimedOwnerUserId
    || snapshot.operationPrompt !== operationPrompt
    || (snapshot.version === 2 && !hasExactObjectKeys(snapshot, ["version", "state", "ownerUserId", "operationPrompt", "routeBasis", "plan"]))
    || (snapshot.version === 3 && !hasExactObjectKeys(snapshot, ["version", "state", "ownerUserId", "operationPrompt", "providerType", "requestConfiguration", "routeBasis", "plan", "frozenResponseContracts", "trustedOperationPrompt"]))) {
    throw new Error("The saved illustration text execution snapshot is invalid.");
  }
  const routeBasis = textExecutionRouteBasisSchema.parse(snapshot.routeBasis);
  const plan = textExecutionPlanSchema.parse(snapshot.plan);
  const derived = deriveTextExecutionPlan(routeBasis, operationPrompt);
  if (plan.routeBasisHash !== routeBasis.routeBasisHash
    || stableStringify(plan) !== stableStringify(derived)
    || plan.credentialReference !== routeBasis.credentialReference
    || routeBasis.credentialReference !== claimedProviderProfileId) {
    throw new Error("The saved illustration text execution snapshot is invalid.");
  }
  if (snapshot.version === 2) {
    return { version: 2, state: "prepared", ownerUserId: snapshot.ownerUserId, operationPrompt, routeBasis, plan };
  }
  const frozenResponseContracts = readFrozenResponseContractsV2(snapshot.frozenResponseContracts);
  if (snapshot.trustedOperationPrompt !== operationPrompt) throw new Error("The saved illustration text execution snapshot is invalid.");
  const providerType = frozenResponseProviderType(frozenResponseContracts);
  if (snapshot.providerType !== providerType
    || !snapshot.requestConfiguration || typeof snapshot.requestConfiguration !== "object"
    || Array.isArray(snapshot.requestConfiguration)) {
    throw new Error("The saved illustration text execution snapshot is invalid.");
  }
  bindFrozenResponseContractInvocationV2({
    frozen: frozenResponseContracts,
    routeBasis,
    plan,
    invocationKey: "illustration_prompt_refinement:nonstream",
    operation: "illustration_prompt_refinement",
    trustedOperationPrompt: operationPrompt
  });
  const requestConfigurationValue = snapshot.requestConfiguration as { httpReferer?: unknown };
  if (Object.keys(requestConfigurationValue).some((key) => key !== "httpReferer")
    || (requestConfigurationValue.httpReferer !== undefined
      && (typeof requestConfigurationValue.httpReferer !== "string"
        || !requestConfigurationValue.httpReferer.trim()
        || requestConfigurationValue.httpReferer.length > 2_000))) {
    throw new Error("The saved illustration text execution snapshot is invalid.");
  }
  const requestConfiguration = requestConfigurationValue.httpReferer === undefined
    ? {}
    : { httpReferer: requestConfigurationValue.httpReferer };
  return { version: 3, state: "prepared", ownerUserId: snapshot.ownerUserId, operationPrompt, providerType, requestConfiguration, routeBasis, plan, frozenResponseContracts, trustedOperationPrompt: operationPrompt };
}

function validateIllustrationTextExecutionSnapshotForInsert(
  value: IllustrationTextExecutionSnapshot | undefined,
  ownerUserId: string,
): IllustrationTextExecutionSnapshot | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("The illustration text execution snapshot is invalid.");
  const snapshot = value as { state?: unknown; ownerUserId?: unknown; operationPrompt?: unknown; routeBasis?: { credentialReference?: unknown } };
  if (snapshot.state === "unavailable") {
    return readIllustrationTextExecutionSnapshot(value, ownerUserId, "", "") ?? undefined;
  }
  if (snapshot.ownerUserId !== ownerUserId || typeof snapshot.operationPrompt !== "string"
    || !snapshot.operationPrompt.trim() || typeof snapshot.routeBasis?.credentialReference !== "string") {
    throw new Error("The illustration text execution snapshot is invalid.");
  }
  return readIllustrationTextExecutionSnapshot(
    value, ownerUserId, snapshot.routeBasis.credentialReference, snapshot.operationPrompt,
  ) ?? undefined;
}

/**
 * Performs any preset/model discovery before a caller opens its parent Story
 * transaction. A selected native route is never allowed to downgrade into the
 * mutable v1 executor when this preflight cannot produce a durable plan.
 */
export async function prepareIllustrationTextExecution(
  ownerUserId: string,
  campaignId: string,
  config: SegmentConfigRow,
  operationPrompt: string,
  providers: Pick<IllustrationProviderCollaborators, "execution" | "resolution" | "illustrationTextPlans">,
): Promise<IllustrationTextExecutionSnapshot | undefined> {
  const options = providers.illustrationTextPlans;
  if (config.segment_prompt_mode !== "ai_refined") return undefined;
  if (options?.nativePresetPlansEnabled !== true) {
    const selected = await directProvider(providers, ownerUserId, "text", config.campaign_text_provider_id);
    return selected && normalizeTextSelection({ providerType: selected.providerType, providerRole: "text", defaultModel: selected.model }).kind === "openrouter_preset"
      ? { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" }
      : undefined;
  }
  try {
    const selected = await directProvider(providers, ownerUserId, "text", config.campaign_text_provider_id);
    if (!selected) return { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
    const execution = await providers.execution.text(
      { ownerUserId }, selected.providerProfileId, "text", selected.model
    );
    if (!options.preparedExecutor || !options.loadAuthority) {
      return { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
    }
    const prepared = await prepareAuthoringResponseContractExecution({
      ownerUserId,
      execution,
      operationPrompts: { illustrationPromptRefinement: operationPrompt },
      ports: options.ports,
      ...(options.responseFormatCapabilities === undefined ? {} : { responseFormatCapabilities: options.responseFormatCapabilities })
    });
    const providerType = frozenResponseProviderType(prepared.frozenResponseContracts);
    if (execution.providerType !== providerType) throw new Error("Illustration provider type does not match the frozen authority.");
    const plan = prepared.plans.illustrationPromptRefinement;
    if (!plan) throw new Error("Illustration refinement preparation did not produce a frozen route plan.");
    return {
      version: 3,
      state: "prepared",
      ownerUserId,
      operationPrompt,
      providerType,
      requestConfiguration: typeof execution.configuration.httpReferer === "string" ? { httpReferer: execution.configuration.httpReferer } : {},
      routeBasis: prepared.routeBasis,
      plan,
      frozenResponseContracts: prepared.frozenResponseContracts,
      trustedOperationPrompt: prepared.trustedOperationPrompts.illustrationPromptRefinement!
    };
  } catch {
    return { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
  }
}

/** Prepares one campaign route before direct/rebuild/backfill transactions begin. */
export async function prepareCampaignIllustrationTextExecution(
  pool: DatabasePool,
  ownerUserId: string,
  campaignId: string,
  providers: IllustrationProviderCollaborators,
): Promise<IllustrationTextExecutionSnapshot | undefined> {
  let config: SegmentConfigRow;
  try {
    config = await loadConfig(pool, ownerUserId, campaignId);
  } catch {
    return undefined;
  }
  const snapshot = await illustrationPrompts(providers, ownerUserId, campaignId);
  return prepareIllustrationTextExecution(
    ownerUserId,
    campaignId,
    config,
    promptContent(snapshot, "illustration_refinement"),
    providers,
  );
}

export async function loadConfig(client: DatabaseClient | DatabasePool, ownerUserId: string, campaignId: string): Promise<SegmentConfigRow> {
  const campaign = await client.query(
    "SELECT id FROM campaigns WHERE id = $1 AND owner_user_id = $2",
    [campaignId, ownerUserId]
  );
  if (!campaign.rowCount) throw Object.assign(new Error("Campaign not found."), { statusCode: 404 });
  const result = await client.query<SegmentConfigRow>(
    `SELECT config.enabled, config.source_policy, config.matching_scope, config.confidence_profile,
            config.repetition_window, config.provider_profile_id, config.model, config.size,
            config.aspect_ratio, config.quality, config.output_format, config.max_attempts,
            config.segment_word_count, config.images_per_segment, config.segment_prompt_mode, config.refinement_prompt,
            config.art_style, config.negative_prompt,
            config.updated_at, campaigns.image_provider_profile_id AS campaign_image_provider_id,
            campaigns.text_provider_profile_id AS campaign_text_provider_id
       FROM campaign_illustration_configs config
       JOIN campaigns ON campaigns.id = config.campaign_id
        AND campaigns.owner_user_id = config.owner_user_id
      WHERE config.campaign_id = $1 AND config.owner_user_id = $2`,
    [campaignId, ownerUserId]
  );
  const config = result.rows[0];
  if (!config || !config.enabled || config.source_policy === "off") {
    throw Object.assign(new Error("Enable campaign illustrations before generating segment images."), { statusCode: 409 });
  }
  return config;
}

function imageConfig(config: SegmentConfigRow, providerProfileId: string | null, model = config.model) {
  return {
    enabled: true,
    sourcePolicy: config.source_policy,
    matchingScope: config.matching_scope,
    confidenceProfile: config.confidence_profile,
    repetitionWindow: config.repetition_window,
    providerProfileId,
    model,
    size: config.size,
    aspectRatio: config.aspect_ratio,
    quality: config.quality,
    outputFormat: config.output_format,
    maxAttempts: config.max_attempts,
    segmentWordCount: config.segment_word_count,
    imagesPerSegment: config.images_per_segment,
    segmentPromptMode: config.segment_prompt_mode,
    refinementPrompt: config.refinement_prompt.trim() || DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT,
    defaultRefinementPrompt: DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT,
    artStyle: config.art_style,
    negativePrompt: config.negative_prompt,
    defaultNegativePrompt: DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT,
    updatedAt: config.updated_at.toISOString()
  };
}

async function illustrationPrompts(
  providers: Pick<IllustrationProviderCollaborators, "prompts">,
  ownerUserId: string,
  campaignId: string,
) {
  return (await providers.prompts.loadIllustrationPromptSnapshot({ ownerUserId, campaignId })).snapshot;
}

async function directProvider(
  providers: Pick<IllustrationProviderCollaborators, "resolution">,
  ownerUserId: string,
  providerRole: "text" | "image",
  selectedProviderProfileId?: string | null,
  model?: string,
) {
  const resolution = await providers.resolution.resolveDirect({
    ownerUserId,
    providerRole,
    ...(selectedProviderProfileId === undefined ? {} : { selectedProviderProfileId }),
    ...(model === undefined ? {} : { model }),
  });
  return resolution.status === "resolved" ? resolution : null;
}

function isDatabasePool(client: DatabaseClient | DatabasePool): client is DatabasePool {
  return typeof (client as DatabasePool).totalCount === "number";
}

async function lockActiveProvisionalGeneration(
  client: DatabaseClient,
  ownerUserId: string,
  campaignId: string,
  generationJobId: string | null,
  turnId: string | null
): Promise<boolean> {
  if (!generationJobId || turnId) return true;
  const active = await client.query<{ id: string }>(
    `SELECT id FROM generation_jobs
      WHERE id = $1 AND owner_user_id = $2 AND campaign_id = $3
        AND status IN ('assessing', 'generating', 'validating', 'committing')
      FOR UPDATE`,
    [generationJobId, ownerUserId, campaignId]
  );
  return Boolean(active.rows[0]);
}

async function queueSegmentDelivery(
  client: DatabaseClient,
  ownerUserId: string,
  segment: SegmentRow,
  config: SegmentConfigRow,
  prompt: string,
  promptSource: "direct" | "ai_refined" | "ai_fallback",
  providers: IllustrationProviderCollaborators,
  visualReference = segment.character_visual_reference,
  characterReferenceTemplate?: string
) {
  const sanitizedReference = stripMechanicsLeakage(visualReference).text.trim();
  if (!prompt.trim() || containsMechanicsLanguage(prompt) || containsMechanicsLanguage(sanitizedReference)) {
    throw Object.assign(new Error("The segment illustration prompt failed the fiction-only boundary."), { statusCode: 409 });
  }
  const providerPrompt = composeIllustrationProviderPrompt(
    prompt.trim(), sanitizedReference, characterReferenceTemplate, { artStyle: config.art_style }
  );
  if (!await lockActiveProvisionalGeneration(client, ownerUserId, segment.campaign_id, segment.generation_job_id, segment.turn_id)) return false;
  const segmentChanged = await client.query(
    `UPDATE turn_illustration_segments
        SET resolved_prompt = $3, prompt_source = $4, status = 'generating', updated_at = now()
      WHERE id = $1 AND owner_user_id = $2 RETURNING id`,
    [segment.id, ownerUserId, prompt.trim(), promptSource]
  );
  if (!segmentChanged.rows[0]) return false;
  if (promptSource === "ai_fallback") await captureSegmentActivity(client, segment.id, ownerUserId, "illustration_segment.direct_fallback");
  await client.query(
    `UPDATE turn_illustration_sets SET status = 'generating'
      WHERE id = $1 AND owner_user_id = $2 AND status IN ('queued', 'refining')`,
    [segment.illustration_set_id, ownerUserId]
  );
  if (config.source_policy === "library_only" || config.source_policy === "library_then_generate") {
    await client.query(
      `INSERT INTO illustration_resolution_jobs (
         owner_user_id, campaign_id, turn_id, segment_id, source_policy, matching_scope,
         confidence_profile, repetition_window, query_context_snapshot
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (segment_id) WHERE segment_id IS NOT NULL DO NOTHING`,
      [ownerUserId, segment.campaign_id, segment.turn_id, segment.id, config.source_policy,
        config.matching_scope, config.confidence_profile, config.repetition_window,
        JSON.stringify({ imagePrompt: providerPrompt, segmentId: segment.id, segmentTextHash: sha256(segment.source_text) })]
    );
    return true;
  }
  const resolution = await directProvider(
    providers,
    ownerUserId,
    "image",
    config.provider_profile_id || config.campaign_image_provider_id,
    config.model,
  );
  if (!resolution) throw Object.assign(new Error("No enabled image provider is available for segment generation."), { statusCode: 409 });
  const job = await insertImageJob(client, {
    ownerUserId,
    campaignId: segment.campaign_id,
    turnId: segment.turn_id,
    generationJobId: segment.generation_job_id,
    targetType: segment.turn_id ? "turn_illustration" : "streaming_illustration",
    segmentId: segment.id,
    prompt: providerPrompt,
    config: imageConfig(config, resolution.providerProfileId, resolution.model)
  });
  if (!job) throw Object.assign(new Error("The segment image job could not be created."), { statusCode: 409 });
  return true;
}

async function createProvisionalSetInTransaction(
  client: DatabaseClient,
  ownerUserId: string,
  campaignId: string,
  generationJobId: string,
  visualReference?: string
): Promise<string | null> {
  if (!await lockActiveProvisionalGeneration(client, ownerUserId, campaignId, generationJobId, null)) return null;
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM turn_illustration_sets
      WHERE generation_job_id = $1 AND owner_user_id = $2`,
    [generationJobId, ownerUserId]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const config = await loadConfig(client, ownerUserId, campaignId);
  const setResult = await client.query<{ id: string }>(
    `INSERT INTO turn_illustration_sets (
       owner_user_id, campaign_id, generation_job_id, source_text_hash, segment_word_count,
       images_per_segment, prompt_mode, status, character_visual_reference
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'provisional',$8)
     RETURNING id`,
    [ownerUserId, campaignId, generationJobId, sha256("provisional"), config.segment_word_count,
      config.images_per_segment, config.segment_prompt_mode, visualReference || ""]
  );
  return setResult.rows[0]!.id;
}

export async function createProvisionalSet(
  client: DatabaseClient | DatabasePool,
  ownerUserId: string,
  campaignId: string,
  generationJobId: string,
  visualReference?: string
): Promise<string | null> {
  if (isDatabasePool(client)) {
    return withTransaction(client, (transaction) => createProvisionalSetInTransaction(
      transaction, ownerUserId, campaignId, generationJobId, visualReference
    ));
  }
  return createProvisionalSetInTransaction(client, ownerUserId, campaignId, generationJobId, visualReference);
}

async function createProvisionalSegmentInTransaction(
  client: DatabaseClient,
  ownerUserId: string,
  campaignId: string,
  generationJobId: string,
  setId: string,
  segmentData: {
    ordinal: number;
    startOffset: number;
    endOffset: number;
    startWord: number;
    endWord: number;
    wordCount: number;
    text: string;
  },
  config: SegmentConfigRow,
  providers: IllustrationProviderCollaborators,
  visualReference?: string,
  textExecutionSnapshot?: IllustrationTextExecutionSnapshot,
): Promise<boolean> {
  const set = await client.query<{ turn_id: string | null }>(
    "SELECT turn_id FROM turn_illustration_sets WHERE id = $1 AND owner_user_id = $2",
    [setId, ownerUserId]
  );
  if (!set.rows[0] || !await lockActiveProvisionalGeneration(client, ownerUserId, campaignId, generationJobId, set.rows[0].turn_id)) return false;
  const promptSnapshot = promptSnapshotForTextExecution(
    await illustrationPrompts(providers, ownerUserId, campaignId), textExecutionSnapshot,
  );
  const sanitizedSegment = stripMechanicsLeakage(segmentData.text).text;
  if (!sanitizedSegment) return false; // Silent skip if no fiction text

  const directPrompt = directIllustrationPrompt(
    sanitizedSegment,
    providers.promptTools.content(promptSnapshot, "illustration_direct")
  );

  const segmentResult = await client.query<SegmentRow>(
    `INSERT INTO turn_illustration_segments (
       owner_user_id, illustration_set_id, campaign_id, generation_job_id, ordinal,
       start_offset, end_offset, start_word, end_word, source_text, source_text_hash,
       direct_prompt, resolved_prompt, prompt_source, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'direct',$14)
     ON CONFLICT (illustration_set_id, ordinal) DO NOTHING
     RETURNING id, owner_user_id, campaign_id, turn_id, illustration_set_id,
               source_text, direct_prompt, resolved_prompt, $15::text AS character_visual_reference`,
    [ownerUserId, setId, campaignId, generationJobId, segmentData.ordinal, segmentData.startOffset, segmentData.endOffset,
      segmentData.startWord, segmentData.endWord, segmentData.text, sha256(segmentData.text), directPrompt,
      config.segment_prompt_mode === "direct" ? directPrompt : "",
      config.segment_prompt_mode === "ai_refined" ? "refining" : "queued", visualReference || ""]
  );
  const segment = segmentResult.rows[0];
  if (!segment) return true; // Already exists
  if (config.segment_prompt_mode === "ai_refined") await captureSegmentActivity(client, segment.id, ownerUserId, "illustration_segment.refining");

  if (config.segment_prompt_mode === "direct" || textExecutionSnapshot?.state === "unavailable") {
    const providerPrompt = composeIllustrationProviderPrompt(
      directPrompt.trim(),
      (visualReference || "").trim(),
      providers.promptTools.content(promptSnapshot, "illustration_character_reference"),
      { artStyle: config.art_style }
    );
    await client.query(
      `UPDATE turn_illustration_segments
          SET resolved_prompt = $3, status = 'generating', updated_at = now()
        WHERE id = $1 AND owner_user_id = $2`,
      [segment.id, ownerUserId, directPrompt.trim()]
    );
    if (config.segment_prompt_mode === "ai_refined") await captureSegmentActivity(client, segment.id, ownerUserId, "illustration_segment.direct_fallback");
    const imageProvider = await directProvider(
      providers, ownerUserId, "image", config.provider_profile_id || config.campaign_image_provider_id, config.model,
    );
    if (imageProvider) {
      await insertImageJob(client, {
        ownerUserId,
        campaignId,
        generationJobId, // New field needed in insertImageJob
        targetType: "streaming_illustration",
        segmentId: segment.id,
        prompt: providerPrompt,
        config: imageConfig(config, imageProvider.providerProfileId, imageProvider.model)
      });
    }
  } else {
    // ai_refined
    const textProvider = frozenTextProvider(textExecutionSnapshot) ?? await directProvider(
      providers, ownerUserId, "text", config.campaign_text_provider_id,
    );
    if (textProvider) {
      await client.query(
      `INSERT INTO illustration_prompt_jobs (
           owner_user_id, campaign_id, generation_job_id, segment_id, provider_profile_id, requested_model,
           prompt_snapshot, text_execution_snapshot
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (segment_id) DO NOTHING`,
        [ownerUserId, campaignId, generationJobId, segment.id, textProvider.providerProfileId, textProvider.model,
          JSON.stringify(promptSnapshot), textExecutionSnapshot ? JSON.stringify(textExecutionSnapshot) : null]
      );
    }
  }
  return true;
}

export async function createProvisionalSegment(
  client: DatabaseClient | DatabasePool,
  ownerUserId: string,
  campaignId: string,
  generationJobId: string,
  setId: string,
  segmentData: {
    ordinal: number;
    startOffset: number;
    endOffset: number;
    startWord: number;
    endWord: number;
    wordCount: number;
    text: string;
  },
  config: SegmentConfigRow,
  providers: IllustrationProviderCollaborators,
  visualReference?: string,
  suppliedTextExecutionSnapshot?: IllustrationTextExecutionSnapshot,
): Promise<boolean> {
  if (isDatabasePool(client)) {
    const promptSnapshot = await illustrationPrompts(providers, ownerUserId, campaignId);
    const textExecutionSnapshot = suppliedTextExecutionSnapshot ?? await prepareIllustrationTextExecution(
      ownerUserId, campaignId, config, promptContent(promptSnapshot, "illustration_refinement"), providers,
    );
    return withTransaction(client, (transaction) => createProvisionalSegmentInTransaction(
      transaction, ownerUserId, campaignId, generationJobId, setId, segmentData, config, providers, visualReference,
      textExecutionSnapshot
    ));
  }
  return createProvisionalSegmentInTransaction(
    client, ownerUserId, campaignId, generationJobId, setId, segmentData, config, providers, visualReference,
    suppliedTextExecutionSnapshot,
  );
}

export async function promoteProvisionalSet(
  client: DatabaseClient | DatabasePool,
  ownerUserId: string,
  generationJobId: string,
  turnId: string,
  campaignId: string,
  finalNarration: string,
  config: SegmentConfigRow,
  providers: IllustrationProviderCollaborators,
  visualReference?: string,
  textExecutionSnapshot?: IllustrationTextExecutionSnapshot,
): Promise<void> {
  if (isDatabasePool(client)) {
    return withTransaction(client, (transaction) => promoteProvisionalSet(
      transaction, ownerUserId, generationJobId, turnId, campaignId, finalNarration,
      config, providers, visualReference, textExecutionSnapshot
    ));
  }
  const parent = await client.query<{ text_execution_snapshot: unknown | null }>(
    `SELECT streaming_segments_state->'illustrationTextExecutionSnapshot' AS text_execution_snapshot
       FROM generation_jobs WHERE id=$1 AND owner_user_id=$2 AND campaign_id=$3 FOR SHARE`,
    [generationJobId, ownerUserId, campaignId]
  );
  if (!parent.rows[0]) throw new Error("The generation text execution snapshot is unavailable.");
  const frozen = parent.rows[0].text_execution_snapshot == null ? undefined
    : validateIllustrationTextExecutionSnapshotForInsert(
      parent.rows[0].text_execution_snapshot as IllustrationTextExecutionSnapshot, ownerUserId
    );
  const child = validateIllustrationTextExecutionSnapshotForInsert(textExecutionSnapshot, ownerUserId);
  if (stableStringify(frozen) !== stableStringify(child)) {
    throw new Error("Illustration children must copy the generation text execution snapshot.");
  }
  const pieces = segmentIllustrationText(finalNarration, config.segment_word_count);
  // Streamed segments are cut from narration before validation. A scene
  // rewrite or retry can replace that text, and rejected narration must never
  // be illustrated, so a diverged set is superseded and rebuilt from the
  // accepted narration.
  const provisional = await client.query<{ id: string }>(
    `SELECT id FROM turn_illustration_sets
      WHERE generation_job_id = $1 AND owner_user_id = $2 AND campaign_id = $3
        AND turn_id IS NULL AND is_active AND status NOT IN ('orphaned', 'superseded')
      FOR UPDATE`,
    [generationJobId, ownerUserId, campaignId]
  );
  if (!provisional.rows[0]) return;
  if (!await alignStreamedSegments(client, ownerUserId, provisional.rows[0].id, finalNarration, pieces)) {
    await supersedeProvisionalSet(client, ownerUserId, provisional.rows[0].id);
    await createTurnSet(client, ownerUserId, turnId, "missing", providers, textExecutionSnapshot, generationJobId);
    await bindStreamedChildrenToTurn(client, ownerUserId, generationJobId, turnId);
    return;
  }
  const setResult = await client.query<{ id: string, character_visual_reference: string }>(
    `UPDATE turn_illustration_sets
        SET turn_id = $3, status = CASE WHEN status = 'provisional' THEN $4 ELSE status END, source_text_hash = $5
      WHERE generation_job_id = $1 AND owner_user_id = $2 AND campaign_id = $6
        AND turn_id IS NULL AND is_active AND status NOT IN ('orphaned', 'superseded')
      RETURNING id, character_visual_reference`,
    [generationJobId, ownerUserId, turnId, config.segment_prompt_mode === "ai_refined" ? "refining" : "queued", sha256(finalNarration), campaignId]
  );
  if (!setResult.rows[0]) return;
  const setId = setResult.rows[0].id;
  const dbVisualReference = setResult.rows[0].character_visual_reference;

  // Segment any remaining text
  const existingSegments = await client.query<{ ordinal: number }>(
    `SELECT ordinal FROM turn_illustration_segments
      WHERE illustration_set_id = $1 AND owner_user_id = $2`,
    [setId, ownerUserId]
  );
  const existingOrdinals = new Set(existingSegments.rows.map(r => r.ordinal));

  for (const piece of pieces) {
    if (!isIllustrationSegmentEligible(piece, config.segment_word_count)) continue;
    if (!existingOrdinals.has(piece.ordinal)) {
      await createProvisionalSegment(
        client, ownerUserId, campaignId, generationJobId, setId, piece, config, providers,
        visualReference || dbVisualReference, textExecutionSnapshot,
      );
    }
  }

  // The final segmentation pass may create children after promotion. Bind all
  // streaming children only after that pass so no prompt or segment remains
  // provisional while its set is attached to the accepted turn.
  await bindStreamedChildrenToTurn(client, ownerUserId, generationJobId, turnId);
}

function comparableFiction(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * Returns false when any streamed segment is not accepted narration. Segments
 * that differ from the accepted text only in whitespace take the accepted
 * offsets so they still point at the turn's own narration.
 */
async function alignStreamedSegments(
  client: DatabaseClient,
  ownerUserId: string,
  setId: string,
  finalNarration: string,
  pieces: ReturnType<typeof segmentIllustrationText>,
): Promise<boolean> {
  const streamed = await client.query<{ id: string; ordinal: number; start_offset: number; end_offset: number; source_text: string }>(
    `SELECT id, ordinal, start_offset, end_offset, source_text FROM turn_illustration_segments
      WHERE illustration_set_id = $1 AND owner_user_id = $2 ORDER BY ordinal FOR UPDATE`,
    [setId, ownerUserId]
  );
  const realigned: Array<{ id: string; piece: (typeof pieces)[number] }> = [];
  for (const segment of streamed.rows) {
    if (finalNarration.slice(segment.start_offset, segment.end_offset) === segment.source_text) continue;
    const piece = pieces[segment.ordinal];
    if (!piece || comparableFiction(piece.text) !== comparableFiction(segment.source_text)) return false;
    realigned.push({ id: segment.id, piece });
  }
  for (const { id, piece } of realigned) {
    await client.query(
      `UPDATE turn_illustration_segments
          SET start_offset = $3, end_offset = $4, start_word = $5, end_word = $6,
              source_text = $7, source_text_hash = $8, updated_at = now()
        WHERE id = $1 AND owner_user_id = $2`,
      [id, ownerUserId, piece.startOffset, piece.endOffset, piece.startWord, piece.endWord, piece.text, sha256(piece.text)]
    );
  }
  return true;
}

/** Stops every unfinished child of a set whose source text was not accepted. */
async function supersedeProvisionalSet(client: DatabaseClient, ownerUserId: string, setId: string) {
  const cancelledImages = await client.query<{ id: string }>(
    `UPDATE image_jobs jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
            error_code = 'narration_superseded', error_message = 'The streamed narration was replaced before acceptance.',
            completed_at = now(), updated_at = now()
       FROM turn_illustration_segments segments
      WHERE jobs.segment_id = segments.id AND jobs.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = $1 AND segments.owner_user_id = $2
        AND jobs.status IN ('queued', 'generating', 'provider_pending', 'downloading')
      RETURNING jobs.id`,
    [setId, ownerUserId]
  );
  for (const image of cancelledImages.rows) await captureImageActivity(client, image.id, ownerUserId, "image.cancelled");
  await client.query(
    `UPDATE illustration_prompt_jobs prompts SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
            error_code = 'narration_superseded', error_message = 'The streamed narration was replaced before acceptance.',
            completed_at = now(), updated_at = now()
       FROM turn_illustration_segments segments
      WHERE prompts.segment_id = segments.id AND prompts.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = $1 AND segments.owner_user_id = $2
        AND prompts.status IN ('queued', 'refining', 'recoverable')`,
    [setId, ownerUserId]
  );
  await client.query(
    `DELETE FROM asset_references refs USING illustration_resolution_jobs resolutions, turn_illustration_segments segments
      WHERE resolutions.segment_id = segments.id AND resolutions.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = $1 AND segments.owner_user_id = $2
        AND refs.owner_user_id = segments.owner_user_id AND refs.campaign_id = segments.campaign_id
        AND refs.asset_id = resolutions.selected_asset_id AND refs.turn_id IS NULL
        AND refs.asset_role = 'turn_illustration'`,
    [setId, ownerUserId]
  );
  await client.query(
    `UPDATE illustration_resolution_jobs resolutions SET status = 'cancelled', reason_code = 'narration_superseded',
            lease_owner = NULL, lease_expires_at = NULL, completed_at = now(), updated_at = now()
       FROM turn_illustration_segments segments
      WHERE resolutions.segment_id = segments.id AND resolutions.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = $1 AND segments.owner_user_id = $2
        AND resolutions.status IN ('queued', 'matching', 'recoverable', 'generation_queued')`,
    [setId, ownerUserId]
  );
  await client.query(
    `UPDATE turn_illustration_sets SET is_active = false, status = 'superseded'
      WHERE id = $1 AND owner_user_id = $2`,
    [setId, ownerUserId]
  );
}

async function bindStreamedChildrenToTurn(
  client: DatabaseClient,
  ownerUserId: string,
  generationJobId: string,
  turnId: string,
) {
  await client.query(
    `UPDATE turn_illustration_segments SET turn_id = $3
      WHERE generation_job_id = $1 AND owner_user_id = $2`,
    [generationJobId, ownerUserId, turnId]
  );
  await client.query(
    `UPDATE image_jobs SET turn_id = $3, target_type = 'turn_illustration'
      WHERE generation_job_id = $1 AND owner_user_id = $2 AND target_type = 'streaming_illustration'`,
    [generationJobId, ownerUserId, turnId]
  );
  await client.query(
    `UPDATE illustration_prompt_jobs SET turn_id = $3
      WHERE generation_job_id = $1 AND owner_user_id = $2`,
    [generationJobId, ownerUserId, turnId]
  );
  // Library reuse counts references by turn. Streamed matches were recorded
  // before the turn existed and would otherwise escape the repetition window.
  await client.query(
    `UPDATE asset_references refs SET turn_id = $3
       FROM illustration_resolution_jobs resolutions
       JOIN turn_illustration_segments segments
         ON segments.id = resolutions.segment_id AND segments.owner_user_id = resolutions.owner_user_id
      WHERE segments.generation_job_id = $1 AND segments.owner_user_id = $2
        AND refs.owner_user_id = segments.owner_user_id AND refs.campaign_id = segments.campaign_id
        AND refs.asset_id = resolutions.selected_asset_id AND refs.turn_id IS NULL
        AND refs.asset_role = 'turn_illustration'
        AND NOT EXISTS (
          SELECT 1 FROM asset_references bound
           WHERE bound.owner_user_id = refs.owner_user_id AND bound.asset_id = refs.asset_id
             AND bound.campaign_id = refs.campaign_id AND bound.turn_id = $3 AND bound.asset_role = refs.asset_role
        )`,
    [generationJobId, ownerUserId, turnId]
  );
  await client.query(
    `UPDATE illustration_resolution_jobs resolutions SET turn_id = $3
       FROM turn_illustration_segments segments
      WHERE resolutions.segment_id = segments.id AND resolutions.owner_user_id = segments.owner_user_id
        AND segments.generation_job_id = $1 AND segments.owner_user_id = $2 AND resolutions.turn_id IS NULL`,
    [generationJobId, ownerUserId, turnId]
  );
}

export async function orphanProvisionalSet(
  client: DatabaseClient | DatabasePool,
  ownerUserId: string,
  generationJobId: string
) {
  await client.query(
    `UPDATE turn_illustration_sets SET status = 'orphaned'
      WHERE generation_job_id = $1 AND owner_user_id = $2 AND status = 'provisional'`,
    [generationJobId, ownerUserId]
  );
}

async function createTurnSet(
  client: DatabaseClient,
  ownerUserId: string,
  turnId: string,
  mode: "missing" | "rebuild",
  providers: IllustrationProviderCollaborators,
  textExecutionSnapshot?: IllustrationTextExecutionSnapshot,
  suppliedGenerationJobId?: string,
) {
  const turnResult = await client.query<{
    campaign_id: string;
    turn_number: number;
    narration: string;
  }>(
    `SELECT turns.campaign_id, turns.turn_number, turns.narration
       FROM turns JOIN campaigns
         ON campaigns.id = turns.campaign_id AND campaigns.owner_user_id = turns.owner_user_id
      WHERE turns.id = $1 AND turns.owner_user_id = $2 FOR SHARE OF turns, campaigns`,
    [turnId, ownerUserId]
  );
  const turn = turnResult.rows[0];
  if (!turn) throw Object.assign(new Error("Accepted turn not found."), { statusCode: 404 });
  const active = await client.query<{ id: string }>(
    `SELECT id FROM turn_illustration_sets
      WHERE turn_id = $1 AND owner_user_id = $2 AND is_active = true
      FOR UPDATE`,
    [turnId, ownerUserId]
  );
  if (active.rows[0] && mode === "missing") return { setId: active.rows[0].id, duplicate: true, segmentCount: 0 };
  const generationParents = suppliedGenerationJobId
    ? await client.query<{ id: string; parent_snapshot: unknown | null }>(
      `SELECT id, streaming_segments_state->'illustrationTextExecutionSnapshot' AS parent_snapshot
         FROM generation_jobs
        WHERE id=$1 AND owner_user_id=$2 AND campaign_id=$3 AND expected_turn_number=$4
          AND status IN ('committing','completed') AND (result_turn_id IS NULL OR result_turn_id=$5)
        FOR SHARE`,
      [suppliedGenerationJobId, ownerUserId, turn.campaign_id, turn.turn_number, turnId]
    )
    : await client.query<{ id: string; parent_snapshot: unknown | null }>(
      `SELECT id, streaming_segments_state->'illustrationTextExecutionSnapshot' AS parent_snapshot
         FROM generation_jobs
        WHERE result_turn_id=$1 AND owner_user_id=$2 AND campaign_id=$3 AND status='completed'
        ORDER BY completed_at DESC NULLS LAST, id
        LIMIT 2 FOR SHARE`,
      [turnId, ownerUserId, turn.campaign_id]
    );
  if (suppliedGenerationJobId && generationParents.rows.length !== 1) {
    throw new Error("The accepted illustration generation parent is invalid.");
  }
  if (!suppliedGenerationJobId && generationParents.rows.length > 1) {
    throw new Error("The accepted illustration generation parent is ambiguous.");
  }
  const generationParent = generationParents.rows[0];
  const generationJobId = generationParent?.id;
  const validatedTextExecutionSnapshot = validateIllustrationTextExecutionSnapshotForInsert(
    textExecutionSnapshot, ownerUserId,
  );
  if (generationParent?.parent_snapshot !== null && generationParent?.parent_snapshot !== undefined) {
    const validatedParentSnapshot = validateIllustrationTextExecutionSnapshotForInsert(
      generationParent.parent_snapshot as IllustrationTextExecutionSnapshot, ownerUserId,
    );
    if (stableStringify(validatedTextExecutionSnapshot) !== stableStringify(validatedParentSnapshot)) {
      throw new Error("Illustration children must copy the generation text execution snapshot.");
    }
  }
  const config = await loadConfig(client, ownerUserId, turn.campaign_id);
  const promptSnapshot = promptSnapshotForTextExecution(
    await illustrationPrompts(providers, ownerUserId, turn.campaign_id), validatedTextExecutionSnapshot,
  );
  const visualReference = await readTurnVisualReference(client, { ownerUserId, campaignId: turn.campaign_id }, { turnId });
  if (active.rows[0]) {
    await client.query(
      `UPDATE turn_illustration_sets SET is_active = false, status = 'superseded'
        WHERE id = $1 AND owner_user_id = $2`,
      [active.rows[0].id, ownerUserId]
    );
  }
  const pieces = segmentIllustrationText(turn.narration, config.segment_word_count);
  if (!pieces.length) throw Object.assign(new Error("Accepted turn narration is empty."), { statusCode: 409 });
  const setResult = await client.query<{ id: string }>(
    `INSERT INTO turn_illustration_sets (
       owner_user_id, campaign_id, turn_id, generation_job_id, source_text_hash, segment_word_count,
       images_per_segment, prompt_mode, status, character_visual_reference
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING id`,
    [ownerUserId, turn.campaign_id, turnId, generationJobId ?? null, sha256(turn.narration), config.segment_word_count,
      config.images_per_segment, config.segment_prompt_mode,
      config.segment_prompt_mode === "ai_refined" ? "refining" : "queued", visualReference]
  );
  const setId = setResult.rows[0]!.id;
  const eligiblePieces = pieces.filter((piece) => isIllustrationSegmentEligible(piece, config.segment_word_count));
  for (const piece of eligiblePieces) {
    const sanitizedSegment = stripMechanicsLeakage(piece.text).text;
    if (!sanitizedSegment) {
      throw Object.assign(new Error("A segment contains no fiction-only text suitable for illustration."), { statusCode: 409 });
    }
    const directPrompt = directIllustrationPrompt(
      sanitizedSegment,
      providers.promptTools.content(promptSnapshot, "illustration_direct")
    );
    const segmentResult = await client.query<SegmentRow>(
      `INSERT INTO turn_illustration_segments (
         owner_user_id, illustration_set_id, campaign_id, turn_id, generation_job_id, ordinal,
         start_offset, end_offset, start_word, end_word, source_text, source_text_hash,
         direct_prompt, resolved_prompt, prompt_source, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'direct',$15)
       RETURNING id, owner_user_id, campaign_id, turn_id, illustration_set_id,
                 source_text, direct_prompt, resolved_prompt, $16::text AS character_visual_reference`,
      [ownerUserId, setId, turn.campaign_id, turnId, generationJobId ?? null, piece.ordinal, piece.startOffset, piece.endOffset,
        piece.startWord, piece.endWord, piece.text, sha256(piece.text), directPrompt,
        config.segment_prompt_mode === "direct" ? directPrompt : "",
        config.segment_prompt_mode === "ai_refined" ? "refining" : "queued", visualReference]
    );
    const segment = segmentResult.rows[0]!;
    if (config.segment_prompt_mode === "ai_refined") await captureSegmentActivity(client, segment.id, ownerUserId, "illustration_segment.refining");
    if (config.segment_prompt_mode === "direct") {
      await queueSegmentDelivery(
        client, ownerUserId, segment, config, directPrompt, "direct",
        providers,
        segment.character_visual_reference,
        providers.promptTools.content(promptSnapshot, "illustration_character_reference")
      );
      continue;
    }
    const textProvider = validatedTextExecutionSnapshot?.state === "unavailable"
      ? null
      : frozenTextProvider(validatedTextExecutionSnapshot) ?? await directProvider(
        providers, ownerUserId, "text", config.campaign_text_provider_id,
      );
    if (!textProvider) {
      await queueSegmentDelivery(
        client, ownerUserId, segment, config, directPrompt, "ai_fallback",
        providers,
        segment.character_visual_reference,
        providers.promptTools.content(promptSnapshot, "illustration_character_reference")
      );
      continue;
    }
    await client.query(
      `INSERT INTO illustration_prompt_jobs (
         owner_user_id, campaign_id, turn_id, generation_job_id, segment_id, provider_profile_id,
         requested_model, max_attempts, prompt_snapshot, text_execution_snapshot
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [ownerUserId, turn.campaign_id, turnId, generationJobId ?? null, segment.id, textProvider.providerProfileId,
        textProvider.model, config.max_attempts, JSON.stringify(promptSnapshot),
        validatedTextExecutionSnapshot ? JSON.stringify(validatedTextExecutionSnapshot) : null]
    );
  }
  return { setId, duplicate: false, segmentCount: eligiblePieces.length };
}

export async function generateTurnIllustrationSegments(
  pool: DatabasePool,
  turnId: string,
  request: IllustrationSegmentRequest,
  providers: IllustrationProviderCollaborators,
) {
  const ownerUserId = await initialOwnerId(pool);
  const turn = await pool.query<{ campaign_id: string }>(
    "SELECT campaign_id FROM turns WHERE id = $1 AND owner_user_id = $2",
    [turnId, ownerUserId]
  );
  const campaignId = turn.rows[0]?.campaign_id;
  // A missing-mode replay is a no-op. Check it before native route discovery:
  // a duplicate must not refresh mutable preset metadata merely to return the
  // already durable set. The transaction path below still owns the race.
  if (campaignId && request.mode === "missing") {
    const active = await pool.query<{ id: string }>(
      `SELECT id FROM turn_illustration_sets
        WHERE turn_id = $1 AND owner_user_id = $2 AND is_active = true`,
      [turnId, ownerUserId]
    );
    if (active.rows[0]) return { setId: active.rows[0].id, duplicate: true, segmentCount: 0 };
  }
  const textExecutionSnapshot = campaignId
    ? await prepareCampaignIllustrationTextExecution(pool, ownerUserId, campaignId, providers)
    : undefined;
  return withTransaction(pool, (client) => createTurnSet(
    client, ownerUserId, turnId, request.mode, providers, textExecutionSnapshot
  ));
}

export async function enqueueAcceptedTurnIllustrationSegments(
  client: DatabaseClient,
  ownerUserId: string,
  campaignId: string,
  turnId: string,
  providers: IllustrationProviderCollaborators,
  textExecutionSnapshot?: IllustrationTextExecutionSnapshot,
  generationJobId?: string,
) {
  const enabled = await client.query(
    `SELECT 1 FROM campaign_illustration_configs
      WHERE campaign_id = $1 AND owner_user_id = $2 AND enabled = true AND source_policy <> 'off'`,
    [campaignId, ownerUserId]
  );
  if (!enabled.rows[0]) return null;
  return createTurnSet(client, ownerUserId, turnId, "missing", providers, textExecutionSnapshot, generationJobId);
}

export async function previewIllustrationBackfill(
  pool: DatabasePool | DatabaseClient,
  campaignId: string,
  mode: "missing" | "rebuild"
) {
  const ownerUserId = await initialOwnerId(pool);
  const config = await loadConfig(pool, ownerUserId, campaignId);
  const turns = await pool.query<{ id: string; narration: string; has_set: boolean }>(
    `SELECT turns.id, turns.narration,
            EXISTS (
              SELECT 1 FROM turn_illustration_sets sets
               WHERE sets.turn_id = turns.id AND sets.owner_user_id = turns.owner_user_id AND sets.is_active
            ) AS has_set
       FROM turns
      WHERE turns.campaign_id = $1 AND turns.owner_user_id = $2
      ORDER BY turns.turn_number`,
    [campaignId, ownerUserId]
  );
  const affected = turns.rows.filter((turn) => mode === "rebuild" || !turn.has_set);
  const segmentCount = affected.reduce(
    (count, turn) => count + segmentIllustrationText(turn.narration, config.segment_word_count)
      .filter((piece) => isIllustrationSegmentEligible(piece, config.segment_word_count)).length,
    0
  );
  return {
    campaignId,
    mode,
    turnCount: affected.length,
    segmentCount,
    imageCount: segmentCount * config.images_per_segment,
    providerRequestCount: segmentCount,
    refinementCallCount: config.segment_prompt_mode === "ai_refined" ? segmentCount : 0,
    configUpdatedAt: config.updated_at.toISOString(),
    totalCampaignTurns: turns.rows.length,
    settings: {
      segmentWordCount: config.segment_word_count,
      imagesPerSegment: config.images_per_segment,
      segmentPromptMode: config.segment_prompt_mode
    }
  };
}

export async function enqueueIllustrationBackfill(
  pool: DatabasePool,
  campaignId: string,
  request: IllustrationBackfillRequest,
  providers: IllustrationProviderCollaborators,
) {
  const ownerUserId = await initialOwnerId(pool);
  const existing = await pool.query(
    `SELECT id, status, estimated_turns AS "turnCount", estimated_segments AS "segmentCount",
            estimated_images AS "imageCount", queued_sets AS "queuedSets"
       FROM illustration_backfill_jobs
      WHERE campaign_id = $1 AND owner_user_id = $2 AND idempotency_key = $3`,
    [campaignId, ownerUserId, request.idempotencyKey]
  );
  if (existing.rows[0]) return { ...existing.rows[0], duplicate: true };
  const textExecutionSnapshot = await prepareCampaignIllustrationTextExecution(pool, ownerUserId, campaignId, providers);
  return withTransaction(pool, async (client) => {
    const duplicate = await client.query(
      `SELECT id, status, estimated_turns AS "turnCount", estimated_segments AS "segmentCount",
              estimated_images AS "imageCount", queued_sets AS "queuedSets"
         FROM illustration_backfill_jobs
        WHERE campaign_id = $1 AND owner_user_id = $2 AND idempotency_key = $3`,
      [campaignId, ownerUserId, request.idempotencyKey]
    );
    if (duplicate.rows[0]) return { ...duplicate.rows[0], duplicate: true };
    const preview = await previewIllustrationBackfill(client, campaignId, request.mode);
    if (preview.configUpdatedAt !== request.expectedConfigUpdatedAt || preview.totalCampaignTurns !== request.expectedTurnCount) {
      throw Object.assign(new Error("Campaign turns or illustration settings changed after the estimate. Review the updated estimate."), { statusCode: 409 });
    }
    const turns = await client.query<{ id: string }>(
      `SELECT turns.id FROM turns
        WHERE turns.campaign_id = $1 AND turns.owner_user_id = $2
          AND ($3 = 'rebuild' OR NOT EXISTS (
            SELECT 1 FROM turn_illustration_sets sets
             WHERE sets.turn_id = turns.id AND sets.owner_user_id = turns.owner_user_id AND sets.is_active
          ))
        ORDER BY turns.turn_number`,
      [campaignId, ownerUserId, request.mode]
    );
    let queuedSets = 0;
    for (const turn of turns.rows) {
      const queued = await createTurnSet(client, ownerUserId, turn.id, request.mode, providers, textExecutionSnapshot);
      if (!queued.duplicate) queuedSets += 1;
    }
    const inserted = await client.query(
      `INSERT INTO illustration_backfill_jobs (
         owner_user_id, campaign_id, idempotency_key, mode, status, config_snapshot,
         estimated_turns, estimated_segments, estimated_images, queued_sets, completed_at
       ) VALUES ($1,$2,$3,$4,'completed',$5,$6,$7,$8,$9,now())
       RETURNING id, status, estimated_turns AS "turnCount", estimated_segments AS "segmentCount",
                 estimated_images AS "imageCount", queued_sets AS "queuedSets"`,
      [ownerUserId, campaignId, request.idempotencyKey, request.mode, JSON.stringify(preview.settings),
        preview.turnCount, preview.segmentCount, preview.imageCount, queuedSets]
    );
    return { ...inserted.rows[0], duplicate: false };
  });
}

export async function listCampaignIllustrationSegments(pool: DatabasePool, campaignId: string) {
  const ownerUserId = await initialOwnerId(pool);
  const campaign = await pool.query(
    "SELECT id FROM campaigns WHERE id = $1 AND owner_user_id = $2",
    [campaignId, ownerUserId]
  );
  if (!campaign.rowCount) throw Object.assign(new Error("Campaign not found."), { statusCode: 404 });
  const rows = await pool.query(
    `SELECT sets.id AS "setId", sets.turn_id AS "turnId", sets.status AS "setStatus",
            sets.segment_word_count AS "segmentWordCount", sets.images_per_segment AS "imagesPerSegment",
            sets.prompt_mode AS "promptMode", segments.id, segments.ordinal,
            segments.start_offset AS "startOffset", segments.end_offset AS "endOffset",
            segments.start_word AS "startWord", segments.end_word AS "endWord",
            segments.source_text AS "text", segments.status, segments.prompt_source AS "promptSource",
            segments.direct_prompt AS "directPrompt", segments.resolved_prompt AS "resolvedPrompt",
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'assetId', assets.asset_id,
                'url', '/api/v1/assets/' || assets.asset_id::text,
                'variantIndex', assets.variant_index,
                'prompt', COALESCE(asset_jobs.prompt, segments.resolved_prompt, segments.direct_prompt),
                'providerType', asset_jobs.provider_type,
                'model', asset_jobs.requested_model,
                'createdAt', assets.created_at,
                'selectionReason', resolutions.reason_code,
                'matchScore', resolutions.selected_score::float8,
                'matchThreshold', resolutions.resolved_threshold::float8,
                'matchingAlgorithm', resolutions.matching_algorithm_version
              ) ORDER BY assets.variant_index)
                FROM turn_illustration_segment_assets assets
                LEFT JOIN image_jobs asset_jobs
                  ON asset_jobs.id = assets.image_job_id AND asset_jobs.owner_user_id = assets.owner_user_id
                LEFT JOIN LATERAL (
                  SELECT resolution.reason_code, resolution.selected_score,
                         resolution.resolved_threshold, resolution.matching_algorithm_version
                    FROM illustration_resolution_jobs resolution
                   WHERE resolution.segment_id = segments.id
                     AND resolution.owner_user_id = segments.owner_user_id
                     AND resolution.selected_asset_id = assets.asset_id
                   ORDER BY resolution.created_at DESC LIMIT 1
                ) resolutions ON true
               WHERE assets.segment_id = segments.id AND assets.owner_user_id = segments.owner_user_id
            ), '[]'::jsonb) AS variants,
            jobs.id AS "imageJobId", jobs.status AS "imageJobStatus",
            jobs.provider_status AS "providerStatus", jobs.provider_progress AS "providerProgress",
            jobs.error_message AS "errorMessage",
            prompts.status AS "promptJobStatus"
       FROM turn_illustration_sets sets
       JOIN turn_illustration_segments segments
         ON segments.illustration_set_id = sets.id AND segments.owner_user_id = sets.owner_user_id
       LEFT JOIN LATERAL (
         SELECT image_jobs.id, image_jobs.status, image_jobs.provider_status,
                image_jobs.provider_progress, image_jobs.error_message
           FROM image_jobs
          WHERE image_jobs.segment_id = segments.id AND image_jobs.owner_user_id = segments.owner_user_id
          ORDER BY image_jobs.created_at DESC LIMIT 1
       ) jobs ON true
       LEFT JOIN illustration_prompt_jobs prompts
         ON prompts.segment_id = segments.id AND prompts.owner_user_id = segments.owner_user_id
      WHERE sets.campaign_id = $1 AND sets.owner_user_id = $2 AND sets.is_active
        AND sets.turn_id IS NOT NULL AND segments.turn_id = sets.turn_id
        AND sets.status NOT IN ('orphaned', 'superseded')
      ORDER BY sets.turn_id, segments.ordinal`,
    [campaignId, ownerUserId]
  );
  return { segments: rows.rows };
}

export async function regenerateSegmentIllustration(
  pool: DatabasePool,
  segmentId: string,
  request: IllustrationSegmentImageRequest,
  providers: IllustrationProviderCollaborators,
) {
  const ownerUserId = await initialOwnerId(pool);
  return withTransaction(pool, async (client) => {
    const result = await client.query<SegmentRow & { images_per_segment: 1 | 2 }>(
      `SELECT segments.id, segments.owner_user_id, segments.campaign_id, segments.turn_id,
              segments.generation_job_id,
              segments.illustration_set_id, segments.source_text, segments.direct_prompt,
              segments.resolved_prompt, sets.images_per_segment, sets.character_visual_reference
         FROM turn_illustration_segments segments
         JOIN turn_illustration_sets sets
           ON sets.id = segments.illustration_set_id AND sets.owner_user_id = segments.owner_user_id
         JOIN turns ON turns.id = segments.turn_id AND turns.owner_user_id = segments.owner_user_id
         JOIN campaigns ON campaigns.id = segments.campaign_id AND campaigns.owner_user_id = segments.owner_user_id
        WHERE segments.id = $1 AND segments.owner_user_id = $2 AND sets.is_active
          AND turns.turn_number = campaigns.active_turn_number
        FOR UPDATE OF segments`,
      [segmentId, ownerUserId]
    );
    const segment = result.rows[0];
    if (!segment) {
      throw Object.assign(new Error("Detailed image controls are available only for the current accepted turn."), { statusCode: 409 });
    }
    if (request.variantIndex >= segment.images_per_segment) {
      throw Object.assign(new Error("That illustration variant is not configured for this segment."), { statusCode: 409 });
    }
    if (containsMechanicsLanguage(request.prompt)) {
      throw Object.assign(new Error("The edited illustration prompt failed the fiction-only boundary."), { statusCode: 409 });
    }
    const active = await client.query<{ id: string }>(
      `SELECT id FROM image_jobs
        WHERE segment_id = $1 AND owner_user_id = $2
          AND status IN ('queued', 'generating', 'provider_pending', 'downloading')
          AND (
            provider_request_metadata->>'targetVariantIndex' IS NULL
            OR provider_request_metadata->>'targetVariantIndex' = $3
          )
        ORDER BY created_at DESC LIMIT 1`,
      [segmentId, ownerUserId, String(request.variantIndex)]
    );
    if (active.rows[0]) return { id: active.rows[0].id, duplicate: true, segmentId, variantIndex: request.variantIndex };
    const config = await loadConfig(client, ownerUserId, segment.campaign_id);
    const promptSnapshot = await illustrationPrompts(providers, ownerUserId, segment.campaign_id);
    const imageProvider = await directProvider(
      providers,
      ownerUserId,
      "image",
      config.provider_profile_id || config.campaign_image_provider_id,
      config.model,
    );
    if (!imageProvider) throw Object.assign(new Error("No enabled image provider is available for this segment."), { statusCode: 409 });
    const job = await insertImageJob(client, {
      ownerUserId,
      campaignId: segment.campaign_id,
      turnId: segment.turn_id,
      targetType: "turn_illustration",
      segmentId,
      targetVariantIndex: request.variantIndex,
      prompt: composeIllustrationProviderPrompt(
        request.prompt,
        stripMechanicsLeakage(segment.character_visual_reference).text,
        providers.promptTools.content(promptSnapshot, "illustration_character_reference"),
        { artStyle: config.art_style }
      ),
      config: { ...imageConfig(config, imageProvider.providerProfileId, imageProvider.model), imagesPerSegment: 1 }
    });
    if (!job) throw Object.assign(new Error("The edited illustration prompt could not be queued."), { statusCode: 409 });
    await client.query(
      `UPDATE turn_illustration_segments SET status = 'generating', updated_at = now()
        WHERE id = $1 AND owner_user_id = $2`,
      [segmentId, ownerUserId]
    );
    return { id: job.id, duplicate: false, segmentId, variantIndex: request.variantIndex, status: "queued" };
  });
}

export async function removeSegmentIllustrationVariant(
  pool: DatabasePool,
  segmentId: string,
  variantIndex: number
) {
  const ownerUserId = await initialOwnerId(pool);
  const result = await pool.query<{ asset_id: string }>(
    `DELETE FROM turn_illustration_segment_assets assets
      USING turn_illustration_segments segments, turn_illustration_sets sets, turns, campaigns
      WHERE assets.segment_id = $1 AND assets.variant_index = $2 AND assets.owner_user_id = $3
        AND segments.id = assets.segment_id AND segments.owner_user_id = assets.owner_user_id
        AND sets.id = segments.illustration_set_id AND sets.owner_user_id = segments.owner_user_id AND sets.is_active
        AND turns.id = segments.turn_id AND turns.owner_user_id = segments.owner_user_id
        AND campaigns.id = segments.campaign_id AND campaigns.owner_user_id = segments.owner_user_id
        AND turns.turn_number = campaigns.active_turn_number
      RETURNING assets.asset_id`,
    [segmentId, variantIndex, ownerUserId]
  );
  if (!result.rows[0]) {
    throw Object.assign(new Error("This current-turn illustration variant is not available."), { statusCode: 404 });
  }
  return { segmentId, variantIndex, removedAssetId: result.rows[0].asset_id, retainedInLibrary: true };
}

export async function enqueueSegmentProviderImage(
  pool: DatabasePool | DatabaseClient,
  segmentId: string,
  providers: IllustrationProviderCollaborators,
) {
  const ownerUserId = await initialOwnerId(pool);
  const work = async (client: DatabaseClient) => {
    const result = await client.query<SegmentRow>(
      `SELECT segments.id, segments.owner_user_id, segments.campaign_id, segments.turn_id,
              segments.generation_job_id,
              segments.illustration_set_id, segments.source_text, segments.direct_prompt,
              segments.resolved_prompt, sets.character_visual_reference
         FROM turn_illustration_segments segments
         JOIN turn_illustration_sets sets
           ON sets.id = segments.illustration_set_id AND sets.owner_user_id = segments.owner_user_id
        WHERE segments.id = $1 AND segments.owner_user_id = $2 FOR UPDATE OF segments`,
      [segmentId, ownerUserId]
    );
    const segment = result.rows[0];
    if (!segment) throw Object.assign(new Error("Illustration segment not found."), { statusCode: 404 });
    if (!await lockActiveProvisionalGeneration(client, ownerUserId, segment.campaign_id, segment.generation_job_id, segment.turn_id)) return null;
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM image_jobs
        WHERE segment_id = $1 AND owner_user_id = $2
          AND status IN ('queued', 'generating', 'provider_pending', 'downloading', 'completed')
        ORDER BY created_at DESC LIMIT 1`,
      [segmentId, ownerUserId]
    );
    if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };
    const config = await loadConfig(client, ownerUserId, segment.campaign_id);
    const promptSnapshot = await illustrationPrompts(providers, ownerUserId, segment.campaign_id);
    const imageProvider = await directProvider(
      providers,
      ownerUserId,
      "image",
      config.provider_profile_id || config.campaign_image_provider_id,
      config.model,
    );
    if (!imageProvider) throw Object.assign(new Error("No enabled image provider is available for segment generation."), { statusCode: 409 });
    const job = await insertImageJob(client, {
      ownerUserId,
      campaignId: segment.campaign_id,
      turnId: segment.turn_id,
      generationJobId: segment.generation_job_id,
      targetType: segment.turn_id ? "turn_illustration" : "streaming_illustration",
      segmentId,
      prompt: composeIllustrationProviderPrompt(
        segment.resolved_prompt || segment.direct_prompt,
        stripMechanicsLeakage(segment.character_visual_reference).text,
        providers.promptTools.content(promptSnapshot, "illustration_character_reference"),
        { artStyle: config.art_style }
      ),
      config: imageConfig(config, imageProvider.providerProfileId, imageProvider.model)
    });
    if (!job) throw Object.assign(new Error("The segment image job could not be created."), { statusCode: 409 });
    return { id: job.id, duplicate: false };
  };
  return isDatabasePool(pool) ? withTransaction(pool, work) : work(pool);
}

export function parseRefinedPrompt(content: string): string {
  const normalized = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  let prompt = normalized;
  if (normalized.startsWith("{")) {
    const parsed = JSON.parse(normalized) as Record<string, unknown>;
    const extracted = parsed.image_prompt ?? parsed.prompt ?? parsed.imagePrompt;
    if (typeof extracted !== "string") throw new Error("Prompt refinement did not return image_prompt.");
    prompt = extracted.trim();
  }
  if (!prompt || prompt.length > 20_000 || containsMechanicsLanguage(prompt)) {
    throw new Error("Refined prompt failed the fiction-only boundary.");
  }
  return prompt;
}

type IllustrationStoryContext = {
  campaignTitle: string;
  worldContent: Record<string, unknown>;
  characterSnapshot: Record<string, unknown> | null;
  characterProfile?: Record<string, unknown> | null;
  characterVisualReference?: string;
  previousNarration: string;
  /** The segment immediately before the one being illustrated, within the same turn. */
  precedingExcerpt?: string;
  artStyle?: string;
};

function briefFictionText(value: unknown, maximumCharacters: number): string {
  if (typeof value !== "string") return "";
  return truncateAtBoundary(stripMechanicsLeakage(value).text.trim(), maximumCharacters);
}

/** Continuity comes from where earlier fiction ended, not where it began. */
function briefFictionTail(value: unknown, maximumCharacters: number): string {
  if (typeof value !== "string") return "";
  return truncateTailAtBoundary(stripMechanicsLeakage(value).text.trim(), maximumCharacters);
}

export function buildBriefIllustrationStoryContext(context: IllustrationStoryContext): string {
  const overview = context.worldContent.world && typeof context.worldContent.world === "object"
    ? context.worldContent.world as Record<string, unknown>
    : context.worldContent;
  const characterDescription = briefFictionText(
    context.characterVisualReference
      ?? characterVisualReference(context.characterProfile, context.characterSnapshot),
    900
  );
  const lines = [
    briefFictionText(overview.title, 160) ? `World: ${briefFictionText(overview.title, 160)}` : "",
    briefFictionText(context.campaignTitle, 160) ? `Campaign: ${briefFictionText(context.campaignTitle, 160)}` : "",
    [briefFictionText(overview.genre, 100), briefFictionText(overview.tone, 160)].filter(Boolean).length
      ? `Genre and tone: ${[briefFictionText(overview.genre, 100), briefFictionText(overview.tone, 160)].filter(Boolean).join("; ")}`
      : "",
    briefFictionText(overview.premise, 420) ? `Premise: ${briefFictionText(overview.premise, 420)}` : "",
    briefFictionText(context.artStyle, 500) ? `Art style (fixed for every illustration): ${briefFictionText(context.artStyle, 500)}` : "",
    characterDescription
      ? `Player character appearance:\n${characterDescription}`
      : "",
    briefFictionTail(context.previousNarration, 500) ? `Previous scene: ${briefFictionTail(context.previousNarration, 500)}` : "",
    briefFictionTail(context.precedingExcerpt, 600) ? `Earlier in this turn: ${briefFictionTail(context.precedingExcerpt, 600)}` : ""
  ].filter(Boolean);
  return truncateAtBoundary(lines.join("\n"), 2_400);
}

export function buildIllustrationRefinementInput(sourceText: string, storyContext: string): string {
  return [
    storyContext
      ? `STORY CONTEXT (use only to resolve established appearance, setting continuity, and tone; do not depict events from this context unless they occur in the excerpt):\n${storyContext}`
      : "",
    `FICTION EXCERPT TO ILLUSTRATE:\n${stripMechanicsLeakage(sourceText).text.trim()}`
  ].filter(Boolean).join("\n\n");
}

/**
 * Streamed segments are refined before their turn is accepted, so the turn
 * position comes from the accepted turn when it exists and otherwise from the
 * generation that is producing it.
 */
async function loadBriefIllustrationStoryContext(
  pool: DatabasePool,
  segment: SegmentRow & { ordinal: number },
  visualReference = ""
): Promise<string> {
  const result = await pool.query<{
    campaign_title: string;
    world_content: Record<string, unknown>;
    character_snapshot: Record<string, unknown> | null;
    character_profile: Record<string, unknown> | null;
    previous_narration: string;
    preceding_excerpt: string;
    art_style: string;
    target_turn_id: string | null;
    job_character_id: string | null;
    base_turn_number: number | null;
  }>(
    `SELECT campaigns.title AS campaign_title, world_versions.content AS world_content,
            target.id AS target_turn_id, generation.context_options #>> '{pointOfView,characterId}' AS job_character_id,
            generation.expected_turn_number - 1 AS base_turn_number,
            campaigns.character_snapshot, starting.character_profile,
            COALESCE(previous.narration, '') AS previous_narration,
            COALESCE(preceding.source_text, '') AS preceding_excerpt,
            COALESCE(config.art_style, '') AS art_style
       FROM campaigns
       JOIN world_versions ON world_versions.id = campaigns.world_version_id AND world_versions.owner_user_id = campaigns.owner_user_id
       JOIN campaign_starting_profiles starting ON starting.campaign_id = campaigns.id AND starting.owner_user_id = campaigns.owner_user_id
       LEFT JOIN campaign_illustration_configs config
         ON config.campaign_id = campaigns.id AND config.owner_user_id = campaigns.owner_user_id
       LEFT JOIN turns target
         ON target.id = $3 AND target.campaign_id = campaigns.id AND target.owner_user_id = campaigns.owner_user_id
       LEFT JOIN generation_jobs generation
         ON generation.id = $4 AND generation.campaign_id = campaigns.id AND generation.owner_user_id = campaigns.owner_user_id
       LEFT JOIN LATERAL (
         SELECT narration FROM turns
          WHERE campaign_id = campaigns.id AND owner_user_id = campaigns.owner_user_id
            AND turn_number < COALESCE(target.turn_number, generation.expected_turn_number)
          ORDER BY turn_number DESC LIMIT 1
       ) previous ON true
       LEFT JOIN LATERAL (
         SELECT source_text FROM turn_illustration_segments
          WHERE illustration_set_id = $5 AND owner_user_id = campaigns.owner_user_id AND ordinal < $6
          ORDER BY ordinal DESC LIMIT 1
       ) preceding ON true
      WHERE campaigns.id = $1 AND campaigns.owner_user_id = $2`,
    [segment.campaign_id, segment.owner_user_id, segment.turn_id, segment.generation_job_id,
      segment.illustration_set_id, segment.ordinal]
  );
  const row = result.rows[0];
  // A set without a saved reference: look again, for the character who leads this turn.
  const reference = !row ? "" : visualReference || await withTransaction(pool, (client) => readTurnVisualReference(client,
    { ownerUserId: segment.owner_user_id, campaignId: segment.campaign_id },
    row.target_turn_id ? { turnId: row.target_turn_id } : { characterId: row.job_character_id, throughTurn: row.base_turn_number ?? 0 }));
  return row ? buildBriefIllustrationStoryContext({
    campaignTitle: row.campaign_title,
    worldContent: row.world_content,
    characterSnapshot: row.character_snapshot,
    characterProfile: row.character_profile,
    characterVisualReference: reference,
    previousNarration: row.previous_narration,
    precedingExcerpt: row.preceding_excerpt,
    artStyle: row.art_style
  }) : "";
}

export async function runIllustrationPromptJob(
  pool: DatabasePool,
  workerId: string,
  leaseSeconds: number,
  refinementPort: IllustrationPromptRefinementPort,
  costPort: IllustrationCostPort,
  providers: IllustrationProviderCollaborators,
): Promise<boolean> {
  const claimed = await withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.text_plan_protocol', '2', true)");
    const result = await client.query<any>(
      `WITH candidate AS (
         SELECT id FROM illustration_prompt_jobs
          WHERE (status IN ('queued', 'recoverable') AND next_attempt_at <= now())
             OR (status = 'refining' AND lease_expires_at < now())
          ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE illustration_prompt_jobs jobs
          SET status = 'refining', attempts = attempts + 1, lease_owner = $1,
              lease_expires_at = now() + ($2::text || ' seconds')::interval, updated_at = now()
         FROM candidate WHERE jobs.id = candidate.id
       RETURNING jobs.*`,
      [workerId, leaseSeconds]
    );
    return result.rows[0] || null;
  });
  if (!claimed) return false;
  const segmentResult = await pool.query<SegmentRow & { ordinal: number }>(
    `SELECT segments.id, segments.owner_user_id, segments.campaign_id, segments.turn_id,
            segments.generation_job_id, segments.ordinal,
            segments.illustration_set_id, segments.source_text, segments.direct_prompt,
            segments.resolved_prompt, sets.character_visual_reference
       FROM turn_illustration_segments segments
       JOIN turn_illustration_sets sets
         ON sets.id = segments.illustration_set_id AND sets.owner_user_id = segments.owner_user_id
      WHERE segments.id = $1 AND segments.owner_user_id = $2`,
    [claimed.segment_id, claimed.owner_user_id]
  );
  const segment = segmentResult.rows[0];
  if (!segment) return true;
  try {
    let frozen: IllustrationTextExecutionSnapshot | null;
    try {
      frozen = readIllustrationTextExecutionSnapshot(
        claimed.text_execution_snapshot,
        claimed.owner_user_id,
        claimed.provider_profile_id,
        promptContent(claimed.prompt_snapshot, "illustration_refinement"),
      );
    } catch {
      throw Object.assign(new Error("The saved illustration text execution snapshot is invalid."), {
        code: "illustration_text_route_unavailable"
      });
    }
    if (frozen?.state === "unavailable") {
      throw Object.assign(new Error("The selected illustration text route could not be prepared."), {
        code: frozen.errorCode
      });
    }
    if (frozen?.state === "prepared") {
      const loadAuthority = providers.illustrationTextPlans?.loadAuthority;
      if (!loadAuthority || !frozen.routeBasis.authorityRevision) {
        throw Object.assign(new Error("The saved illustration text route has no authority verifier."), {
          code: "illustration_text_route_unavailable"
        });
      }
      let current: Awaited<ReturnType<typeof loadAuthority>>;
      try {
        current = await loadAuthority({
          ownerUserId: claimed.owner_user_id,
          providerProfileId: claimed.provider_profile_id
        });
      } catch {
        throw Object.assign(new Error("The saved illustration text route no longer has current provider authority."), {
          code: "illustration_text_route_unavailable"
        });
      }
      if (current.id !== claimed.provider_profile_id
        || current.providerRole !== "text"
        || (frozen.version === 3 && current.providerType !== frozen.providerType)
        || current.authorityRevision !== frozen.routeBasis.authorityRevision
        || (current.endpointIdentity ?? current.id) !== frozen.routeBasis.endpointReference) {
        throw Object.assign(new Error("The saved illustration text route no longer has current provider authority."), {
          code: "illustration_text_route_unavailable"
        });
      }
    }
    const storyContext = await loadBriefIllustrationStoryContext(pool, segment, segment.character_visual_reference);
    const result = await refinementPort.refinePrompt({
        ownerUserId: claimed.owner_user_id,
        campaignId: claimed.campaign_id,
        turnId: segment.turn_id,
        segmentId: segment.id,
        promptJobId: claimed.id,
        claimAttempt: claimed.attempts,
        leaseOwner: workerId,
        currentClaim: async () => {
          const current = await pool.query(
            `SELECT 1 FROM illustration_prompt_jobs
              WHERE id=$1 AND owner_user_id=$2 AND status='refining' AND attempts=$3
                AND lease_owner=$4 AND lease_expires_at > now()`,
            [claimed.id, claimed.owner_user_id, claimed.attempts, workerId]
          );
          return Boolean(current.rows[0]);
        },
        providerProfileId: claimed.provider_profile_id,
        model: claimed.requested_model,
        systemPrompt: promptContent(claimed.prompt_snapshot, "illustration_refinement"),
        fictionText: segment.source_text,
        storyContext,
        ...(frozen?.state === "prepared" ? {
          textExecutionPlan: frozen.plan,
          ...(frozen.version === 3 ? { textExecutionContract: {
            providerType: frozen.providerType,
            requestConfiguration: frozen.requestConfiguration,
            routeBasis: frozen.routeBasis,
            frozenResponseContracts: frozen.frozenResponseContracts,
            trustedOperationPrompt: frozen.trustedOperationPrompt
          } } : {})
        } : {})
      });
    const prompt = result.prompt;
    const responseId = String(result.metadata.responseId || "");
    const portMetadata = result.metadata;
    await withTransaction(pool, async (client) => {
      if (!await lockActiveProvisionalGeneration(client, claimed.owner_user_id, segment.campaign_id, segment.generation_job_id, segment.turn_id)) return;
      const liveClaim = await client.query("SELECT id FROM illustration_prompt_jobs WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND attempts=$4 AND status='refining' AND lease_expires_at > clock_timestamp() FOR UPDATE", [claimed.id, claimed.owner_user_id, workerId, claimed.attempts]);
      if (!liveClaim.rows[0]) return;
      const currentConfig = await loadConfig(client, claimed.owner_user_id, claimed.campaign_id);
      await queueSegmentDelivery(
        client, claimed.owner_user_id, segment, currentConfig, prompt, "ai_refined",
        providers,
        segment.character_visual_reference,
        promptContent(claimed.prompt_snapshot, "illustration_character_reference")
      );
      const completed = await client.query(
        `UPDATE illustration_prompt_jobs
            SET status = 'completed', response_id = $3, completed_at = now(), updated_at = now(),
                lease_owner = NULL, lease_expires_at = NULL, error_code = NULL, error_message = NULL
          WHERE id = $1 AND lease_owner = $2 AND status = 'refining' AND lease_expires_at > clock_timestamp() RETURNING id`,
        [claimed.id, workerId, responseId]
      );
      if (!completed.rows[0]) throw Object.assign(new Error("Illustration prompt claim expired before completion."), { code: "lease_lost" });
      const physicalAttemptId = typeof portMetadata?.physicalAttemptId === "string" ? portMetadata.physicalAttemptId : null;
      if (portMetadata && !physicalAttemptId) {
        const profile = await client.query<{ provider_type: string }>(
          "SELECT provider_type FROM provider_profiles WHERE id = $1 AND owner_user_id = $2",
          [claimed.provider_profile_id, claimed.owner_user_id]
        );
        const reported = portMetadata.reportedCost;
        await costPort.recordIllustrationCost(client, {
          ownerUserId: claimed.owner_user_id,
          campaignId: claimed.campaign_id,
          turnId: claimed.turn_id,
          promptJobId: claimed.id,
          providerProfileId: claimed.provider_profile_id,
          providerType: profile.rows[0]?.provider_type || "unknown",
          requestedModel: claimed.requested_model,
          operation: "illustration_prompt_refinement",
          usage: portMetadata.usage && typeof portMetadata.usage === "object" ? portMetadata.usage as Record<string, unknown> : {},
          reportedCost: reported && typeof reported === "object"
            && typeof (reported as { amount?: unknown }).amount === "string"
            && typeof (reported as { currency?: unknown }).currency === "string"
            ? reported as { amount: string; currency: string }
            : null,
          responseId
        });
      }
    });
  } catch (error) {
    logProviderTransportError(error, {
      campaignId: claimed.campaign_id,
      providerProfileId: claimed.provider_profile_id,
      storyOperation: "illustration_prompt_refinement"
    });
    await withTransaction(pool, async (client) => {
      if (!await lockActiveProvisionalGeneration(client, claimed.owner_user_id, segment.campaign_id, segment.generation_job_id, segment.turn_id)) return;
      const liveClaim = await client.query("SELECT id FROM illustration_prompt_jobs WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND attempts=$4 AND status='refining' AND lease_expires_at > clock_timestamp() FOR UPDATE", [claimed.id, claimed.owner_user_id, workerId, claimed.attempts]);
      if (!liveClaim.rows[0]) return;
      if (claimed.attempts >= claimed.max_attempts) {
        const config = await loadConfig(client, claimed.owner_user_id, claimed.campaign_id);
        await queueSegmentDelivery(
          client, claimed.owner_user_id, segment, config, segment.direct_prompt, "ai_fallback",
          providers,
          segment.character_visual_reference,
          promptContent(claimed.prompt_snapshot, "illustration_character_reference")
        );
        const fallback = await client.query(
          `UPDATE illustration_prompt_jobs
              SET status = 'fallback', completed_at = now(), updated_at = now(),
                  error_code = $3, error_message = $4,
                  lease_owner = NULL, lease_expires_at = NULL
            WHERE id = $1 AND lease_owner = $2 AND status = 'refining' AND lease_expires_at > clock_timestamp() RETURNING id`,
          [claimed.id, workerId,
            typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "refinement_exhausted",
            error instanceof Error ? error.message.slice(0, 4000) : String(error).slice(0, 4000)]
        );
        if (!fallback.rows[0]) throw Object.assign(new Error("Illustration prompt claim expired before fallback."), { code: "lease_lost" });
      } else {
        const recoverable = await client.query(
          `UPDATE illustration_prompt_jobs
              SET status = 'recoverable', next_attempt_at = now() + interval '15 seconds',
                  error_code = $3, error_message = $4,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND lease_owner = $2 AND status = 'refining' AND lease_expires_at > clock_timestamp() RETURNING id`,
          [claimed.id, workerId,
            typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "refinement_failed",
            error instanceof Error ? error.message.slice(0, 4000) : String(error).slice(0, 4000)]
        );
        if (recoverable.rows[0]) await captureSegmentActivity(client, segment.id, claimed.owner_user_id, "illustration_segment.failed");
      }
    });
  }
  return true;
}
