import { providerAuthorityRevision, providerExecutionRevision } from "../../packages/database/src/provider-repository.js";
import { resolveGenerationResponseContractsV2 } from "../../services/runtime/src/generation-response-contract.js";
import { createCastContextPreview } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generationRequestSchema } from "../../packages/contracts/src/generation.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT, PROMPT_TEMPLATE_CATALOG, type PromptTemplateKey } from "../../packages/contracts/src/prompt-library.js";
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { runCastDiscoveryOnce } from "../../packages/application/src/campaign-cast/discovery.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createPostgresCampaignCastRepository, captureCastGenerationSnapshotWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { createPostgresGenerationCommandRepository } from "../../packages/database/src/generation-repository.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { resolveStoryMemoryPromptSnapshot } from "../../packages/database/src/prompt-repository.js";
import { resolveStoryMemoryPolicySnapshot, saveStoryMemoryEnrollment } from "../../packages/database/src/story-memory-policy-repository.js";
import { createGenerationExecutor, type GenerationExecutionCollaborators } from "../../services/runtime/src/generation-executor-adapter.js";
import { createProvider, loadPromptSnapshotForTest, providerPromptProtocolVersion, readTurnReportedCostsForTest } from "../helpers/provider-application-fixtures.js";
import { importLegacyStory } from "../helpers/memory-aware-services.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, HISTORY_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { selectCastContext } from "../../packages/domain/src/campaign-cast-context.js";
import type { StreamingIllustrationConfig } from "../../packages/application/src/illustration/types.js";
import { withoutGeneratedIds } from "../helpers/generated-ids.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const secret = "cast-generation-test-secret";
const source = "Mara, known as Silver Watcher, greets the traveler. Mara has blue eyes. Mara was a cartographer. Mara stands at the harbor.";
const disabledIllustration: StreamingIllustrationConfig = {
  enabled: false, sourcePolicy: "off", matchingScope: "world", confidenceProfile: "balanced", repetitionWindow: 5,
  providerProfileId: null, model: "", size: "1024x1024", aspectRatio: "1:1", quality: "auto", outputFormat: "png",
  maxAttempts: 3, segmentWordCount: 500, imagesPerSegment: 1, segmentPromptMode: "direct", refinementPrompt: "disabled",
  defaultRefinementPrompt: "disabled", artStyle: "", negativePrompt: "", defaultNegativePrompt: "",
  updatedAt: null, campaignImageProviderProfileId: null, campaignTextProviderProfileId: null
};
integration("campaign cast composed generation", () => {
  let pool: DatabasePool, ownerUserId: string, providerProfileId: string;
  const campaignIds: string[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    providerProfileId = (await createProvider(pool, { name: `Cast ${randomUUID()}`, providerType: "openai_compatible",
      providerRole: "text", baseUrl: "http://127.0.0.1:9911", defaultModel: "cast-test", contextWindowTokens: 32768,
      maxOutputTokens: 4096, temperature: 0, requestTimeoutMs: 5000, enabled: true, configuration: { textResponseFormatPolicy: "auto" } }, secret)).id;
  }, 60000);
  afterAll(async () => { await pool?.end(); });
  afterEach(async () => { await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]); });

  function commands(enabled = true, legacy = false, v3 = false) {
    return createPostgresGenerationCommandRepository(pool, {
      resolvePromptSnapshot: (client, owner, campaignId, policy) => policy
        ? resolveStoryMemoryPromptSnapshot(client, { ownerUserId: owner, campaignId, scope: "campaign" }, "off", policy.castContext === true, legacy ? "v1" : v3 ? "v3" : "v2")
        : loadPromptSnapshotForTest(client, owner, campaignId),
      promptProtocolVersion: providerPromptProtocolVersion,
      resolveStoryMemoryPolicySnapshot: async (client, scope) => {
        const policy = await resolveStoryMemoryPolicySnapshot(client, scope,
          { installedCapability: "r3", enforceEnabled: false, castContextEnabled: enabled, castDiscoveryEnabled: enabled });
        if (policy && v3 && policy.castContext) return { ...policy, contextProtocol: HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, promptProtocol: CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION };
        if (policy && !legacy && policy.castContext) return { ...policy, contextProtocol: HISTORY_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, promptProtocol: CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION };
        if (!policy || !legacy || !policy.castContext) return policy;
        const { castDiscoveryEnabled: _discovery, ...old } = policy;
        return { ...old, contextProtocol: "current-continuity-v5" as const, promptProtocol: "story-v17-campaign-cast" as const };
      },
      readTurnReportedCosts: (owner, _campaign, ids) => readTurnReportedCostsForTest(pool, owner, [...ids])
    });
  }

  async function campaign(foreign = false) {
    const fixture = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `Cast composed ${randomUUID()}`;
    fixture.turns = Array.from({ length: 8 }, (_, index) => ({ ...fixture.turns[0], id: `cast-${index + 1}`, turnNumber: index + 1,
      action: "Wait quietly.", narration: index === 0 ? (foreign ? "FOREIGN_CAST_SECRET waits alone." : source) : "Rain falls over the empty road." }));
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "cast-composed.story", story: fixture }));
    campaignIds.push(imported.campaignId);
    await pool.query("UPDATE campaign_memory_configs SET embedding_enabled=false WHERE campaign_id=$1", [imported.campaignId]);
    return { ownerUserId, campaignId: imported.campaignId };
  }

  it.each([false, true])("claims and retries a job using its frozen state-edit precedence (V3=%s)", async (v3) => {
    const scope = await campaign();
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [scope.campaignId]);
    const initial = await cast.initialize(scope);
    const person = await cast.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: { "state.location": "the docks" } });
    const turn = (await pool.query("SELECT turn_id AS id,effective_narration,correction_revision FROM effective_turn_narrations WHERE campaign_id=$1 AND turn_number=8", [scope.campaignId])).rows[0];
    await pool.query("UPDATE campaigns SET active_turn_number=8 WHERE id=$1", [scope.campaignId]);
    await cast.applyBatch(scope, { boundary: { turnNumber: 8, timelineRevision: initial.boundary.timelineRevision }, idempotencyKey: randomUUID(), commands: [{
      kind: "observe", characterId: person.character.id, field: "state.location", value: "the road", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
      evidence: { kind: "turn", turnId: turn.id, turnNumber: 8, narrationRevision: turn.correction_revision, sourceHash: sha256(turn.effective_narration), paragraphId: "p1", quote: turn.effective_narration }
    }] });
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r3", reviewMode: "off" }, { installedCapability: "r3", enforceEnabled: false });
    const queued = await commands(true, false, v3).enqueueAppend(scope, generationRequestSchema.parse({ action: "Ask Mara.", providerProfileId,
      idempotencyKey: randomUUID(), context: { budgetTokens: 16000 } }));
    const frozen = (await pool.query("SELECT generation_base_identity,context_options FROM generation_jobs WHERE id=$1", [queued.id])).rows[0];
    const authority = await withTransaction(pool, client => resolveGenerationAuthoritySnapshot(client, { ...scope, operationKind: "append", expectedTurnNumber: 9,
      baseIdentityVersion: "generation-base-v4", castContextVersion: "cast-context-v2", castDiscoveryEnabled: true,
      contextProtocol: v3 ? HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION : HISTORY_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, captureRecentWindow: true, recentWindowTurns: 11 }));
    expect(frozen.generation_base_identity.castFingerprint).toBe((authority.baseIdentity as { castFingerprint: string }).castFingerprint);
    expect(authority.castSnapshot!.fiction!.find(item => item.characterId === person.character.id)!.fields).toContainEqual(expect.objectContaining({ field: "state.location", value: v3 ? "the road" : "the docks", source: v3 ? "observation" : "override" }));
    const execution = createPostgresGenerationExecutionRepository(pool);
    const firstClaim = await execution.claimNext({ workerId: "v3-resume", leaseSeconds: 30 });
    expect(firstClaim?.jobId).toBe(queued.id);
    expect(await execution.loadExecutionPayload({ claim: firstClaim!, workerId: "v3-resume", leaseSeconds: 30 })).not.toBeNull();
    expect(await execution.markFailed({ ownerUserId, jobId: queued.id, workerId: "v3-resume", errorCode: "generation_failed", errorMessage: "Interrupted", recoveryMetadata: {} })).toBe(true);
    await commands(true, false, v3).retry({ ownerUserId, jobId: queued.id });
    const secondClaim = await execution.claimNext({ workerId: "v3-resume", leaseSeconds: 30 });
    expect(secondClaim?.jobId).toBe(queued.id);
    expect(await execution.loadExecutionPayload({ claim: secondClaim!, workerId: "v3-resume", leaseSeconds: 30 })).not.toBeNull();
    expect((await pool.query("SELECT generation_base_identity,context_options FROM generation_jobs WHERE id=$1", [queued.id])).rows[0]).toEqual(frozen);
    expect(await execution.markFailed({ ownerUserId, jobId: queued.id, workerId: "v3-resume", errorCode: "generation_failed", errorMessage: "Interrupted", recoveryMetadata: {} })).toBe(true);
    await cast.applyBatch(scope, { boundary: { turnNumber: 8, timelineRevision: initial.boundary.timelineRevision }, idempotencyKey: randomUUID(), commands: [{
      kind: "observe", characterId: person.character.id, field: "state.location", value: "the lane", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
      evidence: { kind: "turn", turnId: turn.id, turnNumber: 8, narrationRevision: turn.correction_revision, sourceHash: sha256(turn.effective_narration), paragraphId: "p1", quote: turn.effective_narration }
    }] });
    await commands(true, false, v3).retry({ ownerUserId, jobId: queued.id });
    const staleClaim = await execution.claimNext({ workerId: "v3-resume", leaseSeconds: 30 });
    expect(staleClaim?.jobId).toBe(queued.id);
    expect(await execution.loadExecutionPayload({ claim: staleClaim!, workerId: "v3-resume", leaseSeconds: 30 })).toBeNull();
    expect((await pool.query("SELECT status,error_code FROM generation_jobs WHERE id=$1", [queued.id])).rows[0]).toEqual({ status: "recoverable", error_code: "generation_authority_stale" });
  });

  it("previews current scoped character selection without dispatch or authority writes", async () => {
    const scope = await campaign(), foreign = await campaign(true);
    await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [scope.campaignId, providerProfileId]);
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r1", reviewMode: "off" }, { installedCapability: "r3", enforceEnabled: true });
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await cast.initialize(scope);
    const person = await cast.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: { "story.role": "guide" } });
    const preview = createCastContextPreview(pool, { castContextEnabled: true, storyMemoryCapability: "r3", storyMemoryEnforceEnabled: true });
    const counts = async () => (await pool.query(`SELECT (SELECT count(*) FROM generation_jobs WHERE campaign_id=$1) AS jobs,
      (SELECT count(*) FROM campaign_cast_events WHERE campaign_id=$1) AS events,
      (SELECT count(*) FROM campaign_cast_discovery_jobs WHERE campaign_id=$1) AS discovery`, [scope.campaignId])).rows[0];
    const before = await counts();
    const value = await preview(scope.ownerUserId, scope.campaignId, { query: "Ask Mara.", inputMode: "action" });
    expect(value.disabledReason).toBeNull();
    expect(value.selected).toContainEqual({ characterId: person.character.id, name: "Mara", reason: "direct_reference" });
    expect(JSON.stringify(value)).not.toMatch(/FOREIGN_CAST|scratchpad|promptContext|authoritativeRules|guide/);
    expect(await counts()).toEqual(before);
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r3", reviewMode: "enforce" }, { installedCapability: "r3", enforceEnabled: true });
    const reviewed = await preview(scope.ownerUserId, scope.campaignId, { query: "Ask Mara.", inputMode: "action" });
    expect(reviewed.disabledReason).toBeNull();
    expect(reviewed.selected.some(item => item.characterId === person.character.id)).toBe(true);
    expect(await counts()).toEqual(before);

    expect((await preview(scope.ownerUserId, scope.campaignId, { query: "Ask Mara.", budgetTokens: 0, inputMode: "action" })).budgetTokens).toBe(0);
    await expect(preview(randomUUID(), scope.campaignId, { query: "Mara", inputMode: "action" })).rejects.toThrow("Campaign not found");
    expect((await preview(foreign.ownerUserId, foreign.campaignId, { query: "Mara", inputMode: "action" })).selected).toEqual([]);
    const updated = await cast.edit(scope, person.character.id, { expectedCastRevision: person.revision, expectedBoundary: person.boundary,
      expectedCharacterRevision: person.character.revision, idempotencyKey: randomUUID(), ignored: true });
    const changed = await preview(scope.ownerUserId, scope.campaignId, { query: "Ask Mara.", inputMode: "action" });
    expect(changed.castRevision).toBe(updated.revision); expect(changed.castRevision).not.toBe(value.castRevision);
    expect(changed.omitted).toContainEqual({ characterId: person.character.id, reason: "ignored" });
    expect((await createCastContextPreview(pool, { castContextEnabled: false, storyMemoryCapability: "r3" })(scope.ownerUserId, scope.campaignId, { query: "Mara", inputMode: "action" })).disabledReason).toContain("disabled");
    for (const level of ["off", "track"]) {
      await pool.query("UPDATE campaigns SET character_tracking=$2 WHERE id=$1", [scope.campaignId, level]);
      expect((await preview(scope.ownerUserId, scope.campaignId, { query: "Ask Mara.", inputMode: "action" })).disabledReason)
        .toBe("Character tracking for this campaign does not send supporting characters to the story.");
    }
    await pool.query("UPDATE campaigns SET character_tracking=NULL WHERE id=$1", [scope.campaignId]);
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r1", reviewMode: "off" }, { installedCapability: "r3", enforceEnabled: true });
    const providerBefore = (await pool.query("SELECT provider_type,text_selection,default_model FROM provider_profiles WHERE id=$1", [providerProfileId])).rows[0];
    try {
      await pool.query("UPDATE provider_profiles SET provider_type='openrouter',text_selection=$2,default_model='@preset/preview' WHERE id=$1", [providerProfileId, JSON.stringify({ kind: "openrouter_preset", slug: "preview" })]);
      expect((await preview(scope.ownerUserId, scope.campaignId, { query: "Mara", inputMode: "action" })).disabledReason).toContain("locally saved");
      const queued = await commands().enqueueAppend(scope, generationRequestSchema.parse({ action: "Wait.", providerProfileId, model: "@preset/preview", idempotencyKey: randomUUID(), context: { budgetTokens: 32000 } }));
      const profileRevision = await withTransaction(pool, client => providerExecutionRevision(client, scope.ownerUserId, providerProfileId));
      if (!profileRevision) throw new Error("Missing execution revision for the preview fixture.");
      const draft = { version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "preview" }, preset: { slug: "preview", versionId: "v1", configHash: "a".repeat(64) },
        candidates: [{ modelId: "cast-test", providerPolicy: {}, contextWindowTokens: 32768, maxOutputTokens: 4096 }], presetSystemPrompt: "Private preset canary.",
        parameters: {}, endpointReference: "private-endpoint", credentialReference: providerProfileId, profileRevision, authorityRevision: "v1", requestTimeoutMs: 5000, protocolVersion: "story-openrouter-preset-v2", routeBasisHash: "0".repeat(64) };
      const routeBasis = { ...draft, routeBasisHash: textExecutionRouteBasisHash(draft) };
      const contracts = resolveGenerationResponseContractsV2({ queuedPolicy: { version: 2, policy: "required", providerProfileId,
        admission: { mode: "json_schema", basis: "preset_trusted" }, authority: { kind: "preset_trusted", routeBasisHash: routeBasis.routeBasisHash,
          selection: routeBasis.selection, endpointReference: routeBasis.endpointReference, credentialReference: providerProfileId, authorityRevision: "v1", profileRevision },
        operationClosureVersion: 2, invocationKeys: ["story:nonstream"] }, capabilityEvidenceHash: "a".repeat(64), routeProtocolVersion: routeBasis.protocolVersion });
      await pool.query("UPDATE generation_jobs SET orchestration_private=$2 WHERE id=$1", [queued.id, JSON.stringify({ textExecutionRouteBasis: routeBasis, frozenResponseContracts: contracts })]);
      // A cached route without a recorded source cannot stand in for the saved profile.
      expect((await preview(scope.ownerUserId, scope.campaignId, { query: "Mara", inputMode: "action" })).disabledReason).toContain("locally saved");
      await pool.query(`UPDATE generation_jobs SET context_options=jsonb_set(context_options,'{routeSettingsSource}','"profile"')
        WHERE id=$1`, [queued.id]);
      const cachedPreview = await preview(scope.ownerUserId, scope.campaignId, { query: "Mara", inputMode: "action" });
      expect(cachedPreview.disabledReason).toBeNull();
      expect(JSON.stringify(cachedPreview)).not.toMatch(/private-endpoint|Private preset|routeBasis/);
    } finally {
      await pool.query("UPDATE provider_profiles SET provider_type=$2,text_selection=$3,default_model=$4 WHERE id=$1", [providerProfileId, providerBefore.provider_type, JSON.stringify(providerBefore.text_selection), providerBefore.default_model]);
    }

  });

  it.each([["action", true, false, false, false], ["scene", true, false, false, false], ["action", false, false, false, false], ["scene", false, false, false, false],
    ["action", true, true, false, false], ["scene", true, true, false, false], ["action", false, false, true, false], ["scene", false, false, true, false],
    ["action", true, false, false, true], ["action", true, false, true, false]] as const)
    ("preserves %s generation with cast=%s, commit race=%s, historical retry=%s and admission outage=%s", async (mode, enabled, race, historicalRetry, admissionOutage) => {
    const scope = await campaign(), foreign = await campaign(true);
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, discoveryEnabled: true, castPresetsEnabled: true });
    await cast.initialize(scope);
    const privacyCapture = enabled && mode === "action" && !race && !historicalRetry && !admissionOutage;
    if (privacyCapture) {
      const world = (await pool.query("SELECT w.id,w.content FROM world_versions w JOIN campaigns c ON c.world_version_id=w.id WHERE c.id=$1", [scope.campaignId])).rows[0];
      world.content.playableCharacters = [...(world.content.playableCharacters ?? []), { id: "privacy-canary", name: "Canary", campaignUse: "supporting", characterText: "", profile: { story: { role: "A safe keeper. <think>PRIVATE_REASONING_CANARY.</think> Roll 1d20. She watches the harbor.", background: "api_key=PRIVATE_CREDENTIAL_CANARY", extension: "PRIVATE_EXTENSION_CANARY" }, appearance: { hair: "silver", extension: "PRIVATE_VISUAL_CANARY" } } }];
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [world.id, JSON.stringify(world.content)]);
      const seed = await cast.fromWorldPreview!(scope, { characterId: "privacy-canary" });
      await cast.fromWorld!(scope, { characterId: "privacy-canary", expectedWorldVersionId: world.id, previewFingerprint: seed.previewFingerprint,
        expectedCastRevision: seed.castRevision, expectedBoundary: seed.boundary, idempotencyKey: randomUUID() });
    }
    const foreignCast = await cast.initialize(foreign);
    const foreignPerson = await cast.create(foreign, { expectedCastRevision: foreignCast.revision, expectedBoundary: foreignCast.boundary,
      idempotencyKey: randomUUID(), name: "Foreign witness", aliases: ["Silver Watcher"], profile: { "story.role": "FOREIGN_CAST_PROFILE" } });
    const turn = (await pool.query("SELECT id FROM turns WHERE campaign_id=$1 AND turn_number=1", [scope.campaignId])).rows[0];
    const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "cast-test" }, preset: null,
      candidates: [{ modelId: "cast-test", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }], presetSystemPrompt: "",
      parameters: {}, endpointReference: "fixture-endpoint", credentialReference: providerProfileId, profileRevision: "fixture",
      authorityRevision: "fixture", requestTimeoutMs: 30000, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
    await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope, turnId: turn.id, enabled: true,
      execution: { providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) } }));
    expect(await runCastDiscoveryOnce({ workerId: "cast-composed", repository: createCastDiscoveryJobRepository(pool, () => true), extractor: {
      async extract(claim) {
        expect(claim.source.turnNumber).toBe(1);
        return { version: 1, characters: [{ localKey: "mara", existingCharacterId: null, name: "Mara", aliases: ["Silver Watcher"],
          identityEvidence: [{ paragraphId: "p1", quote: source }], observations: [
            { field: "appearance.description", value: "blue eyes", quote: "Mara has blue eyes." },
            { field: "story.role", value: "cartographer", quote: "Mara was a cartographer." },
            { field: "state.location", value: "harbor", quote: "Mara stands at the harbor." }
          ].map((item) => ({ ...item, mode: "fact", speakerCharacterId: null, paragraphId: "p1" })) }] };
      }
    } })).toBe("complete");
    const pending = (await pool.query("SELECT reason FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [scope.campaignId])).rows;
    expect(pending).toEqual([]);
    const receipts = (await pool.query("SELECT validation_summary FROM campaign_cast_discovery_receipts WHERE campaign_id=$1", [scope.campaignId])).rows;
    expect(receipts).toMatchObject([{ validation_summary: { accepted: 1, unresolved: 0, rejected: [],
      worldIdentitySnapshot: { worldVersionId: expect.any(String), identities: expect.any(Array) } } }]);
    expect(JSON.stringify(receipts)).not.toMatch(/PRIVATE_REASONING_CANARY|PRIVATE_CREDENTIAL_CANARY|PRIVATE_EXTENSION_CANARY|PRIVATE_VISUAL_CANARY/);
    const current = await cast.current(scope), person = current.characters.find((item) => item.name === "Mara")!;
    expect(person).toMatchObject({ origin: { kind: "discovered" }, aliases: ["Silver Watcher"] });
    let edited = await cast.edit(scope, person.id, { expectedCastRevision: current.revision, expectedCharacterRevision: person.revision,
      expectedBoundary: current.boundary, idempotencyKey: randomUUID(), setOverrides: { "appearance.description": "gray eyes" } });
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r3", reviewMode: "off" }, { installedCapability: "r3", enforceEnabled: false });
    const enqueue = (castEnabled = enabled) => commands(castEnabled, historicalRetry && enabled).enqueueAppend(scope, generationRequestSchema.parse({ action: privacyCapture ? "The Silver Watcher and Canary return to the road." : "The Silver Watcher returns to the road.",
      providerProfileId, idempotencyKey: randomUUID(), requestedInputMode: mode, resolvedInputMode: mode, inputModeSource: "explicit",
      context: { budgetTokens: 16000, compression: "full", recentTurns: 2 } }));
    const queued = await enqueue();
    const legacyBefore = historicalRetry && enabled ? await withTransaction(pool, client => captureCastGenerationSnapshotWithClient(client, scope, { discoveryEnabled: true, version: "cast-context-v1" })) : null;
    const legacySelection = legacyBefore ? selectCastContext({ snapshot: legacyBefore.snapshot, direction: "The Silver Watcher returns to the road.", currentScene: "", openThreads: [], budgetTokens: 3000 }) : null;
    const requests: { operation: string; input: string; previousResponseId: unknown }[] = [];
    let operation = "";
    const collaborators: GenerationExecutionCollaborators = {
      characterTracking: { castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: true, castContextEnabled: true },
      memory: memoryGeneration(pool, secret),
      illustration: { loadStreamingIllustrationConfig: async () => disabledIllustration,
        createProvisionalSet: async () => null, createProvisionalSegment: async () => false,
        promoteProvisionalSet: async () => undefined, orphanProvisionalSet: async () => undefined,
        enqueueAcceptedTurnIllustrationSegments: async () => null } as GenerationExecutionCollaborators["illustration"],
      loadTextExecution: async () => ({ id: providerProfileId, name: "Cast synthetic", providerRole: "text", providerType: "openai_compatible",
        authorityRevision: (await withTransaction(pool, client => providerAuthorityRevision(client, ownerUserId, providerProfileId)))!,
        model: "cast-test", endpointIdentity: sha256("http://127.0.0.1:9911"), contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, requestTimeoutMs: 5000, configuration: { textResponseFormatPolicy: "auto" },
        execute: async (request: { input?: string }) => {
          requests.push({ operation, input: String(request.input), previousResponseId: (request as { previousResponseId?: string }).previousResponseId });
          if (race && operation === "story_generation") {
            await expect(cast.edit(scope, person.id, { expectedCastRevision: edited.revision, expectedCharacterRevision: edited.character.revision,
              expectedBoundary: edited.boundary, idempotencyKey: randomUUID(), setOverrides: { "appearance.description": "amber eyes" } }))
              .rejects.toMatchObject({ code: "cast_generation_active" });
            // Simulate an out-of-band writer bypassing the public active-generation guard.
            await cast.applyBatch(scope, { boundary: edited.boundary, idempotencyKey: randomUUID(),
              commands: [{ kind: "override", characterId: person.id, field: "appearance.description", value: "amber eyes" }] });
          }
          const content = operation === "scene_coverage_validation"
            ? JSON.stringify({ covered: true, missing_required_beats: [], contradictions: [] })
            : JSON.stringify({ narration: "Mara returns to the road, her gray eyes following the rain.",
              choices: ["Greet Mara.", "Ask about the map.", "Walk down the road.", "Wait by the gate."], custom_action_suggestion: "Ask Mara about her travels.",
              scratchpad: "Mara returned.", tracker_updates: [], image_prompt: "A traveler beside a wet road.", continuity_summary: "Mara returned to the road.",
              canonical_facts: ["Mara returned to the road."], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
          return { content, responseId: randomUUID(), finishReason: "stop", outputLimited: false, modelInstanceId: "cast-synthetic",
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, reportedCost: null, rawMetadata: {} };
        } }),
      ...(admissionOutage ? {
        prepareCastDiscoveryExecution: async ({ execution }: { execution: { id: string } }) => {
          expect(execution.id).toBe(providerProfileId);
          throw Object.assign(new Error("CAST_PRIVATE_STORY_CANARY provider secret"), { code: "provider_unavailable" });
        },
        prepareIllustrationTextExecution: async () => { throw new Error("ILLUSTRATION_PRIVATE_CANARY"); }
      } : {}),
      onProviderDispatch: (value) => { operation = value; },
      promptFromSnapshot: (snapshot, key) => (snapshot as Record<string, { content?: string }> | undefined)?.[key as PromptTemplateKey]?.content ?? PROMPT_TEMPLATE_CATALOG[key].defaultContent,
      recordProfileCost: async () => null, attributeGenerationCostsToTurn: async () => undefined
    };
    const baseRepository = createPostgresGenerationExecutionRepository(pool), commitErrors: unknown[] = [];
    const repository = { ...baseRepository, async commitAcceptedTurn(input: Parameters<typeof baseRepository.commitAcceptedTurn>[0]) {
      try { return await baseRepository.commitAcceptedTurn(input); }
      catch (error) { commitErrors.push(error); throw error; }
    } };
    const claim = await repository.claimNext({ workerId: "cast-generation", leaseSeconds: 30 });
    expect(claim?.jobId).toBe(queued.id);
    const executed = historicalRetry
      ? await repository.markFailed({ ownerUserId, jobId: queued.id, workerId: "cast-generation", errorCode: "generation_failed",
        errorMessage: "Synthetic interruption before provider dispatch.", recoveryMetadata: {} })
      : await createGenerationExecutor({ pool, repository, collaborators }).execute({ claim: claim!, workerId: "cast-generation", leaseSeconds: 30 });
    expect(executed, JSON.stringify((await pool.query("SELECT status,error_code,error_message FROM generation_jobs WHERE id=$1", [queued.id])).rows)).toBe(true);
    if (historicalRetry) {
      expect((await pool.query("SELECT status FROM generation_jobs WHERE id=$1", [queued.id])).rows[0].status).toBe("failed");
      const frozen = (await pool.query("SELECT generation_base_identity,context_options,prompt_snapshot,prompt_protocol_version FROM generation_jobs WHERE id=$1", [queued.id])).rows[0];
      if (enabled) expect(frozen.context_options.storyMemoryPolicy).toMatchObject({ contextProtocol: "current-continuity-v5", promptProtocol: "story-v17-campaign-cast" });
      if (!enabled) edited = await cast.edit(scope, person.id, { expectedCastRevision: edited.revision, expectedCharacterRevision: edited.character.revision,
        expectedBoundary: edited.boundary, idempotencyKey: randomUUID(), setOverrides: { "appearance.description": "violet eyes" } });
      await commands(true).retry({ ownerUserId, jobId: queued.id });
      expect((await pool.query("SELECT generation_base_identity,context_options,prompt_snapshot,prompt_protocol_version FROM generation_jobs WHERE id=$1", [queued.id])).rows[0]).toEqual(frozen);
      if (legacyBefore) {
        const replay = await withTransaction(pool, client => captureCastGenerationSnapshotWithClient(client, scope, { discoveryEnabled: true, version: "cast-context-v1" }));
        const replaySelection = selectCastContext({ snapshot: replay.snapshot, direction: "The Silver Watcher returns to the road.", currentScene: "", openThreads: [], budgetTokens: 3000 });
        expect(replay.fingerprint).toBe(legacyBefore.fingerprint);
        expect(replaySelection.content).toBe(legacySelection!.content);
        expect(replaySelection.records.flatMap(record => record.fields.map(field => field.evidenceId))).toEqual(legacySelection!.records.flatMap(record => record.fields.map(field => field.evidenceId)));
      }
      const retried = await repository.claimNext({ workerId: "cast-generation", leaseSeconds: 30 });
      expect(retried?.jobId).toBe(queued.id);
      expect(await createGenerationExecutor({ pool, repository, collaborators }).execute({ claim: retried!, workerId: "cast-generation", leaseSeconds: 30 })).toBe(true);
    }
    if (race) {
      expect(commitErrors).toEqual([expect.objectContaining({ code: "stale_campaign" })]);
      expect((await pool.query("SELECT status,error_code,result_turn_id FROM generation_jobs WHERE id=$1", [queued.id])).rows)
        .toEqual([{ status: "failed", error_code: "generation_failed", result_turn_id: null }]);
      expect((await pool.query("SELECT active_turn_number FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0].active_turn_number).toBe(8);
      expect(requests.find((request) => request.operation === "story_generation")!.input).toContain("gray eyes");
      return;
    }
    expect((await pool.query("SELECT status,error_code,error_message FROM generation_jobs WHERE id=$1", [queued.id])).rows,
      JSON.stringify((await pool.query("SELECT orchestration_private->'generationReview'->'reasons' AS reasons FROM generation_jobs WHERE id=$1", [queued.id])).rows))
      .toEqual([{ status: "completed", error_code: null, error_message: null }]);
    const outgoing = requests.findLast((request) => request.operation === "story_generation")!;
    expect(outgoing).toBeDefined();
    expect(outgoing.previousResponseId).toBeUndefined();
    const payload = JSON.parse(outgoing.input).authoritative_context;
    expect(JSON.parse(outgoing.input).current_turn_input.mode).toBe(mode);
    if (enabled) {
      expect(payload.cast.characters).toEqual(expect.arrayContaining([expect.objectContaining({ characterId: person.id, name: "Mara",
        fields: expect.arrayContaining([expect.objectContaining({ field: "appearance.description", value: "gray eyes", authority: "user" }),
          expect.objectContaining({ field: "story.role", source: expect.objectContaining({ turnNumber: 1 }) })]) })]));
      expect(payload.cast.notice).toContain("incomplete");
      if (historicalRetry && enabled) expect(JSON.stringify(payload.cast)).not.toContain('"state.location"');
      else expect(JSON.stringify(payload.cast)).toContain('"state.location"');
    } else expect(payload).not.toHaveProperty("cast");
    if (historicalRetry) expect(outgoing.input).not.toContain("violet eyes");
    if (legacySelection) expect(payload.cast).toEqual(JSON.parse(legacySelection.content));
    if (privacyCapture) {
      expect(payload.cast.characters.find((entry: { name: string }) => entry.name === "Canary").fields).toEqual(expect.arrayContaining([
        { field: "story.role", value: expect.any(String), authority: "authored", source: { kind: "world" } }
      ]));
      expect(JSON.stringify(payload.cast)).not.toContain("evidenceId");
      expect(outgoing.input).toContain("A safe keeper");
      expect(outgoing.input).toContain("silver");
      expect(withoutGeneratedIds(outgoing.input)).not.toMatch(/PRIVATE_REASONING_CANARY|PRIVATE_CREDENTIAL_CANARY|PRIVATE_EXTENSION_CANARY|PRIVATE_VISUAL_CANARY|1d20/);
    }
    expect(outgoing.input).not.toContain("FOREIGN_CAST_SECRET");
    expect(outgoing.input).not.toContain("FOREIGN_CAST_PROFILE");
    expect(outgoing.input).not.toContain(foreignPerson.character.id);
    const job = (await pool.query("SELECT status,result_turn_id FROM generation_jobs WHERE id=$1", [queued.id])).rows[0];
    expect(job).toMatchObject({ status: "completed", result_turn_id: expect.any(String) });
    if (admissionOutage) {
      expect((await pool.query("SELECT orchestration_private->'castDiscoveryAdmission' AS admission FROM generation_jobs WHERE id=$1", [queued.id])).rows[0].admission)
        .toEqual({ status: "unavailable" });
      expect((await pool.query("SELECT turn_number FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number", [scope.campaignId])).rows)
        .toEqual([{ turn_number: 1 }, { turn_number: 9 }]);
    }
    const nextEnabled = enabled || historicalRetry;
    const next = await enqueue(nextEnabled);
    const authority = await withTransaction(pool, (client) => resolveGenerationAuthoritySnapshot(client,
      { ...scope, operationKind: "append", expectedTurnNumber: 10, baseIdentityVersion: nextEnabled ? "generation-base-v4" : "generation-base-v3", castContextVersion: historicalRetry && enabled ? "cast-context-v1" : "cast-context-v2", castDiscoveryEnabled: historicalRetry && enabled ? true : nextEnabled }));
    if (nextEnabled) {
      expect(authority.castSnapshot).toMatchObject({ revision: expect.any(Number), boundary: { turnNumber: 9 },
        characters: expect.arrayContaining([expect.objectContaining({ id: person.id, profile: expect.objectContaining({ "appearance.description": historicalRetry && !enabled ? "violet eyes" : "gray eyes" }) })]) });
      if (!("castFingerprint" in authority.baseIdentity)) throw new Error("Next generation did not capture cast authority.");
      expect((await pool.query("SELECT generation_base_identity FROM generation_jobs WHERE id=$1", [next.id])).rows[0].generation_base_identity.castFingerprint)
        .toBe(authority.baseIdentity.castFingerprint);
    } else {
      expect(authority.castSnapshot).toBeUndefined();
      expect((await pool.query("SELECT generation_base_identity FROM generation_jobs WHERE id=$1", [next.id])).rows[0].generation_base_identity.version)
        .toBe("generation-base-v3");
    }
    expect((await pool.query("SELECT active_turn_number FROM campaigns WHERE id=$1", [foreign.campaignId])).rows[0].active_turn_number).toBe(8);
    await commands().cancel({ ownerUserId, jobId: next.id });
  }, 60000);
});
