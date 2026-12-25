import { randomUUID } from "node:crypto";
import { isTextExecutionRole } from "../../../packages/contracts/src/provider-roles.js";
import { captureSegmentActivity } from "../../../packages/database/src/illustration-activity.js";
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
import { closeIllustrationsOfGeneration, closeUnacceptedIllustrationSets, passageWaitsForGenerationSql } from "../../../packages/database/src/unaccepted-illustrations.js";
import { readTurnVisualReference } from "../../../packages/database/src/turn-visual-reference.js";
import { readIllustrationCastSource, type IllustrationCastSource } from "../../../packages/database/src/turn-illustration-cast.js";
import {
  characterVisualReference,
  composeIllustrationProviderPrompt,
  directIllustrationCast,
  directIllustrationPrompt,
  illustrationCastList,
  illustrationDescribedPeople,
  illustrationPromptStyle,
  isIllustrationSegmentEligible,
  resolveIllustrationScene,
  segmentIllustrationText,
  selectIllustrationCast,
  sha256,
  stableStringify,
  stripMechanicsLeakage,
  truncateAtBoundary,
  truncateTailAtBoundary,
  type IllustrationSceneAnswer,
  type SceneTexts
} from "../../../packages/domain/src/index.js";
import {
  containsMechanicsLanguage,
  logProviderTransportError
} from "../../../packages/story-engine/src/index.js";
import { UnusableIllustrationPromptError } from "./illustration-platform-adapter.js";
import { insertImageJob, keepingLease } from "./illustration-image-job-adapter.js";
import type { IllustrationProviderCollaborators } from "./provider-application-composition.js";
import { prepareAuthoringResponseContractExecution, prepareUnlessPlainJson, UnverifiedAuthoringModelError } from "./authoring-text-execution-preparation.js";
import {
  asksForIllustrationCast,
  asksForIllustrationClothes,
  frozenResponseProviderType,
  ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION,
  ILLUSTRATION_CLOTHES_OUTPUT_SCHEMA_VERSION,
  readIllustrationCast,
  textExecutionPlanSchema,
  textExecutionRouteBasisSchema,
  type FrozenResponseContractsV2,
  type IllustrationCast,
  type TextExecutionPlan,
  type TextExecutionRouteBasis
} from "@infinite-quest/contracts";
import { deriveTextExecutionPlan } from "./provider-preset-resolution.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import {
  auxiliaryFallbackReason, logAuxiliaryFallback, runWithAuxiliary,
  type AuxiliaryFallbackReason, type AuxiliaryModelSource, type AuxiliaryTextSource
} from "./auxiliary-text.js";
import { bindFrozenResponseContractInvocationV2, readFrozenResponseContractsV2 } from "../../../packages/contracts/src/generation-response-contract.js";
import { normalizeTextSelection } from "../../../packages/contracts/src/provider-selection.js";
import type { ResponseContractProviderType } from "../../../packages/contracts/src/text-provider-capabilities.js";

function promptContent(snapshot: Record<string, any> | undefined, key: string): string {
  const entry = snapshot?.[key];
  return entry && typeof entry === "object" && typeof entry.content === "string" ? entry.content : "";
}

function promptSnapshotForTextExecution(
  loaded: Record<string, any>,
  story: IllustrationTextExecutionSnapshot | undefined,
  auxiliary: IllustrationAuxiliaryText | undefined,
) {
  const snapshot = story?.state === "prepared" ? story : auxiliary?.textExecutionSnapshot;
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
  if (snapshot?.state === "plain_json") return { providerProfileId: snapshot.providerProfileId, model: snapshot.model };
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
  /** Null for a passage from before cast lists. Its prompt has no looks, so the leader's reference is added to it. */
  illustration_cast: unknown;
};

/**
 * Private v3 evidence. NULL and plan-only v2 remain explicit historical branches. `plain_json` is the choice of the profile's
 * **Structured output** setting. A job saves it as its profile and model without evidence, so every version of the worker
 * sends plain JSON for it, and nothing reads the setting again.
 */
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
}> | Readonly<{
  version: 3;
  state: "plain_json";
  providerProfileId: string;
  model: string;
}>;

/**
 * The Auxiliary model of a queued prompt, which is asked first. The story model stays in the columns and in the snapshot that
 * every job has, because it does the work when the Auxiliary model cannot.
 */
export type IllustrationAuxiliaryText = Readonly<{
  source: AuxiliaryModelSource;
  providerProfileId: string;
  model: string;
  /** Absent when requests are sent without a prepared plan. */
  textExecutionSnapshot?: IllustrationTextExecutionSnapshot;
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
  if (value.state === "plain_json") {
    const { version, state, providerProfileId, model } = value;
    if (typeof providerProfileId !== "string" || !providerProfileId || typeof model !== "string") {
      throw new Error("The illustration text execution snapshot is invalid.");
    }
    return { version, state, providerProfileId, model };
  }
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

/** What a turn and its jobs save as evidence. A plain JSON request has none. */
function savedEvidence(snapshot: IllustrationTextExecutionSnapshot | undefined) {
  return snapshot?.state === "plain_json" ? undefined : snapshot;
}

function validateIllustrationAuxiliaryTextForInsert(value: IllustrationAuxiliaryText | null | undefined, ownerUserId: string): IllustrationAuxiliaryText | undefined {
  if (!value) return undefined;
  const { source, providerProfileId, model } = value;
  const textExecutionSnapshot = validateIllustrationTextExecutionSnapshotForInsert(value.textExecutionSnapshot, ownerUserId);
  if (source !== "campaign_auxiliary" && source !== "default_auxiliary" || typeof providerProfileId !== "string" || typeof model !== "string"
    || textExecutionSnapshot && (textExecutionSnapshot.state !== "prepared" || textExecutionSnapshot.routeBasis.credentialReference !== providerProfileId)) {
    throw new Error("The Auxiliary model of the illustration prompt is invalid.");
  }
  return { source, providerProfileId, model, ...(textExecutionSnapshot ? { textExecutionSnapshot } : {}) };
}

type IllustrationTextPlans = NonNullable<IllustrationProviderCollaborators["illustrationTextPlans"]>;

/**
 * Freezes the route of one model for a prompt request. Null: its profile asks for plain JSON. Throws when the route cannot be
 * prepared, with `UnverifiedAuthoringModelError` for a profile that requires a schema its model is not verified for.
 */
function freezeIllustrationRoute(
  ownerUserId: string,
  execution: RuntimeTextExecution,
  operationPrompt: string,
  options: IllustrationTextPlans,
): Promise<IllustrationTextExecutionSnapshot | null> {
  return prepareUnlessPlainJson({
    execution,
    operations: ["illustrationPromptRefinement"],
    ...(options.responseFormatCapabilities === undefined ? {} : { capabilities: options.responseFormatCapabilities })
  }, () => prepareIllustrationRoute(ownerUserId, execution, operationPrompt, options));
}

async function prepareIllustrationRoute(
  ownerUserId: string,
  execution: RuntimeTextExecution,
  operationPrompt: string,
  options: IllustrationTextPlans,
): Promise<IllustrationTextExecutionSnapshot> {
  if (!options.preparedExecutor || !options.loadAuthority) throw new Error("A prepared illustration route needs its executor and its authority.");
  const prepared = await prepareAuthoringResponseContractExecution({
    ownerUserId,
    execution,
    operationPrompts: { illustrationPromptRefinement: operationPrompt },
    ...(asksForIllustrationCast(operationPrompt) ? { preferredSchemaVersions: { illustration_prompt_refinement: asksForIllustrationClothes(operationPrompt)
      ? [ILLUSTRATION_CLOTHES_OUTPUT_SCHEMA_VERSION, ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION] : [ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION] } } : {}),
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
}

/** The prepared route of the Auxiliary model, or undefined when requests are sent as plain JSON. Throws when it cannot be prepared. */
async function freezeAuxiliaryRoute(
  ownerUserId: string,
  execution: RuntimeTextExecution,
  operationPrompt: string,
  options: IllustrationTextPlans | undefined,
): Promise<IllustrationTextExecutionSnapshot | undefined> {
  if (options?.nativePresetPlansEnabled === true) {
    return await freezeIllustrationRoute(ownerUserId, execution, operationPrompt, options) ?? undefined;
  }
  if (normalizeTextSelection({
    providerType: execution.providerType, providerRole: "auxiliary", defaultModel: execution.model
  }).kind === "openrouter_preset") {
    throw Object.assign(new Error("The Auxiliary model for the illustration prompt could not be prepared."), { code: "illustration_text_route_unavailable" });
  }
  return undefined;
}

const unpreparedReason = (error: unknown) => error instanceof UnverifiedAuthoringModelError ? "schema_not_verified" : "route_not_prepared";

/**
 * The Auxiliary model for new picture prompts, frozen like the story model. Undefined when there is none, or when it cannot be
 * prepared: then the story model writes the prompts. Never throws, because an accepted turn does not depend on its pictures.
 * Does provider I/O, so call it before a transaction begins.
 */
export async function prepareIllustrationAuxiliaryText(
  ownerUserId: string,
  campaignId: string,
  config: SegmentConfigRow,
  operationPrompt: string,
  providers: Pick<IllustrationProviderCollaborators, "resolveAuxiliaryText" | "illustrationTextPlans">,
): Promise<IllustrationAuxiliaryText | undefined> {
  if (config.segment_prompt_mode !== "ai_refined") return undefined;
  try {
    const { auxiliary } = await providers.resolveAuxiliaryText({ ownerUserId, campaignId, storyProviderProfileId: config.campaign_text_provider_id });
    if (!auxiliary) return undefined;
    const { source, execution } = auxiliary;
    const textExecutionSnapshot = await freezeAuxiliaryRoute(ownerUserId, execution, operationPrompt, providers.illustrationTextPlans);
    return { source, providerProfileId: execution.id, model: execution.model, ...(textExecutionSnapshot ? { textExecutionSnapshot } : {}) };
  } catch (error) {
    logger.warn({ event: "auxiliary_model_unavailable", task: "illustration_prompt", reason: unpreparedReason(error), campaignId });
    return undefined;
  }
}

/**
 * Performs any preset/model discovery before a caller opens its parent Story
 * transaction. The profile's **Structured output** setting is applied here and
 * only here: `plain_json` freezes the profile and the model of the mutable v1
 * executor for every later attempt. A selected native route is never allowed to
 * downgrade into that executor when this preflight cannot produce a durable plan.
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
  let providerProfileId: string | null = null;
  try {
    const selected = await directProvider(providers, ownerUserId, "text", config.campaign_text_provider_id);
    if (!selected) return { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
    providerProfileId = selected.providerProfileId;
    const execution = await providers.execution.text(
      { ownerUserId }, selected.providerProfileId, "text", selected.model
    );
    return await freezeIllustrationRoute(ownerUserId, execution, operationPrompt, options)
      ?? { version: 3, state: "plain_json", providerProfileId: execution.id, model: execution.model };
  } catch (error) {
    logger.warn({ event: "illustration_text_route_unavailable", task: "illustration_prompt", reason: unpreparedReason(error), campaignId, providerProfileId });
    return { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
  }
}

/** What a new set of prompts is queued with: the story model's route, and the Auxiliary model when there is one. */
type IllustrationTextPreparation = Readonly<{
  textExecutionSnapshot?: IllustrationTextExecutionSnapshot | undefined;
  auxiliaryText?: IllustrationAuxiliaryText | undefined;
}>;

/** Prepares both routes of one campaign before direct/rebuild/backfill transactions begin. */
export async function prepareCampaignIllustrationTextExecution(
  pool: DatabasePool,
  ownerUserId: string,
  campaignId: string,
  providers: IllustrationProviderCollaborators,
): Promise<IllustrationTextPreparation> {
  let config: SegmentConfigRow;
  try {
    config = await loadConfig(pool, ownerUserId, campaignId);
  } catch {
    return {};
  }
  const operationPrompt = promptContent(await illustrationPrompts(providers, ownerUserId, campaignId), "illustration_refinement");
  const [textExecutionSnapshot, auxiliaryText] = await Promise.all([
    prepareIllustrationTextExecution(ownerUserId, campaignId, config, operationPrompt, providers),
    prepareIllustrationAuxiliaryText(ownerUserId, campaignId, config, operationPrompt, providers)
  ]);
  return { textExecutionSnapshot, auxiliaryText };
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

/**
 * Locks what a passage belongs to and returns the passage as it is now, because its turn can be accepted while a provider is
 * still working. Null when there is neither a turn nor a generation that is writing one.
 */
async function lockPassageParent<T extends SegmentRow>(client: DatabaseClient, segment: T): Promise<T | null> {
  if (await lockActiveProvisionalGeneration(client, segment.owner_user_id, segment.campaign_id, segment.generation_job_id, segment.turn_id)) return segment;
  const current = await client.query<{ turn_id: string | null }>(
    "SELECT turn_id FROM turn_illustration_segments WHERE id = $1 AND owner_user_id = $2", [segment.id, segment.owner_user_id]);
  return current.rows[0]?.turn_id ? { ...segment, turn_id: current.rows[0].turn_id } : null;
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
  const cast = readIllustrationCast(segment.illustration_cast);
  const providerPrompt = composeIllustrationProviderPrompt(
    prompt.trim(), cast ? "" : sanitizedReference, characterReferenceTemplate, { artStyle: config.art_style }
  );
  if (!await lockActiveProvisionalGeneration(client, ownerUserId, segment.campaign_id, segment.generation_job_id, segment.turn_id)) return false;
  const segmentChanged = await client.query(
    `UPDATE turn_illustration_segments
        SET resolved_prompt = $3, prompt_source = $4, illustration_cast = $5, status = 'generating', updated_at = now()
      WHERE id = $1 AND owner_user_id = $2 RETURNING id`,
    [segment.id, ownerUserId, prompt.trim(), promptSource, cast ? JSON.stringify(cast) : null]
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
  if (!resolution) {
    throw Object.assign(new Error("No enabled image provider is available for segment generation."),
      { statusCode: 409, code: IMAGE_PROVIDER_UNAVAILABLE });
  }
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

const IMAGE_PROVIDER_UNAVAILABLE = "image_provider_unavailable";

/** Closes an accepted turn's set when nothing in it is still being worked on and something failed. */
async function settleFailedSet(client: DatabaseClient, ownerUserId: string, setId: string) {
  await client.query(
    `UPDATE turn_illustration_sets sets
        SET status = CASE WHEN EXISTS (
          SELECT 1 FROM turn_illustration_segments done WHERE done.illustration_set_id = sets.id AND done.status = 'completed'
        ) THEN 'partial' ELSE 'failed' END
      WHERE sets.id = $1 AND sets.owner_user_id = $2 AND sets.status IN ('queued', 'refining', 'generating')
        AND EXISTS (SELECT 1 FROM turn_illustration_segments failed WHERE failed.illustration_set_id = sets.id AND failed.status = 'failed')
        AND NOT EXISTS (SELECT 1 FROM turn_illustration_segments pending
                         WHERE pending.illustration_set_id = sets.id AND pending.status NOT IN ('completed', 'failed'))`,
    [setId, ownerUserId]
  );
}

/**
 * Work that nobody is waiting for has no one to show an error to. A segment that cannot be drawn is marked failed there,
 * because one left at "generating" makes the reader wait for a picture that never comes.
 */
async function queueSegmentDeliveryOrFail(
  accepts: (error: { statusCode?: unknown; code?: unknown }) => boolean,
  ...delivery: Parameters<typeof queueSegmentDelivery>
): Promise<"queued" | "failed" | "stale"> {
  const [client, ownerUserId, segment] = delivery;
  try {
    return await queueSegmentDelivery(...delivery) ? "queued" : "stale";
  } catch (error) {
    // These refusals are decided here and not by PostgreSQL, so the transaction is still usable.
    if (!error || typeof error !== "object" || !accepts(error)) throw error;
    logger.warn({ event: "illustration_segment_undeliverable", segmentId: segment.id, campaignId: segment.campaign_id,
      reason: error instanceof Error ? error.message : "unknown" });
  }
  await failSegment(client, segment);
  return "failed";
}

async function failSegment(client: DatabaseClient, segment: SegmentRow) {
  const failed = await client.query(
    `UPDATE turn_illustration_segments SET status = 'failed', updated_at = now()
      WHERE id = $1 AND owner_user_id = $2 AND status NOT IN ('completed', 'failed') RETURNING id`,
    [segment.id, segment.owner_user_id]
  );
  if (failed.rows[0]) await captureSegmentActivity(client, segment.id, segment.owner_user_id, "illustration_segment.failed");
  await settleFailedSet(client, segment.owner_user_id, segment.illustration_set_id);
}

const anyRefusal = (error: { statusCode?: unknown }) => error.statusCode === 409;
const missingImageProvider = (error: { code?: unknown }) => error.code === IMAGE_PROVIDER_UNAVAILABLE;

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
      WHERE generation_job_id = $1 AND owner_user_id = $2 AND status NOT IN ('orphaned', 'superseded')`,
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

/** The text just before a passage in the same turn. Empty for the first one. */
async function previousPassage(client: DatabaseClient, ownerUserId: string, setId: string, ordinal: number): Promise<string> {
  const row = await client.query<{ source_text: string }>(
    `SELECT source_text FROM turn_illustration_segments
      WHERE illustration_set_id = $1 AND owner_user_id = $2 AND ordinal < $3 ORDER BY ordinal DESC LIMIT 1`,
    [setId, ownerUserId, ordinal]
  );
  return row.rows[0]?.source_text ?? "";
}

/** How much of the turn before counts as "just before" its first passage. */
export const PREVIOUS_TURN_CHARACTERS = 1_500;

/** Who a passage may show, and the prompt that is used when no text model writes one. */
function describePassage(source: IllustrationCastSource | null, passage: string, before: string, template: string) {
  if (!source) return { cast: null, directCast: null, directPrompt: directIllustrationPrompt(passage, template) };
  const cast = selectIllustrationCast(source.people, passage, before || source.previousNarration.slice(-PREVIOUS_TURN_CHARACTERS));
  const direct = directIllustrationCast(cast, passage);
  return { cast, directCast: direct.cast, directPrompt: directIllustrationPrompt(passage, template, direct.people) };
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
  suppliedAuxiliaryText?: IllustrationAuxiliaryText | null,
): Promise<boolean> {
  const auxiliaryText = validateIllustrationAuxiliaryTextForInsert(suppliedAuxiliaryText, ownerUserId);
  const set = await client.query<{ turn_id: string | null }>(
    "SELECT turn_id FROM turn_illustration_sets WHERE id = $1 AND owner_user_id = $2",
    [setId, ownerUserId]
  );
  if (!set.rows[0] || !await lockActiveProvisionalGeneration(client, ownerUserId, campaignId, generationJobId, set.rows[0].turn_id)) return false;
  const promptSnapshot = promptSnapshotForTextExecution(
    await illustrationPrompts(providers, ownerUserId, campaignId), textExecutionSnapshot, auxiliaryText,
  );
  const sanitizedSegment = stripMechanicsLeakage(segmentData.text).text;
  if (!sanitizedSegment) return false; // Silent skip if no fiction text

  const scope = { ownerUserId, campaignId };
  const { cast, directCast, directPrompt } = describePassage(
    await readIllustrationCastSource(client, scope, set.rows[0].turn_id ? { turnId: set.rows[0].turn_id } : { generationJobId }),
    sanitizedSegment, await previousPassage(client, ownerUserId, setId, segmentData.ordinal),
    providers.promptTools.content(promptSnapshot, "illustration_direct")
  );

  const segmentResult = await client.query<SegmentRow>(
    `INSERT INTO turn_illustration_segments (
       owner_user_id, illustration_set_id, campaign_id, generation_job_id, ordinal,
       start_offset, end_offset, start_word, end_word, source_text, source_text_hash,
       direct_prompt, resolved_prompt, prompt_source, status, illustration_cast
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'direct',$14,$16)
     ON CONFLICT (illustration_set_id, ordinal) DO NOTHING
     RETURNING id, owner_user_id, campaign_id, turn_id, generation_job_id, illustration_set_id,
               source_text, direct_prompt, resolved_prompt, illustration_cast, $15::text AS character_visual_reference`,
    [ownerUserId, setId, campaignId, generationJobId, segmentData.ordinal, segmentData.startOffset, segmentData.endOffset,
      segmentData.startWord, segmentData.endWord, segmentData.text, sha256(segmentData.text), directPrompt,
      config.segment_prompt_mode === "direct" ? directPrompt : "",
      config.segment_prompt_mode === "ai_refined" ? "refining" : "queued", visualReference || "", cast ? JSON.stringify(cast) : null]
  );
  const segment = segmentResult.rows[0];
  if (!segment) return true; // Already exists
  if (config.segment_prompt_mode === "ai_refined") await captureSegmentActivity(client, segment.id, ownerUserId, "illustration_segment.refining");

  const textProvider = config.segment_prompt_mode === "direct" || textExecutionSnapshot?.state === "unavailable"
    ? null
    : frozenTextProvider(textExecutionSnapshot) ?? await directProvider(
      providers, ownerUserId, "text", config.campaign_text_provider_id,
    );
  if (!textProvider && !auxiliaryText) {
    await queueSegmentDeliveryOrFail(
      anyRefusal,
      client, ownerUserId, { ...segment, turn_id: set.rows[0].turn_id, illustration_cast: directCast }, config, directPrompt,
      config.segment_prompt_mode === "direct" ? "direct" : "ai_fallback",
      providers,
      segment.character_visual_reference,
      providers.promptTools.content(promptSnapshot, "illustration_character_reference")
    );
    return true;
  }
  await insertPromptJob(client, { segment, turnId: null, generationJobId, textProvider, maxAttempts: config.max_attempts, promptSnapshot, textExecutionSnapshot, auxiliaryText });
  return true;
}

/** Without an Auxiliary model its columns stay empty, and the story model is the only one that is asked. */
async function insertPromptJob(client: DatabaseClient, job: Readonly<{
  segment: SegmentRow; turnId: string | null; generationJobId: string | null;
  textProvider: Readonly<{ providerProfileId: string; model: string }> | null;
  maxAttempts: number; promptSnapshot: unknown;
  textExecutionSnapshot: IllustrationTextExecutionSnapshot | undefined;
  auxiliaryText: IllustrationAuxiliaryText | undefined;
}>) {
  const { segment, textProvider, auxiliaryText: auxiliary } = job, saved = (value: unknown) => value ? JSON.stringify(value) : null;
  await client.query(
    `INSERT INTO illustration_prompt_jobs (
       owner_user_id, campaign_id, turn_id, generation_job_id, segment_id, provider_profile_id, requested_model,
       max_attempts, prompt_snapshot, text_execution_snapshot, auxiliary_source, auxiliary_provider_profile_id,
       auxiliary_requested_model, auxiliary_text_execution_snapshot, prompt_model_role
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (segment_id) DO NOTHING`,
    [segment.owner_user_id, segment.campaign_id, job.turnId, job.generationJobId, segment.id,
      textProvider?.providerProfileId ?? null, textProvider?.model ?? "", job.maxAttempts, JSON.stringify(job.promptSnapshot),
      saved(savedEvidence(job.textExecutionSnapshot)), auxiliary?.source ?? null, auxiliary?.providerProfileId ?? null, auxiliary?.model ?? null,
      saved(auxiliary?.textExecutionSnapshot), auxiliary ? "auxiliary" : null]
  );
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
  /** Null: the generation has none. */
  suppliedAuxiliaryText?: IllustrationAuxiliaryText | null,
): Promise<boolean> {
  if (isDatabasePool(client)) {
    const operationPrompt = promptContent(await illustrationPrompts(providers, ownerUserId, campaignId), "illustration_refinement");
    const textExecutionSnapshot = suppliedTextExecutionSnapshot ?? await prepareIllustrationTextExecution(
      ownerUserId, campaignId, config, operationPrompt, providers,
    );
    const auxiliaryText = suppliedAuxiliaryText !== undefined ? suppliedAuxiliaryText
      : await prepareIllustrationAuxiliaryText(ownerUserId, campaignId, config, operationPrompt, providers);
    return withTransaction(client, (transaction) => createProvisionalSegmentInTransaction(
      transaction, ownerUserId, campaignId, generationJobId, setId, segmentData, config, providers, visualReference,
      textExecutionSnapshot, auxiliaryText
    ));
  }
  return createProvisionalSegmentInTransaction(
    client, ownerUserId, campaignId, generationJobId, setId, segmentData, config, providers, visualReference,
    suppliedTextExecutionSnapshot, suppliedAuxiliaryText,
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
  auxiliaryText?: IllustrationAuxiliaryText,
): Promise<void> {
  if (isDatabasePool(client)) {
    return withTransaction(client, (transaction) => promoteProvisionalSet(
      transaction, ownerUserId, generationJobId, turnId, campaignId, finalNarration,
      config, providers, visualReference, textExecutionSnapshot, auxiliaryText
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
  if (stableStringify(frozen) !== stableStringify(savedEvidence(child))) {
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
  // A generation that failed and was tried again can arrive here without a set. Its turn gets a new one.
  if (!provisional.rows[0] || !await alignStreamedSegments(client, ownerUserId, provisional.rows[0].id, finalNarration, pieces)) {
    if (provisional.rows[0]) await closeUnacceptedIllustrationSets(client, ownerUserId, [provisional.rows[0].id], "superseded",
      { code: "narration_superseded", message: "The streamed narration was replaced before acceptance." });
    await createTurnSet(client, ownerUserId, turnId, "missing", providers, { textExecutionSnapshot, auxiliaryText }, generationJobId);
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
        visualReference || dbVisualReference, textExecutionSnapshot, auxiliaryText,
      );
    }
  }

  // The final segmentation pass may create children after promotion. Bind all
  // streaming children only after that pass so no prompt or segment remains
  // provisional while its set is attached to the accepted turn.
  await bindStreamedChildrenToTurn(client, ownerUserId, generationJobId, turnId);
  await settleFailedSet(client, ownerUserId, setId);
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
  const close = (transaction: DatabaseClient) => closeIllustrationsOfGeneration(transaction, ownerUserId, generationJobId,
    { code: "generation_failed", message: "The turn failed before its text was accepted." });
  await (isDatabasePool(client) ? withTransaction(client, close) : close(client));
}

async function createTurnSet(
  client: DatabaseClient,
  ownerUserId: string,
  turnId: string,
  mode: "missing" | "rebuild",
  providers: IllustrationProviderCollaborators,
  prepared: IllustrationTextPreparation = {},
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
    prepared.textExecutionSnapshot, ownerUserId,
  );
  const auxiliaryText = validateIllustrationAuxiliaryTextForInsert(prepared.auxiliaryText, ownerUserId);
  // The route that a generation stored is immutable, and its prompt jobs have to copy it. The first pictures of a turn are part of that
  // generation. Pictures that are made again are new work with the route of this moment, and a prepared route is never the same twice,
  // because it holds the time of its choice. Their prompt jobs then belong to the turn alone.
  const parentEvidence = generationParent?.parent_snapshot ?? undefined;
  const leavesEvidence = parentEvidence !== undefined && stableStringify(savedEvidence(validatedTextExecutionSnapshot)) !== stableStringify(parentEvidence);
  if (leavesEvidence && suppliedGenerationJobId) throw new Error("Illustration children must copy the generation text execution snapshot.");
  const config = await loadConfig(client, ownerUserId, turn.campaign_id);
  const promptSnapshot = promptSnapshotForTextExecution(
    await illustrationPrompts(providers, ownerUserId, turn.campaign_id), validatedTextExecutionSnapshot, auxiliaryText,
  );
  const visualReference = await readTurnVisualReference(client, { ownerUserId, campaignId: turn.campaign_id }, { turnId });
  const castSource = await readIllustrationCastSource(client, { ownerUserId, campaignId: turn.campaign_id }, { turnId });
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
    const { cast, directCast, directPrompt } = describePassage(
      castSource, sanitizedSegment, pieces[pieces.indexOf(piece) - 1]?.text ?? "",
      providers.promptTools.content(promptSnapshot, "illustration_direct")
    );
    const segmentResult = await client.query<SegmentRow>(
      `INSERT INTO turn_illustration_segments (
         owner_user_id, illustration_set_id, campaign_id, turn_id, generation_job_id, ordinal,
         start_offset, end_offset, start_word, end_word, source_text, source_text_hash,
         direct_prompt, resolved_prompt, prompt_source, status, illustration_cast
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'direct',$15,$17)
       RETURNING id, owner_user_id, campaign_id, turn_id, illustration_set_id,
                 source_text, direct_prompt, resolved_prompt, illustration_cast, $16::text AS character_visual_reference`,
      [ownerUserId, setId, turn.campaign_id, turnId, generationJobId ?? null, piece.ordinal, piece.startOffset, piece.endOffset,
        piece.startWord, piece.endWord, piece.text, sha256(piece.text), directPrompt,
        config.segment_prompt_mode === "direct" ? directPrompt : "",
        config.segment_prompt_mode === "ai_refined" ? "refining" : "queued", visualReference, cast ? JSON.stringify(cast) : null]
    );
    const segment = segmentResult.rows[0]!;
    if (config.segment_prompt_mode === "ai_refined") await captureSegmentActivity(client, segment.id, ownerUserId, "illustration_segment.refining");
    if (config.segment_prompt_mode === "direct") {
      await queueSegmentDelivery(
        client, ownerUserId, { ...segment, illustration_cast: directCast }, config, directPrompt, "direct",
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
    if (!textProvider && !auxiliaryText) {
      await queueSegmentDelivery(
        client, ownerUserId, { ...segment, illustration_cast: directCast }, config, directPrompt, "ai_fallback",
        providers,
        segment.character_visual_reference,
        providers.promptTools.content(promptSnapshot, "illustration_character_reference")
      );
      continue;
    }
    await insertPromptJob(client, { segment, turnId, generationJobId: leavesEvidence ? null : generationJobId ?? null, textProvider, maxAttempts: config.max_attempts,
      promptSnapshot, textExecutionSnapshot: validatedTextExecutionSnapshot, auxiliaryText });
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
  const prepared = campaignId
    ? await prepareCampaignIllustrationTextExecution(pool, ownerUserId, campaignId, providers)
    : undefined;
  return withTransaction(pool, (client) => createTurnSet(
    client, ownerUserId, turnId, request.mode, providers, prepared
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
  auxiliaryText?: IllustrationAuxiliaryText,
) {
  const enabled = await client.query(
    `SELECT 1 FROM campaign_illustration_configs
      WHERE campaign_id = $1 AND owner_user_id = $2 AND enabled = true AND source_policy <> 'off'`,
    [campaignId, ownerUserId]
  );
  if (!enabled.rows[0]) return null;
  return createTurnSet(client, ownerUserId, turnId, "missing", providers, { textExecutionSnapshot, auxiliaryText }, generationJobId);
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
  const prepared = await prepareCampaignIllustrationTextExecution(pool, ownerUserId, campaignId, providers);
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
      const queued = await createTurnSet(client, ownerUserId, turn.id, request.mode, providers, prepared);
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
  return { segments: await readSegments(pool, "sets.campaign_id = $1 AND sets.turn_id IS NOT NULL AND segments.turn_id = sets.turn_id", campaignId, ownerUserId) };
}

/** The passages of one generation, also while its turn is still being written. They keep their ids when it is accepted. */
export async function listGenerationIllustrationSegments(pool: DatabasePool, generationJobId: string) {
  const ownerUserId = await initialOwnerId(pool);
  const job = await pool.query("SELECT id FROM generation_jobs WHERE id = $1 AND owner_user_id = $2", [generationJobId, ownerUserId]);
  if (!job.rowCount) throw Object.assign(new Error("Generation job not found."), { statusCode: 404 });
  return { segments: await readSegments(pool, "sets.generation_job_id = $1 AND segments.turn_id IS NOT DISTINCT FROM sets.turn_id", generationJobId, ownerUserId) };
}

/** `condition` is fixed text of this file. Its `$1` is `id`. */
async function readSegments(pool: DatabasePool, condition: string, id: string, ownerUserId: string) {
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
                'describesPeople', COALESCE((asset_jobs.provider_request_metadata->>'describesPeople')::boolean, false),
                'describedPeople', asset_jobs.provider_request_metadata->'describedPeople',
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
            jobs.reference_photo_problem AS "referencePhotoProblem",
            prompts.status AS "promptJobStatus"
       FROM turn_illustration_sets sets
       JOIN turn_illustration_segments segments
         ON segments.illustration_set_id = sets.id AND segments.owner_user_id = sets.owner_user_id
       LEFT JOIN LATERAL (
         SELECT image_jobs.id, image_jobs.status, image_jobs.provider_status,
                image_jobs.provider_progress, image_jobs.error_message,
                CASE WHEN image_jobs.status = 'completed'
                  THEN NULLIF(NULLIF(image_jobs.reference_photos->>'outcome', 'sent'), 'planned') END AS reference_photo_problem
           FROM image_jobs
          WHERE image_jobs.segment_id = segments.id AND image_jobs.owner_user_id = segments.owner_user_id
          ORDER BY image_jobs.created_at DESC LIMIT 1
       ) jobs ON true
       LEFT JOIN illustration_prompt_jobs prompts
         ON prompts.segment_id = segments.id AND prompts.owner_user_id = segments.owner_user_id
      WHERE ${condition} AND sets.owner_user_id = $2 AND sets.is_active
        AND sets.status NOT IN ('orphaned', 'superseded')
      ORDER BY sets.turn_id, segments.ordinal`,
    [id, ownerUserId]
  );
  return rows.rows;
}

/** Empty when the prompt already says how each person looks. */
function segmentVisualReference(segment: SegmentRow): string {
  return readIllustrationCast(segment.illustration_cast) ? "" : stripMechanicsLeakage(segment.character_visual_reference).text;
}

/** A passage of the current accepted turn. Only its pictures can be changed one by one. */
async function lockCurrentTurnSegment(client: DatabaseClient, ownerUserId: string, segmentId: string) {
  const result = await client.query<SegmentRow & { turn_id: string; ordinal: number; images_per_segment: 1 | 2 }>(
    `SELECT segments.id, segments.owner_user_id, segments.campaign_id, segments.turn_id,
            segments.generation_job_id, segments.ordinal,
            segments.illustration_set_id, segments.source_text, segments.direct_prompt,
            segments.resolved_prompt, segments.illustration_cast, sets.images_per_segment, sets.character_visual_reference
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
  return segment;
}

/**
 * Writes the description of one picture again, with the instructions, art style and character details of this moment.
 * Nothing is stored and no picture is made: the player reads the text first and can change it.
 */
export async function describeSegmentIllustration(
  pool: DatabasePool,
  segmentId: string,
  providers: IllustrationProviderCollaborators,
  refinementPort: IllustrationPromptRefinementPort,
  costPort: IllustrationCostPort,
) {
  const ownerUserId = await initialOwnerId(pool);
  // The provider is asked outside of this transaction, because an answer can take minutes.
  const { segment, config, castSource, before, reference } = await withTransaction(pool, async (client) => {
    const current = await lockCurrentTurnSegment(client, ownerUserId, segmentId);
    const scope = { ownerUserId, campaignId: current.campaign_id }, position = { turnId: current.turn_id };
    const people = await readIllustrationCastSource(client, scope, position);
    return {
      segment: current,
      config: await loadConfig(client, ownerUserId, current.campaign_id),
      castSource: people,
      before: await previousPassage(client, ownerUserId, current.illustration_set_id, current.ordinal),
      reference: people ? "" : await readTurnVisualReference(client, scope, position)
    };
  });
  const prompts = await illustrationPrompts(providers, ownerUserId, segment.campaign_id);
  const { cast, directCast, directPrompt } = describePassage(
    castSource, stripMechanicsLeakage(segment.source_text).text, before, promptContent(prompts, "illustration_direct")
  );
  const described = (scene: string, shown: IllustrationCast | null | undefined) => ({
    segmentId,
    prompt: composeIllustrationProviderPrompt(
      scene, reference, promptContent(prompts, "illustration_character_reference"), { artStyle: config.art_style }
    ),
    // A text without any looks still needs the reference that was saved with the passage.
    describesPeople: cast !== null || reference !== "",
    ...(shown ? { describedPeople: illustrationDescribedPeople(shown) } : {})
  });
  if (config.segment_prompt_mode !== "ai_refined") return described(directPrompt, directCast);
  const selected = await directProvider(providers, ownerUserId, "text", config.campaign_text_provider_id);
  const { auxiliary } = await providers.resolveAuxiliaryText({
    ownerUserId, campaignId: segment.campaign_id, storyProviderProfileId: config.campaign_text_provider_id
  });
  if (!selected && !auxiliary) return described(directPrompt, directCast);

  const instruction = promptContent(prompts, "illustration_refinement");
  let asked = selected?.providerProfileId ?? null;
  const write = async (execution: RuntimeTextExecution, source: AuxiliaryTextSource) => {
    asked = execution.id;
    const frozen = source === "story"
      ? await prepareIllustrationTextExecution(ownerUserId, segment.campaign_id, config, instruction, providers)
      : await freezeAuxiliaryRoute(ownerUserId, execution, instruction, providers.illustrationTextPlans);
    if (frozen?.state === "unavailable") {
      throw Object.assign(new Error("The selected illustration text route could not be prepared."), { code: frozen.errorCode });
    }
    const textProvider = frozenTextProvider(frozen) ?? { providerProfileId: execution.id, model: execution.model };
    const context = await loadBriefIllustrationStoryContext(pool, segment, reference, cast !== null);
    const result = await refinementPort.refinePrompt({
      ownerUserId,
      campaignId: segment.campaign_id,
      turnId: segment.turn_id,
      segmentId,
      requestScopeId: randomUUID(),
      ...textProvider,
      ...(source === "story" ? {} : { auxiliary: true }),
      systemPrompt: instruction,
      fictionText: segment.source_text,
      storyContext: context.text,
      ...(cast ? { castList: illustrationCastList(cast) } : {}),
      ...refinementTextExecution(frozen)
    });
    await withTransaction(pool, (client) => recordRefinementCost(client, costPort, {
      ownerUserId, campaignId: segment.campaign_id, turnId: segment.turn_id, ...textProvider
    }, result.metadata));
    const scene = refinedScene(cast, result, instruction, context.scene);
    return described(scene?.scene ?? result.prompt, scene?.cast);
  };
  try {
    const story = async () => selected && providers.execution.text({ ownerUserId }, selected.providerProfileId, "text", selected.model);
    return await runWithAuxiliary({ resolved: { auxiliary, story }, run: write, context: { task: "illustration_description", campaignId: segment.campaign_id },
      unconfigured: () => Object.assign(new Error("No text provider is available for this picture."), { statusCode: 409 }) });
  } catch (error) {
    logProviderTransportError(error, {
      campaignId: segment.campaign_id,
      ...(asked ? { providerProfileId: asked } : {}),
      storyOperation: "illustration_prompt_refinement"
    });
    // Without a story model nobody else can write it, so the player gets the text that needs no model.
    if (!selected) return described(directPrompt, directCast);
    throw Object.assign(new Error("The description of this picture could not be written again."), { statusCode: 502, cause: error });
  }
}

export async function regenerateSegmentIllustration(
  pool: DatabasePool,
  segmentId: string,
  request: IllustrationSegmentImageRequest,
  providers: IllustrationProviderCollaborators,
) {
  const ownerUserId = await initialOwnerId(pool);
  return withTransaction(pool, async (client) => {
    const segment = await lockCurrentTurnSegment(client, ownerUserId, segmentId);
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
        // The saved reference is how the leader looked when the passage was cut.
        request.describesPeople ? "" : segmentVisualReference(segment),
        providers.promptTools.content(promptSnapshot, "illustration_character_reference"),
        // The editor shows the finished prompt, so a style changed there is meant for this picture.
        { artStyle: illustrationPromptStyle(request.prompt) ?? config.art_style, keepReference: request.describesPeople === true }
      ),
      describesPeople: request.describesPeople === true,
      describedPeople: request.describedPeople,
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
              segments.resolved_prompt, segments.illustration_cast, sets.character_visual_reference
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
        segmentVisualReference(segment),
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

/** The list of visible people. Entries that are not usable are left out; undefined means that the answer has no list. */
function refinedCharacters(value: unknown): IllustrationSceneAnswer["characters"] {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry: unknown) => {
    const { id, look, wears } = (entry && typeof entry === "object" ? entry : { id: entry }) as { id?: unknown; look?: unknown; wears?: unknown };
    return typeof id === "string" ? [{ id, look: typeof look === "string" ? look : "", ...(typeof wears === "string" ? { wears } : {}) }] : [];
  });
}

/** The changes of clothes that the text model found. Nexus checks each of them, so an entry that is not usable is only left out. */
function refinedClothing(value: unknown): IllustrationSceneAnswer["clothing"] {
  const texts = (items: unknown) => (Array.isArray(items) ? items : [items]).filter((item): item is string => typeof item === "string" && item.trim() !== "");
  return !Array.isArray(value) ? undefined : value.flatMap((entry: unknown) => {
    const { id, puts_on, takes_off, change, quote } = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    return typeof id === "string" && typeof quote === "string" ? [{ id, putsOn: texts(puts_on), takesOff: texts(takes_off), all: change === "all", quote }] : [];
  });
}

export function parseRefinedIllustration(content: string): IllustrationSceneAnswer {
  const normalized = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  let prompt = normalized, characters: IllustrationSceneAnswer["characters"], clothing: IllustrationSceneAnswer["clothing"];
  if (normalized.startsWith("{")) {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(normalized) as Record<string, unknown>; }
    catch (error) { throw new UnusableIllustrationPromptError((error as Error).message); }
    const extracted = parsed.image_prompt ?? parsed.prompt ?? parsed.imagePrompt;
    if (typeof extracted !== "string") throw new UnusableIllustrationPromptError("Prompt refinement did not return image_prompt.");
    prompt = extracted.trim();
    characters = refinedCharacters(parsed.characters);
    clothing = refinedClothing(parsed.clothing);
  }
  if (!prompt || prompt.length > 20_000 || containsMechanicsLanguage(prompt)) {
    throw new UnusableIllustrationPromptError("Refined prompt failed the fiction-only boundary.");
  }
  return { prompt, ...(characters ? { characters } : {}), ...(characters && clothing ? { clothing } : {}) };
}

export const parseRefinedPrompt = (content: string): string => parseRefinedIllustration(content).prompt;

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
  const before = sceneTextsBefore(context);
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
    before.previous ? `Previous scene: ${before.previous}` : "",
    before.earlier ? `Earlier in this turn: ${before.earlier}` : ""
  ].filter(Boolean);
  return truncateAtBoundary(lines.join("\n"), 5_400);
}

/** The story before a passage, as the text model reads it. A change of clothes can lie several passages back in the same turn. */
export function sceneTextsBefore(context: Pick<IllustrationStoryContext, "previousNarration" | "precedingExcerpt">) {
  return { previous: briefFictionTail(context.previousNarration, 500), earlier: briefFictionTail(context.precedingExcerpt, 2_400) };
}

export function buildIllustrationRefinementInput(sourceText: string, storyContext: string, castList?: string): string {
  return [
    storyContext
      ? `STORY CONTEXT (use only to resolve established appearance, setting continuity, and tone; do not depict events from this context unless they occur in the excerpt):\n${storyContext}`
      : "",
    castList === undefined ? "" : `CAST LIST:\n${castList || "Nobody is known."}`,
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
  visualReference = "",
  hasCastList = false
): Promise<{ text: string; scene: SceneTexts }> {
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
         SELECT string_agg(source_text, E'\n\n' ORDER BY ordinal) AS source_text FROM turn_illustration_segments
          WHERE illustration_set_id = $5 AND owner_user_id = campaigns.owner_user_id AND ordinal < $6
       ) preceding ON true
      WHERE campaigns.id = $1 AND campaigns.owner_user_id = $2`,
    [segment.campaign_id, segment.owner_user_id, segment.turn_id, segment.generation_job_id,
      segment.illustration_set_id, segment.ordinal]
  );
  const row = result.rows[0];
  // The cast list says how people look. Without one, a set without a saved reference looks again for the turn's leader.
  const reference = !row || hasCastList ? "" : visualReference || await withTransaction(pool, (client) => readTurnVisualReference(client,
    { ownerUserId: segment.owner_user_id, campaignId: segment.campaign_id },
    row.target_turn_id ? { turnId: row.target_turn_id } : { characterId: row.job_character_id, throughTurn: row.base_turn_number ?? 0 }));
  const context = row && {
    campaignTitle: row.campaign_title,
    worldContent: row.world_content,
    characterSnapshot: row.character_snapshot,
    characterProfile: row.character_profile,
    characterVisualReference: reference,
    previousNarration: row.previous_narration,
    precedingExcerpt: row.preceding_excerpt,
    artStyle: row.art_style
  };
  const { previous, earlier } = context ? sceneTextsBefore(context) : { previous: "", earlier: "" };
  return { text: context ? buildBriefIllustrationStoryContext(context) : "", scene: { previous, earlier, passage: stripMechanicsLeakage(segment.source_text).text.trim() } };
}

/** The settings, or null while illustrations are off. */
async function loadEnabledConfig(client: DatabaseClient | DatabasePool, ownerUserId: string, campaignId: string): Promise<SegmentConfigRow | null> {
  try {
    return await loadConfig(client, ownerUserId, campaignId);
  } catch (error) {
    if ((error as { statusCode?: unknown }).statusCode === 409) return null;
    throw error;
  }
}

/** The frozen route of a prompt request, as the refinement port takes it. */
function refinementTextExecution(frozen: IllustrationTextExecutionSnapshot | null | undefined) {
  if (frozen?.state !== "prepared") return {};
  return {
    textExecutionPlan: frozen.plan,
    ...(frozen.version === 3 ? { textExecutionContract: {
      providerType: frozen.providerType,
      requestConfiguration: frozen.requestConfiguration,
      routeBasis: frozen.routeBasis,
      frozenResponseContracts: frozen.frozenResponseContracts,
      trustedOperationPrompt: frozen.trustedOperationPrompt
    } } : {})
  };
}

/** An instruction that does not ask who is in the picture, or what they wear, gets no meaning from such a list. */
function refinedScene(cast: IllustrationCast | null, answer: IllustrationSceneAnswer, instruction: string, texts: SceneTexts) {
  if (!cast || !answer.characters || !asksForIllustrationCast(instruction)) return cast && resolveIllustrationScene(cast, { prompt: answer.prompt });
  const { prompt, characters, clothing = [] } = answer;
  return asksForIllustrationClothes(instruction) ? resolveIllustrationScene(cast, { prompt, characters, clothing }, texts) : resolveIllustrationScene(cast, { prompt, characters });
}

/** A prepared request records its own cost with its physical attempt. */
async function recordRefinementCost(
  client: DatabaseClient,
  costPort: IllustrationCostPort,
  request: Readonly<{ ownerUserId: string; campaignId: string; turnId: string | null; promptJobId?: string; providerProfileId: string; model: string }>,
  metadata: Readonly<Record<string, unknown>>,
) {
  if (typeof metadata.physicalAttemptId === "string") return;
  const { model, ...scope } = request;
  const profile = await client.query<{ provider_type: string }>(
    "SELECT provider_type FROM provider_profiles WHERE id = $1 AND owner_user_id = $2",
    [request.providerProfileId, request.ownerUserId]
  );
  const reported = metadata.reportedCost;
  await costPort.recordIllustrationCost(client, {
    ...scope,
    providerType: profile.rows[0]?.provider_type || "unknown",
    requestedModel: model,
    operation: "illustration_prompt_refinement",
    usage: metadata.usage && typeof metadata.usage === "object" ? metadata.usage as Record<string, unknown> : {},
    reportedCost: reported && typeof reported === "object"
      && typeof (reported as { amount?: unknown }).amount === "string"
      && typeof (reported as { currency?: unknown }).currency === "string"
      ? reported as { amount: string; currency: string }
      : null,
    responseId: String(metadata.responseId || "")
  });
}

type PromptClaim = Readonly<{ id: string; owner_user_id: string; campaign_id: string; attempts: number; max_attempts: number; lease_owner: string }>;

/** False when another worker has the job, or when it was cancelled. */
async function lockPromptClaim(client: DatabaseClient, claim: PromptClaim): Promise<boolean> {
  const live = await client.query(
    `SELECT id FROM illustration_prompt_jobs
      WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND attempts = $4 AND status = 'refining'
        AND lease_expires_at > clock_timestamp() FOR UPDATE`,
    [claim.id, claim.owner_user_id, claim.lease_owner, claim.attempts]
  );
  return Boolean(live.rows[0]);
}

/**
 * The generation stopped writing during the request. The job waits until the text is accepted or written on. The one try of a
 * story model that took over from the Auxiliary model stays open.
 */
async function holdPromptJob(client: DatabaseClient, claim: PromptClaim) {
  await client.query(
    `UPDATE illustration_prompt_jobs SET status = 'recoverable', next_attempt_at = now(), lease_owner = NULL, lease_expires_at = NULL,
            max_attempts = CASE WHEN prompt_model_role = 'story' THEN LEAST(attempts + 1, 10) ELSE max_attempts END,
            error_code = 'generation_not_active', error_message = 'The turn was not being written when the prompt was ready.', updated_at = now()
      WHERE id = $1`,
    [claim.id]
  );
}

/** Nobody wants the picture any more, so the job ends without another request. */
async function endPromptJobWithoutIllustrations(client: DatabaseClient, claim: PromptClaim, segment: SegmentRow) {
  await client.query(
    `UPDATE illustration_prompt_jobs SET status = 'cancelled', completed_at = now(), lease_owner = NULL, lease_expires_at = NULL,
            error_code = 'illustrations_off', error_message = 'Illustrations were switched off.', updated_at = now()
      WHERE id = $1`,
    [claim.id]
  );
  await failSegment(client, segment);
}

/**
 * The Auxiliary model could not write the prompt. The job says so before the story model is asked, which then has one try: a
 * worker that stops in between goes on with the story model. Not a failure for the player, who sees that the prompt is written.
 */
async function handPromptJobToStory(client: DatabaseClient, claim: PromptClaim, error: Readonly<{ code: string; message: string }>): Promise<boolean> {
  const handed = await client.query(
    `UPDATE illustration_prompt_jobs
        SET status = 'recoverable', prompt_model_role = 'story', max_attempts = LEAST(attempts + 1, 10), next_attempt_at = now(),
            error_code = $2, error_message = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND prompt_model_role = 'auxiliary' RETURNING id`,
    [claim.id, error.code, error.message]
  );
  return Boolean(handed.rows[0]);
}

/** What happens with a prompt after a failed try. */
type FailedPromptOutcome = "handed_over" | "tries_again" | "uses_passage_text" | "waits_for_turn" | "illustrations_off" | "claim_lost";

/** The job forgets its error when a later try succeeds, so the log keeps it. The message can hold story text and stays out. */
function logFailedPrompt(claim: PromptClaim, providerProfileId: string | null, outcome: FailedPromptOutcome, error: unknown): void {
  const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
  logger.warn({
    event: "illustration_prompt_try_failed", campaignId: claim.campaign_id, jobId: claim.id, providerProfileId,
    attempt: claim.attempts, maxAttempts: claim.max_attempts, outcome,
    code: error instanceof UnusableIllustrationPromptError ? "unusable_answer" : typeof code === "string" ? code : null,
    statusCode: typeof statusCode === "number" ? statusCode : null
  });
}

/** How long a prompt is left out after the database refused its claim. */
const REFUSED_PROMPT_PAUSE_MS = 5 * 60_000;
/** The prompts that this worker leaves out, with the time of the next try. It only keeps the log and the queries short. */
const refusedPrompts = new Map<string, number>();

/** A trigger or a constraint of the database refused this row. Anything else, such as a lost connection, says nothing about the row. */
function databaseRefusal(error: unknown): string | null {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  return code === "P0001" || /^23[0-9A-Z]{3}$/u.test(code) ? code : null;
}

/** Takes the oldest prompt that waits. One that the database refuses must not keep the others from being written. */
async function claimPromptJob(pool: DatabasePool, workerId: string, leaseSeconds: number): Promise<any | null> {
  for (const [id, until] of refusedPrompts) if (until <= Date.now()) refusedPrompts.delete(id);
  for (;;) {
    let candidate: Readonly<{ id: string; campaign_id: string; auxiliary_interrupted: boolean }> | undefined;
    try {
      return await withTransaction(pool, async (client) => {
        await client.query("SELECT set_config('app.text_plan_protocol', '2', true)");
        candidate = (await client.query<{ id: string; campaign_id: string; auxiliary_interrupted: boolean }>(
          `SELECT id, campaign_id, COALESCE(status = 'refining' AND prompt_model_role = 'auxiliary', false) AS auxiliary_interrupted FROM illustration_prompt_jobs
            WHERE ((status IN ('queued', 'recoverable') AND next_attempt_at <= now())
               OR (status = 'refining' AND lease_expires_at < now()))
              AND NOT ${passageWaitsForGenerationSql("illustration_prompt_jobs")}
              AND id <> ALL($1::uuid[])
            ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`,
          [[...refusedPrompts.keys()]]
        )).rows[0];
        if (!candidate) return null;
        const result = await client.query<any>(
          `UPDATE illustration_prompt_jobs
              SET status = 'refining', attempts = attempts + 1, lease_owner = $2,
                  lease_expires_at = now() + ($3::text || ' seconds')::interval, updated_at = now(),
                  -- The worker stopped while the Auxiliary model wrote. The story model has the one try that follows.
                  prompt_model_role = CASE WHEN $4 THEN 'story' ELSE prompt_model_role END,
                  max_attempts = CASE WHEN $4 THEN LEAST(attempts + 1, 10) ELSE max_attempts END
            WHERE id = $1
          RETURNING *, $4::boolean AS auxiliary_interrupted`,
          [candidate.id, workerId, leaseSeconds, candidate.auxiliary_interrupted]
        );
        return result.rows[0] || null;
      });
    } catch (error) {
      const code = databaseRefusal(error);
      if (!candidate || !code) throw error;
      refusedPrompts.set(candidate.id, Date.now() + REFUSED_PROMPT_PAUSE_MS);
      logger.warn({ event: "illustration_prompt_claim_refused", campaignId: candidate.campaign_id, jobId: candidate.id, databaseErrorCode: code });
    }
  }
}

export async function runIllustrationPromptJob(
  pool: DatabasePool,
  workerId: string,
  leaseSeconds: number,
  refinementPort: IllustrationPromptRefinementPort,
  costPort: IllustrationCostPort,
  providers: IllustrationProviderCollaborators,
): Promise<boolean> {
  const claimed = await claimPromptJob(pool, workerId, leaseSeconds);
  if (!claimed) return false;
  // Two models can write the prompt. The job says which one is asked now, and keeps saying who wrote it.
  const byAuxiliary = claimed.prompt_model_role === "auxiliary";
  const route: Readonly<{ providerProfileId: string | null; model: string; snapshot: unknown }> = byAuxiliary
    ? { providerProfileId: claimed.auxiliary_provider_profile_id, model: claimed.auxiliary_requested_model, snapshot: claimed.auxiliary_text_execution_snapshot }
    : { providerProfileId: claimed.provider_profile_id, model: claimed.requested_model, snapshot: claimed.text_execution_snapshot };
  const logHandover = (reason: AuxiliaryFallbackReason) => logAuxiliaryFallback({
    task: "illustration_prompt", campaignId: claimed.campaign_id, jobId: claimed.id, source: claimed.auxiliary_source, reason,
    providerProfileId: claimed.auxiliary_provider_profile_id, storyProviderProfileId: claimed.provider_profile_id
  });
  if (claimed.auxiliary_interrupted) logHandover("provider_failed");
  const segmentResult = await pool.query<SegmentRow & { ordinal: number }>(
    `SELECT segments.id, segments.owner_user_id, segments.campaign_id, segments.turn_id,
            segments.generation_job_id, segments.ordinal,
            segments.illustration_set_id, segments.source_text, segments.direct_prompt,
            segments.resolved_prompt, segments.illustration_cast, sets.character_visual_reference
       FROM turn_illustration_segments segments
       JOIN turn_illustration_sets sets
         ON sets.id = segments.illustration_set_id AND sets.owner_user_id = segments.owner_user_id
      WHERE segments.id = $1 AND segments.owner_user_id = $2`,
    [claimed.segment_id, claimed.owner_user_id]
  );
  const segment = segmentResult.rows[0];
  if (!segment) return true;
  const cast: IllustrationCast | null = readIllustrationCast(segment.illustration_cast);
  // The checks that need no provider come first, because a request costs money.
  if (!await loadEnabledConfig(pool, claimed.owner_user_id, claimed.campaign_id)) {
    await withTransaction(pool, async (client) => {
      if (await lockPromptClaim(client, claimed)) await endPromptJobWithoutIllustrations(client, claimed, segment);
    });
    return true;
  }
  try {
    // The worker can stop during the last attempt. The job then comes back here and must not ask again.
    if (!byAuxiliary && claimed.attempts > claimed.max_attempts) {
      throw Object.assign(new Error("Every attempt for this illustration prompt was used."), { code: "refinement_exhausted" });
    }
    const { providerProfileId, model } = route;
    if (!providerProfileId) {
      throw Object.assign(new Error("No text model is available for this illustration prompt."), { code: "illustration_text_route_unavailable" });
    }
    let frozen: IllustrationTextExecutionSnapshot | null;
    try {
      frozen = readIllustrationTextExecutionSnapshot(
        route.snapshot,
        claimed.owner_user_id,
        providerProfileId,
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
          providerProfileId
        });
      } catch {
        throw Object.assign(new Error("The saved illustration text route no longer has current provider authority."), {
          code: "illustration_text_route_unavailable"
        });
      }
      if (current.id !== providerProfileId
        || !isTextExecutionRole(current.providerRole)
        || (frozen.version === 3 && current.providerType !== frozen.providerType)
        || current.authorityRevision !== frozen.routeBasis.authorityRevision
        || (current.endpointIdentity ?? current.id) !== frozen.routeBasis.endpointReference) {
        throw Object.assign(new Error("The saved illustration text route no longer has current provider authority."), {
          code: "illustration_text_route_unavailable"
        });
      }
    }
    const context = await loadBriefIllustrationStoryContext(pool, segment, segment.character_visual_reference, cast !== null);
    const instruction = promptContent(claimed.prompt_snapshot, "illustration_refinement");
    const lease = { table: "illustration_prompt_jobs", activeStatus: "refining", id: claimed.id } as const;
    const result = await keepingLease(pool, lease, workerId, leaseSeconds, () => refinementPort.refinePrompt({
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
        providerProfileId,
        model,
        ...(byAuxiliary ? { auxiliary: true } : {}),
        systemPrompt: instruction,
        fictionText: segment.source_text,
        storyContext: context.text,
        ...(cast ? { castList: illustrationCastList(cast) } : {}),
        ...refinementTextExecution(frozen)
      }));
    const resolved = refinedScene(cast, result, instruction, context.scene);
    const prompt = resolved?.scene ?? result.prompt;
    const responseId = String(result.metadata.responseId || "");
    await withTransaction(pool, async (client) => {
      const passage = await lockPassageParent(client, segment);
      if (!await lockPromptClaim(client, claimed)) return;
      if (!passage) return holdPromptJob(client, claimed);
      const currentConfig = await loadEnabledConfig(client, claimed.owner_user_id, claimed.campaign_id);
      if (!currentConfig) return endPromptJobWithoutIllustrations(client, claimed, passage);
      // Without an image provider another prompt would not help, so the prompt is not asked for and paid for again.
      await queueSegmentDeliveryOrFail(
        missingImageProvider,
        client, claimed.owner_user_id, { ...passage, illustration_cast: resolved?.cast ?? null }, currentConfig, prompt, "ai_refined",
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
      await recordRefinementCost(client, costPort, {
        ownerUserId: claimed.owner_user_id, campaignId: claimed.campaign_id, turnId: passage.turn_id, promptJobId: claimed.id,
        providerProfileId, model
      }, result.metadata);
    });
  } catch (error) {
    logProviderTransportError(error, {
      campaignId: claimed.campaign_id,
      ...(route.providerProfileId ? { providerProfileId: route.providerProfileId } : {}),
      storyOperation: "illustration_prompt_refinement"
    });
    const errorCode = (fallback: string) => typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : fallback;
    const errorMessage = (error instanceof Error ? error.message : String(error)).slice(0, 4000);
    const outcome = await withTransaction(pool, async (client): Promise<FailedPromptOutcome> => {
      const passage = await lockPassageParent(client, segment);
      if (!await lockPromptClaim(client, claimed)) return "claim_lost";
      if (byAuxiliary) {
        return await handPromptJobToStory(client, claimed, { code: errorCode("refinement_failed"), message: errorMessage }) ? "handed_over" : "claim_lost";
      }
      if (!passage) { await holdPromptJob(client, claimed); return "waits_for_turn"; }
      const config = await loadEnabledConfig(client, claimed.owner_user_id, claimed.campaign_id);
      if (!config) { await endPromptJobWithoutIllustrations(client, claimed, passage); return "illustrations_off"; }
      if (claimed.attempts >= claimed.max_attempts) {
        await queueSegmentDeliveryOrFail(
          anyRefusal,
          client, claimed.owner_user_id, { ...passage, illustration_cast: cast && directIllustrationCast(cast, segment.source_text).cast },
          config, segment.direct_prompt, "ai_fallback",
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
          [claimed.id, workerId, errorCode("refinement_exhausted"), errorMessage]
        );
        if (!fallback.rows[0]) throw Object.assign(new Error("Illustration prompt claim expired before fallback."), { code: "lease_lost" });
        return "uses_passage_text";
      } else {
        const recoverable = await client.query(
          `UPDATE illustration_prompt_jobs
              SET status = 'recoverable', next_attempt_at = now() + interval '15 seconds',
                  error_code = $3, error_message = $4,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND lease_owner = $2 AND status = 'refining' AND lease_expires_at > clock_timestamp() RETURNING id`,
          [claimed.id, workerId, errorCode("refinement_failed"), errorMessage]
        );
        if (!recoverable.rows[0]) return "claim_lost";
        await captureSegmentActivity(client, segment.id, claimed.owner_user_id, "illustration_segment.failed");
        return "tries_again";
      }
    });
    if (outcome === "handed_over") logHandover(auxiliaryFallbackReason(error));
    else logFailedPrompt(claimed, route.providerProfileId, outcome, error);
  }
  return true;
}
