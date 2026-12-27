import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RuntimeConfig } from "../../packages/database/src/config.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import {
  GenerationApplicationError,
  type GenerationApplication,
  type GenerationChanged,
  type GenerationEventSource,
  type GenerationEventSubscription,
  type MemoryApplication
} from "../../packages/application/src/index.js";
import {
  apiErrorEnvelopeSchema,
  campaignBranchResponseSchema,
  campaignCreateResponseSchema,
  campaignListResponseSchema,
  campaignRewindResponseSchema,
  campaignRuntimeStateResponseSchema,
  campaignSyncStatusSchema,
  generationActionResponseSchema,
  generationEnqueueResponseSchema,
  generationJobSnapshotSchema,
  generationResultSchema,
  generationReviewDecisionRequestSchema,
  generationReviewDetailSchema,
  generationStreamSnapshotSchema,
  metaResponseSchema,
  playableCharacterListResponseSchema,
  providerListResponseSchema,
  sessionResponseSchema,
  turnListResponseSchema,
  userProfileResponseSchema,
  worldCreateResponseSchema,
  worldListResponseSchema,
  PROMPT_TEMPLATE_CATALOG,
  type PromptSnapshot
} from "../../packages/contracts/src/index.js";
import { buildServer } from "../../services/api/src/server.js";
import { WorldCampaignApplicationError } from "../../packages/application/src/world-campaign/index.js";
import { inertStorageServerOptions as serverOptions, testWorldCampaignApplication } from "../helpers/build-server-options.js";
import { legacyDashboardRouteContracts, legacyStoryRouteContracts } from "../helpers/legacy-ui-route-contracts.js";
import { providerPromptProtocolVersion } from "../helpers/provider-application-fixtures.js";
import { generationExecutionProtocolIdentity } from "../../packages/story-engine/src/story-only-prompt.js";
import { DEDICATED_CHUNKED_AUDIT } from "../fixtures/chronicle-retrieval-audits.js";

const OWNER_ID = "00000000-0000-4000-8000-000000000001";
const CAMPAIGN_ID = "11111111-1111-4111-8111-111111111111";
const WORLD_ID = "22222222-2222-4222-8222-222222222222";
const WORLD_VERSION_ID = "33333333-3333-4333-8333-333333333333";
const JOB_ID = "44444444-4444-4444-8444-444444444444";
const TURN_ID = "55555555-5555-4555-8555-555555555555";
const PROVIDER_ID = "66666666-6666-4666-8666-666666666666";
const BRANCH_ID = "77777777-7777-4777-8777-777777777777";
const CLASSIFICATION_ID = "88888888-8888-4888-8888-888888888888";
const NOW = new Date("2026-08-01T12:00:00.000Z");
const RUNTIME_STATE = {
  continuitySummary: "The observatory is awake.",
  openThreads: ["Read the constellations."],
  canonicalFacts: [],
  scratchpad: "Keep the dome open.",
  trackers: [],
  rpgStats: [],
  eventTriggers: [],
  pendingEventTriggers: []
};
const inertRouteMemory = {
  generation: {
    autoEnableCampaignEmbedding: async () => ({ enabled: false, providerProfileId: null, model: "", batchSize: 16 }),
    buildContextPreview: async () => ({}),
    enqueueEmbeddingReindex: async () => null,
    rebuildCampaignMemories: async () => 0,
    storeDerivedTurnMemories: async () => undefined,
    writeAcceptedTurnFiction: async () => undefined
  }
} as unknown as MemoryApplication;
const WORLD_CONTENT = {
  world: {
    title: "Emerald Skies",
    genre: "Fantasy",
    tone: "Mysterious",
    premise: "Stars wake.",
    backgroundStory: "Stars slept.",
    firstAction: "Open the dome.",
    rules: "Stay curious."
  },
  playableCharacters: [{
    id: "observer",
    name: "The Observer",
    characterText: "A patient observer.",
    rpgStats: [],
    defaultTriggers: []
  }],
  eventTriggers: [],
  defaults: { trackers: [] }
};
const RETRY_PROMPT_SNAPSHOT = Object.fromEntries(Object.values(PROMPT_TEMPLATE_CATALOG).map((template) => [
  template.key,
  {
    content: template.defaultContent,
    hash: createHash("sha256").update(template.defaultContent).digest("hex"),
    source: "shipped"
  }
])) as PromptSnapshot;

type MockPoolOptions = {
  malformedJob?: boolean;
  missingJob?: boolean;
  missingSync?: boolean;
  onInitialOwnerRead?: () => void;
  onQuery?: (sql: string) => void;
  rawGenerationError?: boolean;
  generationDiagnostic?: Record<string, unknown>;
  generationReview?: Record<string, unknown>;
  onGenerationJobRead?: () => void;
  streamReadFailure?: boolean;
  streamReadFailureAfterReads?: number;
  streamSnapshots?: Array<Record<string, unknown>>;
  modelMetadata?: Record<string, unknown> | null;
  storedChronicleRetrieval?: unknown;
};

function config(storageRoot: string): RuntimeConfig {
  return {
    role: "all",
    host: "127.0.0.1",
    port: 8080,
    databaseUrl: "postgresql://mock@localhost:5432/mock",
    databaseMaxConnections: 2,
    migrationDirectory: resolve("database/migrations"),
    migrationWaitSeconds: 10,
    allowMaintenanceMigrations: false,
    workerPollIntervalMs: 1000,
    workerLeaseSeconds: 60,
    workerGenerationConcurrency: 1,
    legacyWebRoot: resolve("apps/web/public"),
    nextWebRoot: resolve("apps/web-next"),
    assetStorageDriver: "filesystem",
    assetStorageRoot: join(storageRoot, "assets"),
    archiveStorageRoot: join(storageRoot, "archives"),
    archivePreviewTtlSeconds: 1_800,
    systemArchiveArtifactTtlSeconds: 86_400,
    campaignArchiveLimits: {
      maxCompressedBytes: 2_147_483_648,
      maxUncompressedBytes: 21_474_836_480,
      maxEntries: 100_000,
      maxExpansionRatio: 100,
      maxManifestBytes: 5_242_880,
      maxJsonEntryBytes: 1_073_741_824,
      maxOriginalImageBytes: 26_214_400
    },
    systemArchiveLimits: {
      maxCompressedBytes: 53_687_091_200,
      maxUncompressedBytes: 214_748_364_800,
      maxEntries: 1_000_000,
      maxExpansionRatio: 100,
      maxManifestBytes: 5_242_880,
      maxJsonEntryBytes: 1_073_741_824,
      maxOriginalImageBytes: 26_214_400
    },
    credentialEncryptionKey: "client-api-route-test-secret",
    security: {
      corsAllowedOrigins: [],
      providerNetworkAllowlist: [],
      cspImageAllowedOrigins: [],
      apiDefaultBodyLimitBytes: 1_048_576,
      apiImportBodyLimitBytes: 16_777_216,
      apiAssetBodyLimitBytes: 33_554_432,
      apiRateLimitWindowSeconds: 60,
      apiRateLimitProviderRequests: 100,
      apiRateLimitGenerationRequests: 100,
      apiRateLimitImportRequests: 100,
      apiConcurrencyProviderRequests: 2,
      apiConcurrencyImportRequests: 1,
      trustProxyHops: 0
    }
  };
}

function jobRow(options: MockPoolOptions) {
  const row: Record<string, unknown> = {
    id: JOB_ID,
    campaignId: CAMPAIGN_ID,
    providerProfileId: PROVIDER_ID,
    expectedTurnNumber: 3,
    action: "Open the observatory dome.",
    requestedInputMode: "action",
    resolvedInputMode: "action",
    inputModeSource: "explicit",
    operationKind: "append",
    replacementTurnId: null,
    baseTurnNumber: null,
    status: "completed",
    attempts: 1,
    requestedModel: "test-model",
    providerResponseId: null,
    providerFinishReason: "stop",
    resultTurnId: TURN_ID,
    errorCode: null,
    errorMessage: null,
    recoveryMetadata: options.generationDiagnostic ? { diagnostic: options.generationDiagnostic } : {},
    ...(options.generationReview ? { review: options.generationReview } : {}),
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    partialOutput: "raw provider payload"
  };
  if (options.rawGenerationError) {
    row.status = "failed";
    row.resultTurnId = null;
    row.errorCode = "provider_transport_error";
    row.errorMessage = "MODEL_SECRET=distinctive-raw-provider-detail";
  }
  if (options.malformedJob) delete row.operationKind;
  return row;
}

function mockPool(options: MockPoolOptions = {}): DatabasePool {
  let activityStatus = "queued";
  let activityRevision = 0;
  let generationJobReads = 0;
  let userDisplayName = "Initial Owner";
  const query = async (queryInput: unknown, params: unknown[] = []) => {
    const sql = String(queryInput).replaceAll(/\s+/g, " ").trim();
    options.onQuery?.(sql);
    if (sql.startsWith("UPDATE generation_jobs SET status = 'cancelled'")) activityStatus = "cancelled";
    if (sql.startsWith("SELECT id FROM turn_illustration_sets WHERE generation_job_id = $1")) return { rows: [] };
    if (sql.startsWith("UPDATE generation_jobs SET status = 'discarded'")) activityStatus = "discarded";
    if (sql.startsWith("UPDATE generation_jobs SET activity_revision = activity_revision + 1")) {
      expect(params).toEqual([JOB_ID, OWNER_ID]);
      return { rows: [{ campaign_id: CAMPAIGN_ID, status: activityStatus, activity_revision: String(++activityRevision),
        attempts: 1, expected_turn_number: 3, result_turn_id: null, error_code: null, occurred_at: NOW }] };
    }
    if (sql.startsWith("INSERT INTO activity_event_outbox(")) {
      expect(params[1]).toBe(OWNER_ID); expect(params[2]).toBe(CAMPAIGN_ID);
      return { rows: [{ event_id: params[0] }] };
    }
    if (sql.startsWith("INSERT INTO campaign_activity_history(owner_user_id,campaign_id,captured_since)")) {
      expect(params.slice(0, 2)).toEqual([OWNER_ID, CAMPAIGN_ID]); return { rows: [] };
    }
    if (["BEGIN", "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK", "SAVEPOINT enqueue_generation_insert"].includes(sql)) return { rows: [] };
    if (sql.startsWith("SELECT id FROM users")) {
      options.onInitialOwnerRead?.();
      return { rows: [{ id: OWNER_ID }] };
    }
    if (sql === "SELECT id FROM campaigns WHERE id = $1 AND owner_user_id = $2") {
      return { rows: [{ id: CAMPAIGN_ID }] };
    }
    if (sql.startsWith('SELECT id, system_key AS "systemKey"')) return { rows: [{
      id: OWNER_ID,
      systemKey: "initial-owner",
      displayName: userDisplayName,
      settings: {}
    }] };
    if (sql.startsWith("UPDATE users SET")) {
      userDisplayName = String(params[0]);
      return { rows: [] };
    }
    if (sql.includes("FROM provider_profiles WHERE owner_user_id") && sql.includes("ORDER BY provider_role, name")) return { rows: [{
      id: PROVIDER_ID,
      name: "Route Text Provider",
      provider_type: "lmstudio",
      provider_role: "text",
      base_url: "http://localhost:1234",
      default_model: "route-model",
      context_window_tokens: 32_768,
      max_output_tokens: 4_096,
      temperature: 0.8,
      request_timeout_ms: 300_000,
      configuration: {},
      encrypted_api_key: null,
      credential_nonce: null,
      credential_auth_tag: null,
      credential_key_version: null,
      enabled: true,
      is_default: true,
      health_status: "healthy",
      consecutive_failures: 0,
      last_health_check_at: NOW,
      last_health_error: null,
      created_at: NOW,
      updated_at: NOW
    }] };

    if (sql.startsWith("SELECT c.active_turn_number, cs.scratchpad_private")) return { rows: [{
      active_turn_number: 2,
      scratchpad_private: RUNTIME_STATE.scratchpad,
      trackers: RUNTIME_STATE.trackers,
      rpg_stats: RUNTIME_STATE.rpgStats,
      event_triggers: RUNTIME_STATE.eventTriggers,
      pending_event_triggers: RUNTIME_STATE.pendingEventTriggers,
      initial_state_snapshot: RUNTIME_STATE,
      revision: 1,
      updated_at: NOW
    }] };
    if (sql.startsWith("SELECT id, revision, effective_turn_number, state_snapshot_private")) return { rows: [] };
    if (sql.startsWith("SELECT id, content, source_turn_number") && sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
    if (sql.startsWith("SELECT active_turn_number, world_version_id FROM campaigns") && sql.endsWith("FOR UPDATE")) {
      return { rows: [{ active_turn_number: 2, world_version_id: WORLD_VERSION_ID }] };
    }
    if (sql === "SELECT world_version_id FROM campaigns WHERE id = $1 AND owner_user_id = $2") {
      return { rows: [{ world_version_id: WORLD_VERSION_ID }] };
    }
    if (sql.startsWith("SELECT revision, scratchpad_private") && sql.includes("FROM campaign_state")) return { rows: [{
      revision: 1,
      scratchpad_private: RUNTIME_STATE.scratchpad,
      trackers: RUNTIME_STATE.trackers,
      rpg_stats: RUNTIME_STATE.rpgStats,
      event_triggers: RUNTIME_STATE.eventTriggers,
      pending_event_triggers: RUNTIME_STATE.pendingEventTriggers,
      initial_state_snapshot: RUNTIME_STATE
    }] };
    if (sql.startsWith("SELECT id FROM generation_jobs") && sql.includes("status IN")) return { rows: [] };
    if (sql.startsWith("SELECT state_snapshot_private FROM turns")) return { rows: [{ state_snapshot_private: RUNTIME_STATE }] };
    if (sql.startsWith("SELECT state_snapshot_private, accepted_at FROM turns")) return { rows: [{
      state_snapshot_private: RUNTIME_STATE,
      accepted_at: NOW
    }] };
    if (sql.startsWith("SELECT turn_control_style, text_provider_profile_id")) return { rows: [{
      turn_control_style: "action_only",
      text_provider_profile_id: null
    }] };
    if (sql.startsWith("SELECT prompt_key, content, campaign_id, updated_at")) return { rows: [] };
    if (sql.startsWith("INSERT INTO turn_input_classifications")) return { rows: [{
      id: CLASSIFICATION_ID,
      expires_at: new Date("2026-08-01T12:05:00.000Z")
    }] };
    if (sql.startsWith("SELECT state_snapshot_private, model_metadata FROM turns")) return { rows: [{
      state_snapshot_private: RUNTIME_STATE,
      model_metadata: { promptProtocolVersion: "v1" }
    }] };
    if (sql.startsWith("SELECT state_snapshot_private FROM campaign_state_edits")) return { rows: [] };
    if (sql.startsWith("SELECT active_turn_number, world_version_id, title")) return { rows: [{
      active_turn_number: 2,
      world_version_id: WORLD_VERSION_ID,
      title: "The Observatory",
      story_length_profile: "standard",
      storyContextBudgetTokens: 32_000,
      turn_control_style: "flexible_action",
      selected_character_id: "observer",
      character_snapshot: { name: "The Observer", characterText: "A patient observer." },
      character_profile: null,
      character_profile_revision: 0,
      legacy_settings: {},
      text_provider_profile_id: null,
      image_provider_profile_id: null
    }] };
    if (sql.startsWith("SELECT default_triggers, initial_state_snapshot FROM campaign_state")) return { rows: [{
      default_triggers: [],
      initial_state_snapshot: RUNTIME_STATE
    }] };
    if (sql.startsWith("INSERT INTO campaigns") && sql.includes("'active'")) return { rows: [{ id: BRANCH_ID }] };
    if (sql.startsWith("SELECT content, world_id, version_number FROM world_versions")) return { rows: [{
      content: WORLD_CONTENT,
      world_id: WORLD_ID,
      version_number: 1
    }] };
    if (sql.startsWith("SELECT content FROM world_versions")) return { rows: [{ content: WORLD_CONTENT }] };
    if (sql.startsWith("SELECT id FROM provider_profiles") && sql.includes("provider_role = 'embedding'")) return { rows: [] };
    if (sql.startsWith("SELECT text_provider_profile_id FROM campaigns")) return { rows: [{ text_provider_profile_id: null }] };
    if (sql.startsWith("SELECT id, is_default FROM provider_profiles")) return { rows: [] };
    if (sql.startsWith("SELECT embedding_enabled, embedding_provider_profile_id") && sql.includes("FROM campaign_memory_configs")) return { rows: [] };
    if (sql.startsWith("SELECT c.id, c.title, c.active_turn_number, c.world_version_id")) return { rows: [{
      id: BRANCH_ID,
      title: "The Grounded Observatory",
      active_turn_number: 0,
      world_version_id: WORLD_VERSION_ID,
      selected_character_id: "observer",
      character_snapshot: { name: "The Observer", characterText: "A patient observer." },
      character_profile: null,
      character_profile_revision: 0,
      world_content: WORLD_CONTENT,
      scratchpad_private: RUNTIME_STATE.scratchpad,
      scratchpad_safe_for_prompt: true,
      trackers: []
    }] };
    if (sql.startsWith("SELECT id, turn_number, action, narration, state_snapshot_private")) return { rows: [] };
    if (sql.startsWith("SELECT id, effective_turn_number, state_snapshot_private") && sql.includes("FROM campaign_state_edits")) return { rows: [] };
    if (sql.startsWith("INSERT INTO campaigns")) return { rows: [{ id: CAMPAIGN_ID }] };
    if (sql.startsWith("INSERT INTO worlds")) return { rows: [{ id: WORLD_ID }] };
    if (sql.startsWith("SELECT w.id, w.title, w.status") && sql.includes('wd.content AS "draftContent"')) return { rows: [{
      id: WORLD_ID,
      title: "Route World",
      status: "draft",
      imageUrl: "",
      draftRevision: 1,
      draftContent: { ...WORLD_CONTENT, world: { ...WORLD_CONTENT.world, title: "Route World" } },
      draftBasedOnWorldVersionId: null,
      createdAt: NOW,
      updatedAt: NOW
    }] };

    if (sql.startsWith("SELECT w.id, w.title, w.status")) return { rows: [{
      id: WORLD_ID,
      title: "Emerald Skies",
      status: "active",
      imageUrl: "",
      forkedFromWorldId: null,
      forkedFromWorldVersionId: null,
      createdAt: NOW,
      updatedAt: NOW,
      draftRevision: 1,
      draftUpdatedAt: NOW,
      draftPreview: { title: "Emerald Skies", genre: "Fantasy", tone: "Mysterious", premise: "Stars wake.", backgroundStory: "Stars slept.", firstAction: "Open the dome." },
      latestVersionId: WORLD_VERSION_ID,
      latestVersionNumber: 1,
      latestPublishedAt: NOW,
      latestPreview: { title: "Emerald Skies", genre: "Fantasy", tone: "Mysterious", premise: "Stars wake.", backgroundStory: "Stars slept.", firstAction: "Open the dome.", rules: "Stay curious." },
      campaignCount: 1
    }] };

    if (sql.startsWith("SELECT c.id, c.title, c.status")) return { rows: [{
      id: CAMPAIGN_ID,
      title: "The Observatory",
      status: "active",
      activeTurnNumber: 2,
      createdAt: NOW,
      updatedAt: NOW,
      storyLengthProfile: "standard",
      storyContextBudgetTokens: 32_000,
      turnControlStyle: "flexible_action",
characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
      selectedCharacterId: "observer",
      selectedCharacterName: "The Observer",
      worldId: WORLD_ID,
      worldTitle: "Emerald Skies",
      worldVersionId: WORLD_VERSION_ID,
      textProviderProfileId: PROVIDER_ID,
      imageProviderProfileId: null,
      worldVersionNumber: 1,
      latestWorldVersionNumber: 1,
      worldUpdateAvailable: false,
      costInformation: []
    }] };

    if (sql.startsWith("SELECT c.id, c.title, c.active_turn_number")) return { rows: options.missingSync ? [] : [{
      id: CAMPAIGN_ID,
      title: "The Observatory",
      activeTurnNumber: 2,
      worldVersionId: WORLD_VERSION_ID,
      storyLengthProfile: "standard",
      storyContextBudgetTokens: 32_000,
      turnControlStyle: "flexible_action",
characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
      selectedCharacterId: "observer",
      characterSnapshot: { name: "The Observer", characterText: "A patient observer." },
      characterProfile: null,
      characterProfileRevision: 0,
      legacySettings: {},
      status: "active",
      updatedAt: NOW,
      worldId: WORLD_ID,
      worldTitle: "Emerald Skies",
      worldVersionNumber: 1,
      worldContent: { world: { title: "Emerald Skies", genre: "Fantasy", tone: "Mysterious", premise: "Stars wake.", backgroundStory: "Stars slept.", firstAction: "Open the dome.", rules: "Stay curious." }, playableCharacters: [] },
      rpgStats: [],
      eventTriggers: [],
      trackers: [],
      pendingGenerationId: null,
      recoveryId: JOB_ID,
      recoveryStatus: "completed",
      recoveryOperationKind: "replace_latest",
      recoveryExpectedTurnNumber: 2,
      recoveryAttempts: 1,
      recoveryErrorCode: null,
      recoveryErrorMessage: null,
      recoveryResultTurnId: "99999999-9999-4999-8999-999999999999",
      recoveryReplacementTurnId: TURN_ID,
      recoveryResultIsRecent: false,
      latestTurnId: TURN_ID,
      latestTurnNumber: 2
    }] };

    if (sql.includes('AS "historyVersion"') && sql.includes("FROM turns")) return { rows: [{ historyVersion: `1:2:${TURN_ID}` }] };
    if (sql.includes("FROM effective_turn_narrations effective") && sql.includes('AS "turnNumber"')) return { rows: [{
      id: TURN_ID,
      turnNumber: 3,
      action: "Open the dome.",
      inputMode: "action",
      inputModeSource: "explicit",
      narration: "Emerald light fills the room.",
      choices: ["Look up.", "Step back.", "Call out.", "Close it."],
      customActionSuggestion: "Study the constellations.",
      imagePrompt: "An emerald observatory.",
      imageUrl: "",
      acceptedAt: NOW,
      storedChronicleRetrieval: options.storedChronicleRetrieval
    }] };

    if (sql.startsWith("SELECT id, turn_number AS")) return { rows: [{
      id: TURN_ID,
      turnNumber: 2,
      action: "Open the dome.",
      inputMode: "action",
      inputModeSource: "explicit",
      narration: "Emerald light fills the room.",
      choices: ["Look up.", "Step back.", "Call out.", "Close it."],
      customActionSuggestion: "Study the constellations.",
      imagePrompt: "An emerald observatory.",
      imageUrl: null,
      acceptedAt: NOW
    }] };
    if (sql.includes("FROM provider_cost_events") || sql.includes("FROM category_totals")) return { rows: [] };

    if ((sql.includes("idempotency_key = $2") || sql.includes("idempotency_key=$2")) && sql.includes("FROM generation_jobs")) {
      const replacement = params[1] === "replace-route-key";
      return { rows: [{
        id: JOB_ID,
        status: replacement ? "replacement_queued" : "queued",
        resultTurnId: null,
        action: replacement ? "Take another route." : "Open the dome.",
        operationKind: replacement ? "replace_latest" : "append",
        replacementTurnId: replacement ? TURN_ID : null,
        expectedTurnNumber: 2,
        recoveryMetadata: {}
      }] };
    }

    if (sql.includes("SELECT id, campaign_id AS") && sql.includes("partial_output AS")) {
      if (options.missingJob) return { rows: [] };
      generationJobReads += 1;
      options.onGenerationJobRead?.();
      if (options.streamReadFailure && generationJobReads > (options.streamReadFailureAfterReads ?? 1)) {
        throw new Error("generation job read failed");
      }
      const snapshot = options.streamSnapshots?.[Math.min(generationJobReads - 1, options.streamSnapshots.length - 1)];
      return { rows: [{ ...jobRow(options), ...snapshot }] };
    }
    if (sql.startsWith("SELECT j.id, j.status")) return { rows: [{
      id: JOB_ID,
      status: "completed",
      campaignId: CAMPAIGN_ID,
      expectedTurnNumber: 3,
      resultTurnId: TURN_ID,
      errorCode: null,
      errorMessage: null,
      turnNumber: 3,
      action: "Open the dome.",
      inputMode: "action",
      inputModeSource: "explicit",
      narration: "Emerald light fills the room.",
      choices: ["Look up.", "Step back.", "Call out.", "Close it."],
      customActionSuggestion: "Study the constellations.",
      imagePrompt: "An emerald observatory.",
      modelMetadata: options.modelMetadata ?? {},
      mechanics: {},
      acceptedAt: NOW,
      stateSnapshot: {},
      reportedCost: null
    }] };

    if (sql.startsWith("SELECT id AS \"generationJobId\", campaign_id AS \"campaignId\"")) return { rows: [{
      generationJobId: JOB_ID,
      campaignId: CAMPAIGN_ID,
      providerProfileId: PROVIDER_ID,
      expectedTurnNumber: 3,
      operationKind: "append",
      jobAttempt: 1
    }] };

    if (sql.startsWith("SELECT id, status AS \"generationStatus\", campaign_id AS \"campaignId\"")) return { rows: [{
      id: JOB_ID,
      generationStatus: "recoverable",
      campaignId: CAMPAIGN_ID,
      providerProfileId: PROVIDER_ID,
      expectedTurnNumber: 3,
      attempts: 1,
      operationKind: "append",
      replacementTurnId: null,
      promptSnapshot: RETRY_PROMPT_SNAPSHOT,
      promptProtocolVersion: generationExecutionProtocolIdentity(
        providerPromptProtocolVersion(RETRY_PROMPT_SNAPSHOT),
        { version: 1, playMode: "legacy", turnControlStyle: "flexible_action" }
      ),
      generationPolicy: null,
      orchestrationPrivate: {}
    }] };

    if (sql.startsWith("WITH source AS ( SELECT id, status, campaign_id AS \"campaignId\"")) return { rows: [{
      id: JOB_ID,
      status: "queued",
      operationKind: "append",
      replacementTurnId: null,
      campaignId: CAMPAIGN_ID,
      providerProfileId: PROVIDER_ID,
      expectedTurnNumber: 3,
      attempts: 1,
      generationStatus: "recoverable"
    }] };
    if (sql.startsWith("UPDATE generation_jobs SET status = CASE WHEN operation_kind")) return { rows: [{
      id: JOB_ID,
      status: "queued",
      operationKind: "append",
      replacementTurnId: null
    }] };
    if (sql.startsWith("WITH source AS ( SELECT id, status FROM generation_jobs")) return { rows: [{
      id: JOB_ID,
      status: "discarded",
      operationKind: "append",
      replacementTurnId: null,
      generationStatus: "recoverable"
    }] };
    if (sql.startsWith("UPDATE generation_jobs SET status = 'discarded'")) return { rows: [{ id: JOB_ID, status: "discarded", campaignId: CAMPAIGN_ID, operationKind: "append", replacementTurnId: null }] };
    if (sql.startsWith("UPDATE generation_jobs SET status = 'cancelled'")) return { rows: [{ id: JOB_ID, status: "cancelled", campaignId: CAMPAIGN_ID, operationKind: "append", replacementTurnId: null }] };
    if (sql.startsWith("INSERT INTO campaign_state")
        || sql.startsWith("INSERT INTO campaign_illustration_configs")
        || sql.startsWith("INSERT INTO campaign_memory_configs")
        || sql.startsWith("INSERT INTO asset_references")
        || sql.startsWith("INSERT INTO activity_events")
        || sql.startsWith("INSERT INTO chronicle_jobs")
        || sql.startsWith("INSERT INTO world_drafts")) return { rows: [] };
    if (sql.startsWith("UPDATE") || sql.startsWith("DELETE")) return { rows: [] };

    throw new Error(`Unexpected client API route query: ${sql}`);
  };
  const client = { query, release: () => undefined };
  return {
    query,
    connect: async () => client
  } as unknown as DatabasePool;
}

function injectedGenerationApplication(overrides: Partial<GenerationApplication>): GenerationApplication {
  const unavailable = async () => { throw new Error("Unexpected injected generation application call."); };
  return {
    enqueueAppend: unavailable,
    enqueueReplacement: unavailable,
    getJob: unavailable,
    getResult: unavailable,
    retry: unavailable,
    cancel: unavailable,
    discard: unavailable,
    ...overrides
  } as unknown as GenerationApplication;
}

function controlledGenerationEvents(onSubscribe?: () => void): {
  source: GenerationEventSource;
  emit(change?: GenerationChanged): void;
  close: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
} {
  const queue: GenerationChanged[] = [];
  const waiters: Array<(result: IteratorResult<GenerationChanged>) => void> = [];
  let closed = false;
  const close = vi.fn(async () => {
    if (closed) return;
    closed = true;
    for (const resolveWaiter of waiters.splice(0)) resolveWaiter({ done: true, value: undefined });
  });
  const subscription: GenerationEventSubscription = {
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          const queued = queue.shift();
          if (queued) return { done: false as const, value: queued };
          if (closed) return { done: true as const, value: undefined };
          return new Promise<IteratorResult<GenerationChanged>>((resolveWaiter) => waiters.push(resolveWaiter));
        }
      };
    },
    close
  };
  const subscribe = vi.fn(async () => {
    onSubscribe?.();
    return subscription;
  });
  return {
    source: { subscribe },
    emit(change = { jobId: JOB_ID, version: crypto.randomUUID() }) {
      const resolveWaiter = waiters.shift();
      if (resolveWaiter) resolveWaiter({ done: false, value: change });
      else queue.push(change);
    },
    close,
    subscribe
  };
}

describe("client API route contracts without PostgreSQL", () => {
  let storageRoot: string;

  beforeAll(async () => {
    storageRoot = await mkdtemp(join(tmpdir(), "infinitequest-client-api-routes-"));
  });

  afterAll(async () => {
    await rm(storageRoot, { recursive: true, force: true });
  });

  it("registers every route consumed by the legacy UI", async () => {
    const routes = [...legacyDashboardRouteContracts, ...legacyStoryRouteContracts];
    const routeKeys = routes.map((route) => `${route.surface}:${route.method}:${route.url}`);
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool() }));
    try {
      expect(new Set(routeKeys).size).toBe(routeKeys.length);
      expect(new Set(routes.map((route) => route.owner))).toEqual(new Set([
        "direct",
        "typed-client",
        "illustration-adapter",
        "asset-url"
      ]));
      for (const route of routes) {
        expect(
          app.hasRoute({ method: route.method, url: route.url }),
          `${route.surface} ${route.method} ${route.url}`
        ).toBe(true);
      }
    } finally {
      await app.close();
    }
  });

  it("delegates unchanged campaign sync without transport-owned business SQL", async () => {
    const statements: string[] = [];
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool({ onQuery: (sql) => statements.push(sql) })
    }));
    try {
      const initial = campaignSyncStatusSchema.parse((await app.inject({
        method: "GET",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/sync-status`
      })).json());
      statements.length = 0;

      const unchanged = campaignSyncStatusSchema.parse((await app.inject({
        method: "GET",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/sync-status?since=${initial.syncToken}`
      })).json());

      expect(unchanged).toMatchObject({ turnWindowMode: "unchanged", turns: null });
      expect(statements).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("serializes adopted read routes through their shared response schemas", async () => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), memory: inertRouteMemory }));
    try {
      expect(worldListResponseSchema.parse((await app.inject({ method: "GET", url: "/api/v1/worlds" })).json()).worlds).toHaveLength(1);
      expect(campaignListResponseSchema.parse((await app.inject({ method: "GET", url: "/api/v1/campaigns" })).json()).campaigns).toHaveLength(1);
      const sync = campaignSyncStatusSchema.parse((await app.inject({ method: "GET", url: `/api/v1/campaigns/${CAMPAIGN_ID}/sync-status` })).json());
      expect(sync.campaign.id).toBe(CAMPAIGN_ID);
      expect(sync.turnWindowMode).toBe("replace");
      expect(sync.turns?.campaignId).toBe(CAMPAIGN_ID);
      expect(sync.turns?.nextCursor).toBeNull();
      expect(sync.generationRecovery).toMatchObject({
        operationKind: "replace_latest",
        replacementTurnId: TURN_ID
      });
      const turns = turnListResponseSchema.parse((await app.inject({ method: "GET", url: `/api/v1/campaigns/${CAMPAIGN_ID}/turns?limit=50` })).json());
      expect(turns.campaignId).toBe(CAMPAIGN_ID);
      expect(turns.turns).toHaveLength(1);
      expect(turns.turns[0]?.chronicleRetrieval).toBeNull();
      expect(turns.nextCursor).toBeNull();
      const snapshotResponse = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}` });
      expect(generationJobSnapshotSchema.parse(snapshotResponse.json())).toMatchObject({ id: JOB_ID, operationKind: "append", updatedAt: NOW.toISOString() });
      expect(snapshotResponse.json()).not.toHaveProperty("partialOutput");
      expect(generationResultSchema.parse((await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/result` })).json()).resultTurnId).toBe(TURN_ID);
    } finally {
      await app.close();
    }
  });

  it("exposes a recorded audit through bounded turn history without returning model metadata", async () => {
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool({ storedChronicleRetrieval: DEDICATED_CHUNKED_AUDIT })
    }));
    try {
      const response = await app.inject({ method: "GET", url: `/api/v1/campaigns/${CAMPAIGN_ID}/turns?limit=50` });
      expect(response.statusCode).toBe(200);
      expect(response.json().turns[0]).toMatchObject({ chronicleRetrieval: DEDICATED_CHUNKED_AUDIT });
      expect(response.json().turns[0]).not.toHaveProperty("modelMetadata");
    } finally {
      await app.close();
    }
  });

  it("projects recorded or malformed completed-generation audits without exposing the stored metadata as the audit", async () => {
    for (const [modelMetadata, expectedAudit] of [
      [{ chronicleRetrieval: DEDICATED_CHUNKED_AUDIT }, DEDICATED_CHUNKED_AUDIT],
      [{ chronicleRetrieval: { auditVersion: "obsolete" } }, null]
    ] as const) {
      const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool({ modelMetadata }) }));
      try {
        const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/result` });
        expect(response.statusCode).toBe(200);
        expect(response.json().chronicleRetrieval).toEqual(expectedAudit);
      } finally {
        await app.close();
      }
    }
  });

  it("replaces raw generation failure details before the polling response reaches a client", async () => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool({ rawGenerationError: true }) }));
    try {
      const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        status: "failed",
        errorCode: "generation_failed",
        errorMessage: "Generation could not be completed."
      });
      expect(response.body).not.toContain("MODEL_SECRET=distinctive-raw-provider-detail");
    } finally {
      await app.close();
    }
  });

  it("projects one allowlisted recovery diagnostic identically to polling and SSE", async () => {
    const diagnostic = {
      code: "context_evidence_omitted",
      operation: "story_generation",
      action: "adjust_context",
      protocolIdentity: "story-v14-continuity-context|story-output-v2|current-continuity-v3",
      policyIdentity: "story-memory-v1",
      queryVariantCount: 4,
      reasonCodes: ["recent_gap", "context_limit"],
      counts: { recentTurnsTarget: 3, recentTurnsIncluded: 1, optionalEvidenceOmitted: 2, worldReferencesIncluded: 4, worldReferencesOmitted: 1, excerptsComplete: 2, excerptsPartial: 1, sourceValidationFailures: 1 },
      protectedComponents: { world_canon: 12, current_state: 4, direction: 3 },
      review: { status: "uncertain", automaticRepair: "not_consumed" }
    };
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool({ rawGenerationError: true, generationDiagnostic: diagnostic })
    }));
    try {
      const polling = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}` });
      const stream = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      const frame = JSON.parse(stream.body.trim().replace(/^data: /, ""));

      expect(polling.json().diagnostic).toEqual(diagnostic);
      expect(frame.diagnostic).toEqual(diagnostic);
      expect(polling.body).not.toContain("MODEL_SECRET=distinctive-raw-provider-detail");
      expect(stream.body).not.toContain("MODEL_SECRET=distinctive-raw-provider-detail");
    } finally {
      await app.close();
    }
  });

  it("projects protocol-upgrade refusal with only its discard-and-reenqueue action", async () => {
    const diagnostic = {
      code: "prompt_protocol_upgrade_required",
      operation: "story_generation",
      action: "discard_and_reenqueue"
    };
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool({ rawGenerationError: true, generationDiagnostic: diagnostic })
    }));
    try {
      const polling = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}` });
      const stream = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      const frame = JSON.parse(stream.body.trim().replace(/^data: /, ""));

      expect(polling.json().diagnostic).toEqual(diagnostic);
      expect(frame.diagnostic).toEqual(diagnostic);
      expect(polling.body).not.toContain("MODEL_SECRET=distinctive-raw-provider-detail");
    } finally {
      await app.close();
    }
  });

  it("serves metadata without accepting caller identity as application identity", async () => {
    const app = await buildServer(serverOptions({ config: { ...config(storageRoot), castContextEnabled: true, castPresetsEnabled: true }, pool: mockPool() }));
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/meta",
        headers: {
          "x-correlation-id": "meta-route-correlation",
          "x-user-id": "99999999-9999-4999-8999-999999999999"
        }
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["x-correlation-id"]).toBe("meta-route-correlation");
      expect(metaResponseSchema.parse(response.json()).application.name).toBe("Infinite Quest Nexus");
      expect(response.json().capabilities).toMatchObject({ castContext: false, castPresets: false });
      expect(response.body).not.toContain("99999999-9999-4999-8999-999999999999");
    } finally {
      await app.close();
    }
  });

  it("keeps recorded resolution off generic state paths and fetches it only through explicit inspection", async () => {
    const genericState = {
      campaignId: CAMPAIGN_ID,
      activeTurnNumber: 2,
      viewedTurnNumber: 2,
      isCurrent: true,
      revision: 1,
      updatedAt: NOW.toISOString(),
      ...RUNTIME_STATE,
      recordedResolution: null
    };
    const inspectedState = {
      ...genericState,
      recordedResolution: {
        statName: "Resolve", base: 61, modifier: 0, target: 61, roll: 37,
        success: true, margin: 24, difficultyLabel: "standard"
      }
    };
    const getCampaignRuntimeState = vi.fn(async (_scope, _turnNumber, includeRecordedResolution = false) => (
      includeRecordedResolution ? inspectedState : genericState
    ));
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool(),
      worldCampaign: testWorldCampaignApplication({ getCampaignRuntimeState })
    }));
    try {
      const generic = await app.inject({ method: "GET", url: `/api/v1/campaigns/${CAMPAIGN_ID}/state?turnNumber=2` });
      expect(generic.statusCode).toBe(200);
      expect(campaignRuntimeStateResponseSchema.parse(generic.json()).recordedResolution).toBeNull();

      const inspection = await app.inject({ method: "GET", url: `/api/v1/campaigns/${CAMPAIGN_ID}/state/inspection?turnNumber=2` });
      expect(inspection.statusCode).toBe(200);
      expect(campaignRuntimeStateResponseSchema.parse(inspection.json()).recordedResolution).toEqual({
        statName: "Resolve", base: 61, modifier: 0, target: 61, roll: 37,
        success: true, margin: 24, difficultyLabel: "standard"
      });
      expect(inspection.body).not.toContain("Private referee reasoning.");
      expect(getCampaignRuntimeState).toHaveBeenNthCalledWith(1, expect.objectContaining({ campaignId: CAMPAIGN_ID }), 2);
      expect(getCampaignRuntimeState).toHaveBeenNthCalledWith(2, expect.objectContaining({ campaignId: CAMPAIGN_ID }), 2, true);
    } finally {
      await app.close();
    }
  });

  it("serializes every remaining adopted success route through its shared response schema", async () => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), memory: inertRouteMemory }));
    const runtimeStateUpdate = {
      expectedTurnNumber: 2,
      expectedRevision: 1,
      ...RUNTIME_STATE
    };
    try {
      const session = await app.inject({ method: "GET", url: "/api/v1/session" });
      expect(session.statusCode).toBe(200);
      expect(sessionResponseSchema.parse(session.json()).user.id).toBe(OWNER_ID);

      const profile = await app.inject({
        method: "PATCH",
        url: "/api/v1/users/me/profile",
        payload: { displayName: "Route Owner" }
      });
      expect(profile.statusCode).toBe(200);
      expect(userProfileResponseSchema.parse(profile.json()).user.displayName).toBe("Route Owner");

      const providers = await app.inject({ method: "GET", url: "/api/v1/providers" });
      expect(providers.statusCode).toBe(200);
      expect(providerListResponseSchema.parse(providers.json()).providers[0]?.id).toBe(PROVIDER_ID);

      const currentState = await app.inject({ method: "GET", url: `/api/v1/campaigns/${CAMPAIGN_ID}/state?turnNumber=0` });
      expect(currentState.statusCode).toBe(200);
      expect(campaignRuntimeStateResponseSchema.parse(currentState.json())).toMatchObject({
        campaignId: CAMPAIGN_ID,
        viewedTurnNumber: 0
      });

      const updatedState = await app.inject({
        method: "PATCH",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/state`,
        payload: runtimeStateUpdate
      });
      expect(updatedState.statusCode).toBe(200);
      expect(campaignRuntimeStateResponseSchema.parse(updatedState.json())).toMatchObject({
        campaignId: CAMPAIGN_ID,
        revision: 1
      });

      const rewind = await app.inject({
        method: "POST",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/rewind`,
        payload: { targetTurnNumber: 2, expectedCurrentTurnNumber: 2 }
      });
      expect(rewind.statusCode).toBe(200);
      expect(campaignRewindResponseSchema.parse(rewind.json())).toMatchObject({
        campaignId: CAMPAIGN_ID,
        activeTurnNumber: 2,
        discardedTurnCount: 0
      });

      const branch = await app.inject({
        method: "POST",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/branch`,
        payload: { targetTurnNumber: 0, expectedCurrentTurnNumber: 2, title: "The Grounded Observatory" }
      });
      expect(branch.statusCode).toBe(201);
      expect(campaignBranchResponseSchema.parse(branch.json())).toMatchObject({
        title: "The Grounded Observatory",
        activeTurnNumber: 0,
        worldVersionId: WORLD_VERSION_ID
      });

      const world = await app.inject({
        method: "POST",
        url: "/api/v1/worlds",
        payload: { title: "Route World" }
      });
      expect(world.statusCode).toBe(201);
      expect(worldCreateResponseSchema.parse(world.json())).toMatchObject({ id: WORLD_ID, status: "draft" });

      const campaign = await app.inject({
        method: "POST",
        url: "/api/v1/campaigns",
        payload: {
          worldVersionId: WORLD_VERSION_ID,
          title: "Route Campaign",
          selectedCharacterId: "observer",
          storyLengthProfile: "standard",
          turnControlStyle: "flexible_action"
        }
      });
      expect(campaign.statusCode).toBe(201);
      expect(campaignCreateResponseSchema.parse(campaign.json())).toMatchObject({
        id: CAMPAIGN_ID,
        selectedCharacterId: "observer"
      });

      const characters = await app.inject({
        method: "GET",
        url: `/api/v1/world-versions/${WORLD_VERSION_ID}/playable-characters`
      });
      expect(characters.statusCode).toBe(200);
      expect(playableCharacterListResponseSchema.parse(characters.json()).characters).toEqual([{
        id: "observer",
        name: "The Observer",
        rpgStatCount: 0,
        defaultTriggerCount: 0
      }]);
    } finally {
      await app.close();
    }
  });

  it("exposes only the safe cast presets 503 code and correlation reference", async () => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(),
      worldCampaign: testWorldCampaignApplication({ createCampaign: async () => {
        throw new WorldCampaignApplicationError("unavailable", "cast_presets_disabled");
      } }) }));
    try {
      const response = await app.inject({ method: "POST", url: "/api/v1/campaigns", payload: {
        worldVersionId: WORLD_VERSION_ID, title: "Campaign", selectedCharacterId: "observer",
        startingCast: [{ characterId: "ally", alwaysInContext: true }]
      } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "cast_presets_disabled", details: { code: "cast_presets_disabled" }, correlationId: expect.any(String) });
      expect(response.json().message).toContain("Starting cast presets are currently unavailable.");
    } finally { await app.close(); }
  });

  it("returns actionable campaign validation through the HTTP route without authored rule text", async () => {
    const rawMarker = "PRIVATE_RULE_CONTENT";
    const app = await buildServer(serverOptions({
      config: config(storageRoot), pool: mockPool(),
      worldCampaign: testWorldCampaignApplication({
        createCampaign: async () => { throw new WorldCampaignApplicationError("invalid_request", "invalid_transition", {
          issues: [{ code: "invalid-event-rule", message: rawMarker, eventIndex: 0, field: "condition" }]
        }); }
      })
    }));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/campaigns",
        payload: { worldVersionId: WORLD_VERSION_ID, title: "Invalid rules campaign", selectedCharacterId: "observer",
          storyLengthProfile: "standard", turnControlStyle: "flexible_action" }
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain("Event rule 1 needs a valid condition.");
      expect(response.body).not.toContain(rawMarker);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["PATCH", "/api/v1/users/me/profile"],
    ["POST", "/api/v1/worlds"],
    ["POST", "/api/v1/campaigns"],
    ["PATCH", `/api/v1/campaigns/${CAMPAIGN_ID}/state`],
    ["POST", `/api/v1/campaigns/${CAMPAIGN_ID}/rewind`],
    ["POST", `/api/v1/campaigns/${CAMPAIGN_ID}/branch`]
  ] as const)("returns a correlated contract error for malformed %s %s input", async (method, url) => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool() }));
    try {
      const response = await app.inject({
        method,
        url,
        headers: { "x-correlation-id": `invalid-${method.toLowerCase()}` },
        payload: {}
      });
      expect(response.statusCode).toBe(400);
      expect(apiErrorEnvelopeSchema.parse(response.json())).toMatchObject({
        correlationId: `invalid-${method.toLowerCase()}`,
        details: {}
      });
    } finally {
      await app.close();
    }
  });

  it("retires the historical turn classifier after verifying campaign ownership", async () => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool() }));
    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/turn-input/classify`,
        payload: { text: "Open the dome.", preferredFallback: "action" }
      });
      expect(response.statusCode).toBe(410);
      expect(response.json()).toEqual({
        code: "turn_input_classification_removed",
        message: "Turn classification was removed. Refresh and use the campaign turn-control setting."
      });
    } finally {
      await app.close();
    }
  });

  it("uses notification hints without emitting a lease-only snapshot and closes subscriptions on terminal/error", async () => {
    const leaseRenewedAt = new Date("2026-08-01T12:00:05.000Z");
    const completedAt = new Date("2026-08-01T12:00:10.000Z");
    const dedupeEvents = controlledGenerationEvents();
    const failureEvents = controlledGenerationEvents();
    const dedupeApp = await buildServer(serverOptions({
      config: config(storageRoot),
      generationEvents: dedupeEvents.source,
      pool: mockPool({
        streamSnapshots: [
          { status: "generating", updatedAt: NOW },
          { status: "generating", updatedAt: leaseRenewedAt },
          { status: "completed", updatedAt: completedAt }
        ]
      })
    }));
    const failureApp = await buildServer(serverOptions({
      config: config(storageRoot),
      generationEvents: failureEvents.source,
      pool: mockPool({
        streamSnapshots: [{ status: "generating" }],
        streamReadFailure: true,
        streamReadFailureAfterReads: 2
      })
    }));

    try {
      const dedupeResponsePromise = dedupeApp.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      await expect.poll(() => dedupeEvents.subscribe.mock.calls.length).toBe(1);
      dedupeEvents.emit();
      dedupeEvents.emit({ jobId: JOB_ID, version: "duplicate-wakeup" });
      const dedupeResponse = await dedupeResponsePromise;
      const frames = dedupeResponse.body.trim().split("\n\n").filter(Boolean).map((frame) => JSON.parse(frame.replace(/^data: /, "")));
      expect(frames).toHaveLength(2);
      expect(frames.map((frame) => generationStreamSnapshotSchema.parse(frame).status)).toEqual(["generating", "completed"]);
      expect(frames[0]).not.toHaveProperty("updatedAt");
      expect(dedupeEvents.close).toHaveBeenCalledOnce();

      const failureResponsePromise = failureApp.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      await expect.poll(() => failureEvents.subscribe.mock.calls.length).toBe(1);
      failureEvents.emit();
      const failureResponse = await failureResponsePromise;
      const failureFrames = failureResponse.body.trim().split("\n\n").filter(Boolean).map((frame) => JSON.parse(frame.replace(/^data: /, "")));
      expect(failureResponse.statusCode).toBe(200);
      expect(failureFrames).toHaveLength(1);
      expect(generationStreamSnapshotSchema.parse(failureFrames[0]).status).toBe("generating");
      expect(failureResponse.body).not.toContain('"status":"failed"');
      expect(failureEvents.close).toHaveBeenCalledOnce();
    } finally {
      await Promise.all([dedupeApp.close(), failureApp.close()]);
    }
  });

  it("closes the subscription when the immediate post-registration scoped read fails", async () => {
    const events = controlledGenerationEvents();
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      generationEvents: events.source,
      pool: mockPool({
        streamSnapshots: [{ status: "generating" }],
        streamReadFailure: true,
        streamReadFailureAfterReads: 1
      })
    }));

    try {
      const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      expect(response.statusCode).toBe(500);
      expect(events.subscribe).toHaveBeenCalledOnce();
      expect(events.close).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("does not query a generation job after the stream disconnects while waiting for a hint", async () => {
    let generationJobReads = 0;
    const events = controlledGenerationEvents();
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      generationEvents: events.source,
      pool: mockPool({
        streamSnapshots: [{ status: "generating" }],
        onGenerationJobRead: () => { generationJobReads += 1; }
      })
    }));

    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve, reject) => {
        const streamRequest = request(`${address}/api/v1/generation-jobs/${JOB_ID}/stream`, (response) => {
          response.once("data", () => {
            response.destroy();
            resolve();
          });
        });
        streamRequest.once("error", reject);
        streamRequest.end();
      });
      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(generationJobReads).toBe(2);
      expect(events.close).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("closes the subscribe race with first read, registration, and immediate second read", async () => {
    const order: string[] = [];
    let reads = 0;
    const events = controlledGenerationEvents(() => {
      order.push("subscribe");
      events.emit({ jobId: JOB_ID, version: "notification-before-subscribe-return" });
    });
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      generationEvents: events.source,
      pool: mockPool({
        streamSnapshots: [
          { status: "generating" },
          { status: "completed", resultTurnId: TURN_ID }
        ],
        onGenerationJobRead: () => {
          reads += 1;
          order.push(`read:${reads}`);
        }
      })
    }));

    try {
      const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      const frames = response.body.trim().split("\n\n").filter(Boolean);
      expect(order.slice(0, 3)).toEqual(["read:1", "subscribe", "read:2"]);
      expect(frames).toHaveLength(1);
      expect(generationStreamSnapshotSchema.parse(JSON.parse(frames[0]!.replace(/^data: /, ""))).status)
        .toBe("completed");
      expect(events.close).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("reconciles authoritative state within 15 seconds when a notification is dropped", async () => {
    let generationJobReads = 0;
    const events = controlledGenerationEvents();
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      generationEvents: events.source,
      pool: mockPool({
        streamSnapshots: [
          { status: "generating" },
          { status: "generating" },
          { status: "completed", resultTurnId: TURN_ID }
        ],
        onGenerationJobRead: () => { generationJobReads += 1; }
      })
    }));

    try {
      const startedAt = Date.now();
      const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      const elapsedMs = Date.now() - startedAt;
      const frames = response.body.trim().split("\n\n").filter(Boolean)
        .map((frame) => generationStreamSnapshotSchema.parse(JSON.parse(frame.replace(/^data: /, ""))));

      expect(frames.map(({ status }) => status)).toEqual(["generating", "completed"]);
      expect(generationJobReads).toBe(3);
      expect(elapsedMs).toBeGreaterThanOrEqual(14_500);
      expect(elapsedMs).toBeLessThan(17_000);
      expect(events.close).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  }, 20_000);

  it("serializes adopted generation mutation routes through their shared schemas", async () => {
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool() }));
    try {
      const append = await app.inject({
        method: "POST",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/generations`,
        payload: { action: "Open the dome.", providerProfileId: PROVIDER_ID, idempotencyKey: "append-route-key" }
      });
      expect(generationEnqueueResponseSchema.parse(append.json())).toMatchObject({ status: "queued", duplicate: true });

      const replacement = await app.inject({
        method: "POST",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/generations/retry-latest`,
        payload: { action: "Take another route.", expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: "replace-route-key" }
      });
      expect(generationEnqueueResponseSchema.parse(replacement.json())).toMatchObject({ status: "replacement_queued", duplicate: true });

      for (const [path, status] of [["retry", "queued"], ["cancel", "cancelled"], ["discard", "discarded"]] as const) {
        const response = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/${path}` });
        expect(response.statusCode).toBe(path === "discard" ? 200 : 202);
        expect(generationActionResponseSchema.parse(response.json()).status).toBe(status);
      }
    } finally {
      await app.close();
    }
  });

  it("uses every injected generation application route exactly once with server-owned scopes and serialized requests", async () => {
    const calls: Array<{ method: string; scope: Record<string, string>; request?: Record<string, unknown> }> = [];
    const appendRequest = { action: "Open the dome.", providerProfileId: PROVIDER_ID, idempotencyKey: "injected-application-key", userId: "99999999-9999-4999-8999-999999999999" };
    const replacementRequest = { action: "Take another route.", expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: "injected-replacement-key", userId: "99999999-9999-4999-8999-999999999999" };
    const generation = injectedGenerationApplication({
      enqueueAppend: async (scope, request) => {
        calls.push({ method: "enqueueAppend", scope, request });
        return { id: JOB_ID, status: "queued", duplicate: false, operationKind: "append", replacementTurnId: null };
      },
      enqueueReplacement: async (scope, request) => {
        calls.push({ method: "enqueueReplacement", scope, request });
        return { id: JOB_ID, status: "replacement_queued", duplicate: false, operationKind: "replace_latest", replacementTurnId: TURN_ID };
      },
      getJob: async (scope) => {
        calls.push({ method: "getJob", scope });
        return jobRow({}) as never;
      },
      getResult: async (scope) => {
        calls.push({ method: "getResult", scope });
        return {
          id: JOB_ID,
          status: "completed",
          campaignId: CAMPAIGN_ID,
          expectedTurnNumber: 3,
          resultTurnId: TURN_ID,
          errorCode: null,
          errorMessage: null,
          turnNumber: 3,
          action: "Open the dome.",
          inputMode: "action",
          inputModeSource: "explicit",
          narration: "Emerald light fills the room.",
          choices: ["Look up.", "Step back.", "Call out.", "Close it."],
          customActionSuggestion: "Study the constellations.",
          imagePrompt: "An emerald observatory.",
          chronicleRetrieval: null,
          modelMetadata: {},
          mechanics: {},
          acceptedAt: NOW,
          stateSnapshot: {},
          reportedCost: null
        } as never;
      },
      retry: async (scope) => {
        calls.push({ method: "retry", scope });
        return { id: JOB_ID, status: "queued", operationKind: "append", replacementTurnId: null, newlyQueued: true };
      },
      cancel: async (scope) => {
        calls.push({ method: "cancel", scope });
        return { id: JOB_ID, status: "cancelled", operationKind: "append", replacementTurnId: null };
      },
      discard: async (scope) => {
        calls.push({ method: "discard", scope });
        return { id: JOB_ID, status: "discarded", operationKind: "append", replacementTurnId: null };
      }
    });
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation }));
    try {
      const append = await app.inject({
        method: "POST",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/generations`,
        headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" },
        payload: appendRequest
      });
      const replacement = await app.inject({ method: "POST", url: `/api/v1/campaigns/${CAMPAIGN_ID}/generations/retry-latest`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" }, payload: replacementRequest });
      const job = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" } });
      const result = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/result?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" } });
      const retry = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/retry?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" } });
      const cancel = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/cancel?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" } });
      const discard = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/discard?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" } });

      expect(append.statusCode).toBe(202);
      expect(replacement.statusCode).toBe(202);
      expect(job.statusCode).toBe(200);
      expect(result.statusCode).toBe(200);
      expect(retry.statusCode).toBe(202);
      expect(cancel.statusCode).toBe(202);
      expect(discard.statusCode).toBe(200);
      expect(generationEnqueueResponseSchema.parse(append.json())).toMatchObject({ id: JOB_ID, operationKind: "append" });
      expect(generationEnqueueResponseSchema.parse(replacement.json())).toMatchObject({ id: JOB_ID, operationKind: "replace_latest", replacementTurnId: TURN_ID });
      expect(generationJobSnapshotSchema.parse(job.json())).toMatchObject({ id: JOB_ID, campaignId: CAMPAIGN_ID });
      expect(generationResultSchema.parse(result.json())).toMatchObject({ id: JOB_ID, resultTurnId: TURN_ID });
      expect(generationActionResponseSchema.parse(retry.json())).toMatchObject({ id: JOB_ID, status: "queued" });
      expect(generationActionResponseSchema.parse(cancel.json())).toMatchObject({ id: JOB_ID, status: "cancelled" });
      expect(generationActionResponseSchema.parse(discard.json())).toMatchObject({ id: JOB_ID, status: "discarded" });
      expect(calls).toHaveLength(7);
      expect(calls.map(({ method }) => method)).toEqual(["enqueueAppend", "enqueueReplacement", "getJob", "getResult", "retry", "cancel", "discard"]);
      expect(calls.map(({ scope }) => scope)).toEqual([
        { ownerUserId: OWNER_ID, campaignId: CAMPAIGN_ID },
        { ownerUserId: OWNER_ID, campaignId: CAMPAIGN_ID },
        { ownerUserId: OWNER_ID, jobId: JOB_ID },
        { ownerUserId: OWNER_ID, jobId: JOB_ID },
        { ownerUserId: OWNER_ID, jobId: JOB_ID },
        { ownerUserId: OWNER_ID, jobId: JOB_ID },
        { ownerUserId: OWNER_ID, jobId: JOB_ID }
      ]);
      expect(calls[0]?.request).toMatchObject({ action: appendRequest.action, providerProfileId: PROVIDER_ID, idempotencyKey: appendRequest.idempotencyKey });
      expect(calls[0]?.request).not.toHaveProperty("userId");
      expect(calls[1]?.request).toMatchObject({ action: replacementRequest.action, expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: replacementRequest.idempotencyKey });
      expect(calls[1]?.request).not.toHaveProperty("userId");
    } finally {
      await app.close();
    }
  });

  it("serves safe owner-scoped review details and submits only a strict decision command", async () => {
    const calls: Array<{ method: string; scope: Record<string, string>; request?: Record<string, unknown> }> = [];
    const privateCanary = "PRIVATE_REVIEW_CONTEXT_CANARY";
    const generation = injectedGenerationApplication({
      getReview: async (scope) => {
        calls.push({ method: "getReview", scope });
        return {
          version: 1, reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 2, state: "pending",
          stage: "continuity", candidateScope: "final", reasons: ["narrative_conflict"], canKeep: true, canRetry: true,
          narration: "Mara enters the sealed archive.", choices: ["Wait."],
          findings: [{ code: "narrative_conflict", message: privateCanary }], retryDescription: "Retry this generation stage.",
          retryFailure: privateCanary, omittedFindingCount: 0
        } as never;
      },
      decideReview: async (scope, request) => {
        calls.push({ method: "decideReview", scope, request });
        return { id: JOB_ID, status: "queued", operationKind: "append", replacementTurnId: null, newlyQueued: true };
      }
    });
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation }));
    const decision = { reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 2, decision: "keep" };
    try {
      const detail = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/review` });
      const accepted = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/review-decision`, payload: decision });
      const malformed = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/review-decision`, payload: { ...decision, narration: "fabricated" } });

      expect(detail.statusCode).toBe(200);
      expect(generationReviewDetailSchema.parse(detail.json())).toMatchObject({
        reviewId: decision.reviewId,
        findings: [{ code: "narrative_conflict", message: "The candidate may conflict with established story continuity." }],
        retryFailure: "The authorized retry did not produce an acceptable replacement."
      });
      expect(detail.body).not.toContain(privateCanary);
      expect(accepted.statusCode).toBe(202);
      expect(generationActionResponseSchema.parse(accepted.json())).toMatchObject({ id: JOB_ID, status: "queued" });
      expect(accepted.json()).not.toHaveProperty("newlyQueued");
      expect(malformed.statusCode).toBe(400);
      expect(calls).toEqual([
        { method: "getReview", scope: { ownerUserId: OWNER_ID, jobId: JOB_ID } },
        { method: "decideReview", scope: { ownerUserId: OWNER_ID, jobId: JOB_ID }, request: generationReviewDecisionRequestSchema.parse(decision) }
      ]);
    } finally {
      await app.close();
    }
  });

  it("keeps the same review identity in polling and SSE without invoking a review decision", async () => {
    const review = {
      version: 1, reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 3, state: "pending",
      stage: "continuity", candidateScope: "final", reasons: ["narrative_conflict"], canKeep: true, canRetry: true
    };
    const calls: string[] = [];
    const generation = injectedGenerationApplication({
      getJob: async () => ({ ...jobRow({ generationReview: review }), status: "recoverable", resultTurnId: null }) as never,
      getReview: async () => { calls.push("getReview"); throw new Error("detail should not be loaded"); },
      decideReview: async () => { calls.push("decideReview"); throw new Error("decision should not be made"); }
    });
    const events = controlledGenerationEvents();
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation, generationEvents: events.source }));
    try {
      const polling = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}` });
      const streamPromise = app.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      await expect.poll(() => events.subscribe.mock.calls.length).toBe(1);
      events.close.mock.calls.length || events.emit();
      const stream = await streamPromise;
      const frame = JSON.parse(stream.body.trim().replace(/^data: /, ""));
      expect(polling.json().review).toEqual(review);
      expect(frame.review).toEqual(review);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("maps owner-hidden review reads and stale decisions to their route status", async () => {
    const reviewId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const missing = injectedGenerationApplication({
      getReview: async () => { throw new GenerationApplicationError("not_found", { jobId: JOB_ID }); }
    });
    const stale = injectedGenerationApplication({
      decideReview: async () => { throw new GenerationApplicationError("conflict"); }
    });
    const [missingApp, staleApp] = await Promise.all([
      buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation: missing })),
      buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation: stale }))
    ]);
    try {
      const missingResponse = await missingApp.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/review` });
      const staleResponse = await staleApp.inject({ method: "POST", url: `/api/v1/generation-jobs/${JOB_ID}/review-decision`, payload: { reviewId, revision: 1, decision: "retry" } });
      expect(missingResponse.statusCode).toBe(404);
      expect(staleResponse.statusCode).toBe(409);
    } finally {
      await Promise.all([missingApp.close(), staleApp.close()]);
    }
  });

  it.each([
    ["enqueue append", "enqueueAppend", "POST", `/api/v1/campaigns/${CAMPAIGN_ID}/generations`, { action: "Open the dome.", providerProfileId: PROVIDER_ID, idempotencyKey: "typed-append" }, new GenerationApplicationError("not_found", { campaignId: CAMPAIGN_ID }), 404],
    ["enqueue replacement", "enqueueReplacement", "POST", `/api/v1/campaigns/${CAMPAIGN_ID}/generations/retry-latest`, { action: "Open the dome.", expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: "typed-replacement" }, new GenerationApplicationError("not_found", { campaignId: CAMPAIGN_ID }), 404],
    ["get job", "getJob", "GET", `/api/v1/generation-jobs/${JOB_ID}`, undefined, new GenerationApplicationError("not_found", { jobId: JOB_ID }), 404],
    ["get result", "getResult", "GET", `/api/v1/generation-jobs/${JOB_ID}/result`, undefined, new GenerationApplicationError("not_found", { jobId: JOB_ID }), 404],
    ["retry", "retry", "POST", `/api/v1/generation-jobs/${JOB_ID}/retry`, undefined, new GenerationApplicationError("invalid_state", { reason: "retry_source_state" }), 409],
    ["cancel", "cancel", "POST", `/api/v1/generation-jobs/${JOB_ID}/cancel`, undefined, new GenerationApplicationError("invalid_state", { reason: "cancel_source_state" }), 409],
    ["discard", "discard", "POST", `/api/v1/generation-jobs/${JOB_ID}/discard`, undefined, new GenerationApplicationError("invalid_state", { reason: "discard_source_state" }), 409]
  ] as const)("maps typed injected application failures for %s", async (_label, method, httpMethod, url, payload, error, expectedStatus) => {
    const calls: Record<string, string>[] = [];
    const generation = injectedGenerationApplication({
      [method]: async (scope: Record<string, string>) => {
        calls.push(scope);
        throw error;
      }
    } as Partial<GenerationApplication>);
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation }));

    try {
      const response = await app.inject(payload === undefined
        ? { method: httpMethod, url: `${url}?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" } }
        : { method: httpMethod, url: `${url}?user_id=99999999-9999-4999-8999-999999999999`, headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" }, payload });

      expect(response.statusCode).toBe(expectedStatus);
      expect(apiErrorEnvelopeSchema.parse(response.json()).error).toBe("Error");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ ownerUserId: OWNER_ID });
    } finally {
      await app.close();
    }
  });

  it("does not allow a spoofed request identity to retrieve another owner's known generation job", async () => {
    const foreignJobId = "99999999-9999-4999-8999-999999999998";
    const scopes: Record<string, string>[] = [];
    const generation = injectedGenerationApplication({
      getJob: async (scope) => {
        scopes.push(scope);
        throw new GenerationApplicationError("not_found", { jobId: foreignJobId });
      }
    });
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation }));

    try {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/generation-jobs/${foreignJobId}?user_id=99999999-9999-4999-8999-999999999999`,
        headers: { "x-user-id": "99999999-9999-4999-8999-999999999999" }
      });

      expect(response.statusCode).toBe(404);
      expect(scopes).toEqual([{ ownerUserId: OWNER_ID, jobId: foreignJobId }]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["enqueue append", "enqueueAppend", "POST", `/api/v1/campaigns/${CAMPAIGN_ID}/generations`, { action: "Open the dome.", providerProfileId: PROVIDER_ID, idempotencyKey: "unknown-append" }],
    ["enqueue replacement", "enqueueReplacement", "POST", `/api/v1/campaigns/${CAMPAIGN_ID}/generations/retry-latest`, { action: "Open the dome.", expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: "unknown-replacement" }],
    ["get job", "getJob", "GET", `/api/v1/generation-jobs/${JOB_ID}`, undefined],
    ["get result", "getResult", "GET", `/api/v1/generation-jobs/${JOB_ID}/result`, undefined],
    ["retry", "retry", "POST", `/api/v1/generation-jobs/${JOB_ID}/retry`, undefined],
    ["cancel", "cancel", "POST", `/api/v1/generation-jobs/${JOB_ID}/cancel`, undefined],
    ["discard", "discard", "POST", `/api/v1/generation-jobs/${JOB_ID}/discard`, undefined]
  ] as const)("keeps unknown injected application failures internal for %s", async (_label, method, httpMethod, url, payload) => {
    const rawMessage = "RAW_GENERATION_FAILURE_SHOULD_NOT_REACH_CLIENT";
    const generation = injectedGenerationApplication({ [method]: async () => { throw new Error(rawMessage); } } as Partial<GenerationApplication>);
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), generation }));

    try {
      const response = await app.inject(payload === undefined ? { method: httpMethod, url } : { method: httpMethod, url, payload });

      expect(response.statusCode).toBe(500);
      expect(apiErrorEnvelopeSchema.parse(response.json()).error).toBe("Internal server error");
      expect(response.body).not.toContain(rawMessage);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["append unsafe action", "POST", `/api/v1/campaigns/not-a-uuid/generations`, { action: "I roll a 17.", providerProfileId: PROVIDER_ID, idempotencyKey: "unsafe-path-first" }],
    ["replacement unsafe action", "POST", `/api/v1/campaigns/not-a-uuid/generations/retry-latest`, { action: "I roll a 17.", expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: "unsafe-replacement-path-first" }],
    ["append valid action", "POST", `/api/v1/campaigns/not-a-uuid/generations`, { action: "Open the dome.", providerProfileId: PROVIDER_ID, idempotencyKey: "valid-path-first" }],
    ["replacement valid action", "POST", `/api/v1/campaigns/not-a-uuid/generations/retry-latest`, { action: "Open the dome.", expectedCurrentTurnNumber: 2, providerProfileId: PROVIDER_ID, idempotencyKey: "valid-replacement-path-first" }],
    ["job lookup", "GET", "/api/v1/generation-jobs/not-a-uuid", undefined],
    ["job stream", "GET", "/api/v1/generation-jobs/not-a-uuid/stream", undefined],
    ["job result", "GET", "/api/v1/generation-jobs/not-a-uuid/result", undefined],
    ["job retry", "POST", "/api/v1/generation-jobs/not-a-uuid/retry", undefined],
    ["job cancel", "POST", "/api/v1/generation-jobs/not-a-uuid/cancel", undefined],
    ["job discard", "POST", "/api/v1/generation-jobs/not-a-uuid/discard", undefined]
  ] as const)("rejects a malformed UUID before generation mechanics or owner resolution: %s", async (_label, method, url, payload) => {
    let initialOwnerReads = 0;
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool({ onInitialOwnerRead: () => { initialOwnerReads += 1; } })
    }));

    try {
      const response = await app.inject(payload === undefined ? { method, url } : { method, url, payload });

      expect(response.statusCode).toBe(400);
      expect(apiErrorEnvelopeSchema.parse(response.json()).error).toBe("ZodError");
      expect(initialOwnerReads).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("validates cast suggestion requests and binds them to the server owner", async () => {
    const calls: unknown[] = [];
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), worldCampaign: testWorldCampaignApplication({
      suggestCastPreview: async (scope, request) => { calls.push({ scope, request }); return { seeds: [{ seedId: "11111111-1111-4111-8111-111111111111", name: "Iris", role: "Guide", concept: "A scout" }] }; }
    }) }));
    try {
      const response = await app.inject({ method: "POST", url: "/api/v1/worlds/playable-characters/suggest-cast-preview", payload: { content: WORLD_CONTENT, count: 3 } });
      expect(response.statusCode).toBe(200);
      expect(calls).toEqual([expect.objectContaining({ scope: { ownerUserId: OWNER_ID }, request: expect.objectContaining({ count: 3 }) })]);
      const invalid = await app.inject({ method: "POST", url: "/api/v1/worlds/playable-characters/suggest-cast-preview", payload: { content: WORLD_CONTENT, count: 9 } });
      expect(invalid.statusCode).toBe(400);
      expect(calls).toHaveLength(1);
    } finally { await app.close(); }
  });

  it.each([
    ["suggestCastPreview", "suggest-cast-preview", { count: 3 }],
    ["generatePlayableCharacterPreview", "generate-preview", { prompt: "Expand" }]
  ] as const)("cancels %s when the page stops waiting, and not when it gets its answer", async (method, path, fields) => {
    const signals: AbortSignal[] = [];
    let answer: (value: never) => void = () => {};
    const app = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool(), worldCampaign: testWorldCampaignApplication({
      [method]: (_scope: unknown, _request: unknown, signal: AbortSignal) => { signals.push(signal); return new Promise((resolve) => { answer = resolve; }); }
    }) }));
    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 }), page = new AbortController();
      const ask = (signal?: AbortSignal) => fetch(`${address}/api/v1/worlds/playable-characters/${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: WORLD_CONTENT, ...fields }), ...(signal ? { signal } : {})
      });
      const closed = ask(page.signal).catch(() => "closed");
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]!.aborted).toBe(false);
      page.abort();
      expect(await closed).toBe("closed");
      await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));
      answer({} as never);

      const answered = ask();
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      answer((method === "suggestCastPreview" ? { seeds: [] } : { character: { id: "one", name: "Mara", characterText: "", rpgStats: [], defaultTriggers: [], source: {} } }) as never);
      expect((await answered).status).toBe(200);
      expect(signals[1]!.aborted).toBe(false);
    } finally { await app.close(); }
  });

  it("binds character preview generation to the server owner and forwards only the parsed progress key", async () => {
    const calls: Array<{ scope: Record<string, string>; request: Record<string, unknown> }> = [];
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool(),
      worldCampaign: testWorldCampaignApplication({
        generatePlayableCharacterPreview: async (scope, request) => {
          calls.push({ scope: { ...scope }, request: { ...request } });
          return { character: { id: "trusted-edit-id", name: "Mara", characterText: "A patient observer.", rpgStats: [], defaultTriggers: [], source: {}, campaignUse: "playable", startingCastDefault: true, alwaysInContext: false } };
        }
      })
    }));
    const payload = {
      content: WORLD_CONTENT,
      prompt: "Deepen the observer.",
      characterId: "observer",
      progressKey: "character-preview:route-1"
    };

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/worlds/playable-characters/generate-preview",
        payload
      });
      expect(response.statusCode).toBe(200);
      expect(calls).toEqual([{
        scope: { ownerUserId: OWNER_ID },
        request: expect.objectContaining({
          prompt: "Deepen the observer.",
          characterId: "observer",
          progressKey: "character-preview:route-1"
        })
      }]);

      const spoofed = await app.inject({
        method: "POST",
        url: "/api/v1/worlds/playable-characters/generate-preview",
        payload: { ...payload, ownerUserId: "99999999-9999-4999-8999-999999999999" }
      });
      expect(spoofed.statusCode).toBe(400);
      expect(calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("rejects a malformed character preview projection instead of leaking collaborator fields", async () => {
    const leakMarker = "SERVER_ONLY_OWNER_MARKER";
    const app = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool(),
      worldCampaign: testWorldCampaignApplication({
        generatePlayableCharacterPreview: async () => ({
          character: { id: "trusted", name: "Mara", characterText: "Guidance", rpgStats: [], defaultTriggers: [], source: {} },
          ownerUserId: leakMarker
        }) as never
      })
    }));

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/worlds/playable-characters/generate-preview",
        payload: { content: WORLD_CONTENT, prompt: "Create", progressKey: "character-preview:strict" }
      });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain(leakMarker);
    } finally {
      await app.close();
    }
  });

  it("uses structured envelopes for sync 404s, initial SSE failures, and malformed service projections", async () => {
    const missingSyncApp = await buildServer(serverOptions({
      config: config(storageRoot),
      pool: mockPool(),
      worldCampaign: testWorldCampaignApplication({
        getCampaignSyncStatus: async () => {
          throw Object.assign(new Error("Campaign not found."), {
            name: "CampaignNotFoundError",
            statusCode: 404,
            details: { code: "campaign_not_found" }
          });
        }
      })
    }));
    const missingJobApp = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool({ missingJob: true }) }));
    const malformedJobApp = await buildServer(serverOptions({ config: config(storageRoot), pool: mockPool({ malformedJob: true }) }));
    try {
      const syncResponse = await missingSyncApp.inject({
        method: "GET",
        url: `/api/v1/campaigns/${CAMPAIGN_ID}/sync-status`,
        headers: { "x-correlation-id": "missing-sync-route" }
      });
      expect(syncResponse.statusCode).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(syncResponse.json())).toMatchObject({
        error: "CampaignNotFoundError",
        correlationId: "missing-sync-route",
        details: { code: "campaign_not_found" }
      });

      const streamResponse = await missingJobApp.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}/stream` });
      expect(streamResponse.statusCode).toBe(404);
      expect(streamResponse.headers["content-type"]).toContain("application/json");
      expect(apiErrorEnvelopeSchema.parse(streamResponse.json())).toMatchObject({ error: "Error", details: {} });

      const malformedResponse = await malformedJobApp.inject({ method: "GET", url: `/api/v1/generation-jobs/${JOB_ID}` });
      expect(malformedResponse.statusCode).toBe(500);
      expect(apiErrorEnvelopeSchema.parse(malformedResponse.json())).toMatchObject({ error: "Internal server error", details: {} });
    } finally {
      await Promise.all([missingSyncApp.close(), missingJobApp.close(), malformedJobApp.close()]);
    }
  });
});

describe("Story route coexistence", () => {
  it("serves each legacy and replacement Story URL without crossing surfaces", async () => {
    const storyStorageRoot = await mkdtemp(join(tmpdir(), "infinitequest-story-route-"));
    const app = await buildServer(serverOptions({ config: config(storyStorageRoot), pool: mockPool() }));
    try {
      const [legacyRoot, legacyCampaign, replacementRoot, replacementCampaign, worldLibrary, worldEditor, missingAsset] = await Promise.all([
        app.inject({ method: "GET", url: "/old/story" }),
        app.inject({ method: "GET", url: "/old/story/campaign-1" }),
        app.inject({ method: "GET", url: "/app/story" }),
        app.inject({ method: "GET", url: "/app/story/campaign-1" }),
        app.inject({ method: "GET", url: "/app/worlds" }),
        app.inject({ method: "GET", url: "/app/worlds/world-1/editor" }),
        app.inject({ method: "GET", url: "/app/assets/missing.js" })
      ]);

      for (const response of [legacyRoot, legacyCampaign, replacementRoot, replacementCampaign]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers.location).toBeUndefined();
        expect(response.headers["content-type"]).toContain("text/html");
      }
      expect(legacyRoot.body).toContain("legacy-client.js");
      expect(legacyCampaign.body).toContain("legacy-client.js");
      expect(replacementRoot.body).toContain('<div id="app"></div>');
      expect(replacementCampaign.body).toContain('<div id="app"></div>');
      expect(replacementRoot.body).not.toContain("legacy-client.js");
      expect(replacementCampaign.body).not.toContain("legacy-client.js");
      for (const response of [worldLibrary, worldEditor]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toContain("text/html");
        expect(response.body).toContain('<div id="app"></div>');
      }
      expect(missingAsset.statusCode).toBe(404);
      expect(missingAsset.headers["content-type"]).toContain("application/json");
    } finally {
      await app.close();
      await rm(storyStorageRoot, { recursive: true, force: true });
    }
  });
});
