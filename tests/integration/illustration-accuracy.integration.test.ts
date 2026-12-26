import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IllustrationPromptRefinementPort, IllustrationWorkerPorts } from "../../packages/application/src/index.js";
import { createIllustrationApplication } from "../../packages/application/src/index.js";
import { illustrationConfigSchema } from "../../packages/contracts/src/generation.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { createPostgresIllustrationAssetPublicationRepository } from "../../packages/database/src/illustration-asset-publication-repository.js";
import { createPostgresIllustrationRepositories } from "../../packages/database/src/illustration-repository.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { reconcileNextAcceptedStreamingIllustration } from "../../packages/database/src/generation-execution-repository.js";
import type { IllustrationCast } from "../../packages/contracts/src/illustration-cast.js";
import { readIllustrationCastSource } from "../../packages/database/src/turn-illustration-cast.js";
import { readTurnVisualReference } from "../../packages/database/src/turn-visual-reference.js";
import { characterVisualReference } from "../../packages/domain/src/world-characters.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { segmentIllustrationText } from "../../packages/domain/src/illustrations.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { logger } from "../../packages/logger/src/index.js";
import { createProviderNetworkPolicy } from "../../packages/security/src/provider-network-policy.js";
import { ContextBudgetError } from "../../packages/story-engine/src/context-budget.js";
import { createProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import { UnusableIllustrationPromptError } from "../../services/runtime/src/illustration-platform-adapter.js";
import { createIllustrationRepositoryFactories } from "../../services/runtime/src/illustration-repository-bindings.js";
import { createApiIllustrationApplication as composeApiIllustration, createIllustrationWorkerPorts } from "../../services/runtime/src/illustration-composition.js";
import { enqueueIllustration, retryImageJob, runImageJob } from "../../services/runtime/src/illustration-image-job-adapter.js";
import { runIllustrationResolutionJob } from "../../services/runtime/src/illustration-resolution-job-adapter.js";
import {
  createProvisionalSegment,
  createProvisionalSet,
  describeSegmentIllustration,
  generateTurnIllustrationSegments,
  loadConfig,
  orphanProvisionalSet,
  prepareCampaignIllustrationTextExecution,
  promoteProvisionalSet,
  regenerateSegmentIllustration,
  runIllustrationPromptJob
} from "../../services/runtime/src/illustration-segment-job-adapter.js";
import { createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { importLegacyStory } from "../helpers/memory-aware-services.js";
import { apiProviderGraph, createProvider } from "../helpers/provider-application-fixtures.js";
import { createApiIllustrationApplication } from "../helpers/runtime-application-fixtures.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const credentialSecret = "illustration-accuracy-secret";

integration("illustration accuracy", () => {
  let pool: DatabasePool;
  let ownerUserId = "";
  let imageProviderId = "";

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    imageProviderId = (await createProvider(pool, {
      name: `Illustration accuracy ${crypto.randomUUID()}`,
      providerType: "openai_compatible",
      providerRole: "image",
      baseUrl: "http://127.0.0.1:9912",
      defaultModel: "accuracy-image-model",
      contextWindowTokens: 32768,
      maxOutputTokens: 4096,
      temperature: 0,
      enabled: true,
      configuration: {}
    }, credentialSecret)).id;
  });

  afterAll(async () => {
    await pool.end();
  });

  function providers() {
    return apiProviderGraph(pool, credentialSecret).illustration;
  }

  function application() {
    return createIllustrationApplication(
      createPostgresIllustrationRepositories(pool, createIllustrationRepositoryFactories(providers()))
    );
  }

  async function campaign(config: Record<string, unknown> = {}) {
    const fixture = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    // Distinct imports need distinct titles; letters cannot resemble dice notation.
    const suffix = crypto.randomUUID().replaceAll("-", "").replace(/[0-9]/g, (digit) => String.fromCharCode(103 + Number(digit)));
    fixture.world.title = `Lantern Coast ${suffix}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({
      sourceName: "illustration-accuracy.story",
      story: fixture
    }));
    await application().setIllustrationConfig({ ownerUserId, campaignId: imported.campaignId }, illustrationConfigSchema.parse({
      enabled: true,
      sourcePolicy: "generate_only",
      providerProfileId: imageProviderId,
      model: "accuracy-image-model",
      segmentWordCount: 100,
      ...config
    }));
    return imported;
  }

  /** A generation that is still streaming turn 3: its children have no accepted turn yet. */
  async function streamingGeneration(campaignId: string) {
    return (await pool.query<{ id: string }>(
      `INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status,requested_model)
       VALUES ($1,$2,$3,$4,3,'Cross the bridge','generating','fixture') RETURNING id`,
      [ownerUserId, campaignId, imageProviderId, crypto.randomUUID()]
    )).rows[0]!;
  }

  async function provisionalSegments(campaignId: string, generationJobId: string, texts: string[]) {
    const set = (await pool.query<{ id: string }>(
      `INSERT INTO turn_illustration_sets(owner_user_id,campaign_id,generation_job_id,source_text_hash,segment_word_count,images_per_segment,prompt_mode,status)
       VALUES ($1,$2,$3,$4,100,1,'ai_refined','provisional') RETURNING id`,
      [ownerUserId, campaignId, generationJobId, sha256("provisional")]
    )).rows[0]!;
    const ids: string[] = [];
    let offset = 0;
    for (const [ordinal, text] of texts.entries()) {
      const segment = (await pool.query<{ id: string }>(
        `INSERT INTO turn_illustration_segments(owner_user_id,campaign_id,generation_job_id,illustration_set_id,ordinal,start_offset,end_offset,start_word,end_word,source_text,source_text_hash,direct_prompt,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,0,1,$8,$9,$8,'refining') RETURNING id`,
        [ownerUserId, campaignId, generationJobId, set.id, ordinal, offset, offset + text.length, text, sha256(text)]
      )).rows[0]!;
      offset += text.length;
      ids.push(segment.id);
    }
    return { setId: set.id, segmentIds: ids };
  }

  async function queuePromptJob(campaignId: string, generationJobId: string, segmentId: string) {
    await pool.query(
      `INSERT INTO illustration_prompt_jobs(owner_user_id,campaign_id,generation_job_id,segment_id,provider_profile_id,requested_model,prompt_snapshot)
       VALUES ($1,$2,$3,$4,$5,'fixture-text',$6)`,
      [ownerUserId, campaignId, generationJobId, segmentId, imageProviderId,
        JSON.stringify({ illustration_refinement: { content: "Refine the excerpt.", hash: "fixture", source: "shipped" } })]
    );
  }

  type RefinedPrompt = Awaited<ReturnType<IllustrationPromptRefinementPort["refinePrompt"]>>;
  function capturingRefinement(answer: Pick<RefinedPrompt, "prompt" | "characters"> = { prompt: "A lantern bridge at dusk" }) {
    const requests: Parameters<IllustrationPromptRefinementPort["refinePrompt"]>[0][] = [];
    const port: IllustrationPromptRefinementPort = {
      async refinePrompt(request) {
        requests.push(request);
        return { providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, metadata: {}, ...answer };
      }
    };
    return { port, requests };
  }

  const noCosts = { recordIllustrationCost: async () => null };

  it("tells the prompt request about a change of clothes several passages back", async () => {
    const imported = await campaign({ segmentPromptMode: "ai_refined" });
    const generation = await streamingGeneration(imported.campaignId);
    const { segmentIds } = await provisionalSegments(imported.campaignId, generation.id, [
      "Mira hangs her cloak on a nail and pulls on a green oilskin. ", `${"The path goes on between the stones. ".repeat(20)}`, `${"The rain does not stop. ".repeat(20)}`, "She lifts the lantern."
    ]);
    await queuePromptJob(imported.campaignId, generation.id, segmentIds[3]!);
    const refinement = capturingRefinement();
    await expect(runIllustrationPromptJob(pool, "accuracy-worker", 30, refinement.port, noCosts, providers())).resolves.toBe(true);
    const { storyContext } = refinement.requests[0]!;
    expect(storyContext).toContain("Earlier in this turn: Mira hangs her cloak on a nail and pulls on a green oilskin.");
    expect(storyContext).toContain("The rain does not stop.");
    expect(storyContext).not.toContain("She lifts the lantern.");
  });

  it("gives a streamed segment's refinement the world, previous turn, and earlier segment context", async () => {
    const imported = await campaign({ segmentPromptMode: "ai_refined", artStyle: "Ink wash on rice paper" });
    const generation = await streamingGeneration(imported.campaignId);
    const { segmentIds } = await provisionalSegments(imported.campaignId, generation.id, [
      "Mira steps onto the rope bridge above the black river. ",
      "She raises the brass lantern and the fog parts around her."
    ]);
    await pool.query("UPDATE turn_illustration_sets SET character_visual_reference='Hair: copper braid' WHERE generation_job_id=$1", [generation.id]);
    await queuePromptJob(imported.campaignId, generation.id, segmentIds[1]!);
    const refinement = capturingRefinement();

    await expect(runIllustrationPromptJob(pool, "accuracy-worker", 30, refinement.port, noCosts, providers())).resolves.toBe(true);

    expect(refinement.requests).toHaveLength(1);
    const context = refinement.requests[0]!.storyContext;
    expect(context).toContain("World: Lantern Coast");
    expect(context).toContain("Object Gamma remains at Location Beta.");
    expect(context).toContain("Earlier in this turn: Mira steps onto the rope bridge above the black river.");
    expect(context).toContain("Art style (fixed for every illustration): Ink wash on rice paper");
    expect(context).not.toContain("d100");
    // This passage is from before cast lists, so the leader's reference is still in the context.
    expect(context).toContain("Player character appearance");
    expect(refinement.requests[0]!.castList).toBeUndefined();
    expect((await pool.query("SELECT prompt FROM image_jobs WHERE segment_id=$1", [segmentIds[1]])).rows[0].prompt)
      .toMatch(/^Art style: Ink wash on rice paper\n\nA lantern bridge at dusk[\s\S]*CANONICAL CHARACTER REFERENCE:/u);
  });

  const acceptedNarration = [
    "The ferry groaned against the pilings while Mira counted the lanterns along the quay. Fog rolled in from the estuary and swallowed the far bank, leaving only the bells to mark the channel.",
    "A gull screamed overhead as the harbor master unrolled a soaked chart across a barrel lid. He traced the drowned road with a crooked finger and warned her that the tide would turn before midnight.",
    "Mira folded the chart into her coat, paid the ferryman in tarnished silver, and stepped onto the swaying deck as the ropes slipped free. Behind her the quay lights shrank into the mist one by one."
  ].join("\n\n");

  /** Turn 2 stands in for the turn this generation is committing. */
  async function committingGeneration(campaignId: string) {
    const turn = (await pool.query<{ id: string }>(
      "UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id",
      [campaignId, acceptedNarration]
    )).rows[0]!;
    const generation = (await pool.query<{ id: string }>(
      `INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status,requested_model)
       VALUES ($1,$2,$3,$4,2,'Board the ferry','committing','fixture') RETURNING id`,
      [ownerUserId, campaignId, imageProviderId, crypto.randomUUID()]
    )).rows[0]!;
    return { turnId: turn.id, generationJobId: generation.id };
  }

  async function streamedImageJob(campaignId: string, generationJobId: string, segmentId: string) {
    return (await pool.query<{ id: string }>(
      `INSERT INTO image_jobs(owner_user_id,campaign_id,generation_job_id,segment_id,target_type,provider_profile_id,requested_model,prompt,prompt_hash,status,provider_type)
       VALUES($1,$2,$3,$4,'streaming_illustration',$5,'accuracy-image-model','A rejected scene','fixture','queued','openai_compatible') RETURNING id`,
      [ownerUserId, campaignId, generationJobId, segmentId, imageProviderId]
    )).rows[0]!;
  }

  it("replaces streamed segments whose text was rewritten before the turn was accepted", async () => {
    const imported = await campaign();
    const { turnId, generationJobId } = await committingGeneration(imported.campaignId);
    const rejected = "The ferry burned at the quay while Mira fled through the market, scattering crates of oranges as the watch gave chase through the rain.";
    const { setId, segmentIds } = await provisionalSegments(imported.campaignId, generationJobId, [rejected]);
    const rejectedImage = await streamedImageJob(imported.campaignId, generationJobId, segmentIds[0]!);
    const config = await loadConfig(pool, ownerUserId, imported.campaignId);

    await promoteProvisionalSet(pool, ownerUserId, generationJobId, turnId, imported.campaignId, acceptedNarration, config, providers());

    expect((await pool.query("SELECT is_active,status FROM turn_illustration_sets WHERE id=$1", [setId])).rows)
      .toEqual([{ is_active: false, status: "superseded" }]);
    expect((await pool.query("SELECT status FROM image_jobs WHERE id=$1", [rejectedImage.id])).rows)
      .toEqual([{ status: "cancelled" }]);
    const active = await pool.query<{ source_text: string; start_offset: number; end_offset: number }>(
      `SELECT segments.source_text, segments.start_offset, segments.end_offset
         FROM turn_illustration_sets sets
         JOIN turn_illustration_segments segments ON segments.illustration_set_id = sets.id
        WHERE sets.turn_id=$1 AND sets.is_active ORDER BY segments.ordinal`,
      [turnId]
    );
    expect(active.rows.length).toBeGreaterThan(0);
    for (const segment of active.rows) {
      expect(acceptedNarration.slice(segment.start_offset, segment.end_offset)).toBe(segment.source_text);
    }
    expect(active.rows.some((segment) => segment.source_text.includes("oranges"))).toBe(false);
    await expect(application().retryImageJob({ ownerUserId, jobId: rejectedImage.id }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await pool.query("SELECT status FROM image_jobs WHERE id=$1", [rejectedImage.id])).rows)
      .toEqual([{ status: "cancelled" }]);
  });

  it("keeps streamed segments whose text matches the accepted narration", async () => {
    const imported = await campaign();
    const { turnId, generationJobId } = await committingGeneration(imported.campaignId);
    const config = await loadConfig(pool, ownerUserId, imported.campaignId);
    const first = segmentIllustrationText(acceptedNarration, config.segment_word_count)[0]!;
    const { setId, segmentIds } = await provisionalSegments(imported.campaignId, generationJobId, [first.text]);
    const streamedImage = await streamedImageJob(imported.campaignId, generationJobId, segmentIds[0]!);

    await promoteProvisionalSet(pool, ownerUserId, generationJobId, turnId, imported.campaignId, acceptedNarration, config, providers());

    expect((await pool.query("SELECT is_active,turn_id FROM turn_illustration_sets WHERE id=$1", [setId])).rows)
      .toEqual([{ is_active: true, turn_id: turnId }]);
    expect((await pool.query("SELECT status,turn_id FROM image_jobs WHERE id=$1", [streamedImage.id])).rows)
      .toEqual([{ status: "queued", turn_id: turnId }]);
  });

  async function libraryAsset(campaignId: string, turnId: string | null, text: string) {
    const asset = (await pool.query<{ id: string }>(
      `INSERT INTO assets(owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length)
       VALUES ($1,$2,'filesystem','synthetic/accuracy.png','image/png',20) RETURNING id`,
      [ownerUserId, crypto.randomUUID().replaceAll("-", "").padEnd(64, "0")]
    )).rows[0]!;
    await pool.query(
      `UPDATE asset_library_entries SET title='Ferry quay', caption=$3, review_status='eligible', reuse_scope='owner_library',
              automatic_reuse_enabled=true WHERE asset_id=$1 AND owner_user_id=$2`,
      [asset.id, ownerUserId, text]
    );
    await pool.query(
      `INSERT INTO asset_generation_contexts(owner_user_id,asset_id,created_by_user_id,campaign_id,turn_id,target_type,fiction_prompt)
       VALUES ($1,$2,$1,$3,$4,'turn_illustration',$5)`,
      [ownerUserId, asset.id, campaignId, turnId, text]
    );
    return asset.id;
  }

  async function queueResolution(campaignId: string, segmentId: string, imagePrompt: string) {
    return (await pool.query<{ id: string }>(
      `INSERT INTO illustration_resolution_jobs(owner_user_id,campaign_id,segment_id,source_policy,matching_scope,confidence_profile,repetition_window,query_context_snapshot)
       VALUES ($1,$2,$3,'library_only','owner_library','broad',5,$4) RETURNING id`,
      [ownerUserId, campaignId, segmentId, JSON.stringify({ imagePrompt, segmentId })]
    )).rows[0]!;
  }

  it("counts streamed library matches toward the repetition window", async () => {
    const imported = await campaign({ sourcePolicy: "library_only", matchingScope: "owner_library", confidenceProfile: "broad" });
    const { turnId, generationJobId } = await committingGeneration(imported.campaignId);
    const config = await loadConfig(pool, ownerUserId, imported.campaignId);
    const first = segmentIllustrationText(acceptedNarration, config.segment_word_count)[0]!;
    const assetId = await libraryAsset(imported.campaignId, null, first.text);
    const { segmentIds } = await provisionalSegments(imported.campaignId, generationJobId, [first.text]);
    const resolution = await queueResolution(imported.campaignId, segmentIds[0]!, first.text);

    await expect(runIllustrationResolutionJob(pool, "accuracy-library", 60, providers())).resolves.toBe(true);
    expect((await pool.query("SELECT selected_asset_id FROM illustration_resolution_jobs WHERE id=$1", [resolution.id])).rows)
      .toEqual([{ selected_asset_id: assetId }]);
    await promoteProvisionalSet(pool, ownerUserId, generationJobId, turnId, imported.campaignId, acceptedNarration, config, providers());

    expect((await pool.query("SELECT turn_id FROM illustration_resolution_jobs WHERE id=$1", [resolution.id])).rows)
      .toEqual([{ turn_id: turnId }]);
    expect((await pool.query(
      "SELECT turn_id FROM asset_references WHERE asset_id=$1 AND campaign_id=$2 AND asset_role='turn_illustration'",
      [assetId, imported.campaignId]
    )).rows).toEqual([{ turn_id: turnId }]);

    // The next streamed turn has no turn row yet; its repetition window must still see that reuse.
    await pool.query("UPDATE generation_jobs SET status='completed', result_turn_id=$2, completed_at=now() WHERE id=$1", [generationJobId, turnId]);
    const next = await streamingGeneration(imported.campaignId);
    const nextSegments = await provisionalSegments(imported.campaignId, next.id, [first.text]);
    const nextResolution = await queueResolution(imported.campaignId, nextSegments.segmentIds[0]!, first.text);
    await runIllustrationResolutionJob(pool, "accuracy-library", 60, providers());

    const candidate = await pool.query<{ score_components: Record<string, number> }>(
      "SELECT score_components FROM illustration_match_candidates WHERE resolution_job_id=$1 AND asset_id=$2",
      [nextResolution.id, assetId]
    );
    expect(candidate.rows[0]!.score_components.repetitionPenalty).toBeGreaterThan(0);
  });

  async function turnResolution(campaignId: string, turnId: string, imagePrompt: string) {
    return (await pool.query<{ id: string }>(
      `INSERT INTO illustration_resolution_jobs(owner_user_id,campaign_id,turn_id,source_policy,matching_scope,confidence_profile,repetition_window,query_context_snapshot)
       VALUES ($1,$2,$3,'library_only','owner_library','broad',5,$4) RETURNING id`,
      [ownerUserId, campaignId, turnId, JSON.stringify({ imagePrompt })]
    )).rows[0]!;
  }

  async function turnIds(campaignId: string) {
    return (await pool.query<{ id: string }>(
      "SELECT id FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [campaignId]
    )).rows.map((row) => row.id);
  }

  it("considers an older strong match beyond the newest hundred library assets", async () => {
    const imported = await campaign({ sourcePolicy: "library_only", matchingScope: "owner_library", confidenceProfile: "broad" });
    const [, turnId] = await turnIds(imported.campaignId);
    const scene = "A ferry leaves the fog-bound quay while lanterns shrink into the estuary mist";
    const matchId = await libraryAsset(imported.campaignId, null, scene);
    await pool.query("UPDATE assets SET created_at = now() - interval '1 day' WHERE id=$1", [matchId]);
    for (let index = 0; index < 100; index += 1) {
      await libraryAsset(imported.campaignId, null, `A desert caravan crossing dune ${index} under a white sun`);
    }
    // Real prompts carry words the stored asset text lacks.
    const resolution = await turnResolution(imported.campaignId, turnId!, `${scene}, moody blue dusk, painterly`);

    await runIllustrationResolutionJob(pool, "accuracy-library", 60, providers());

    expect((await pool.query("SELECT selected_asset_id FROM illustration_resolution_jobs WHERE id=$1", [resolution.id])).rows)
      .toEqual([{ selected_asset_id: matchId }]);
  });

  it("rejects a generated asset whose turn named different characters", async () => {
    const imported = await campaign({ sourcePolicy: "library_only", matchingScope: "owner_library", confidenceProfile: "broad" });
    const [firstTurnId, secondTurnId] = await turnIds(imported.campaignId);
    const scene = "A cloaked figure raises a brass lantern on the rope bridge above the black river";
    const assetId = await libraryAsset(imported.campaignId, firstTurnId!, scene);
    const worldVersion = (await pool.query<{ world_version_id: string }>(
      "SELECT world_version_id FROM campaigns WHERE id=$1", [imported.campaignId]
    )).rows[0]!.world_version_id;
    await pool.query("DELETE FROM chronicle_memories WHERE campaign_id=$1", [imported.campaignId]);
    for (const [turnId, entity] of [[firstTurnId, "character:oswin"], [secondTurnId, "character:mira"]] as const) {
      await pool.query(
        `INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,content,token_estimate,entities)
         VALUES ($1,$2,$3,$4,'canonical_fact','fixture',1,$5)`,
        [ownerUserId, imported.campaignId, worldVersion, turnId, [entity]]
      );
    }
    const resolution = await turnResolution(imported.campaignId, secondTurnId!, scene);

    await runIllustrationResolutionJob(pool, "accuracy-library", 60, providers());

    const candidate = await pool.query<{ rejection_reasons: string[] }>(
      "SELECT rejection_reasons FROM illustration_match_candidates WHERE resolution_job_id=$1 AND asset_id=$2",
      [resolution.id, assetId]
    );
    expect(candidate.rows[0]!.rejection_reasons).toContain("canonical_entity_mismatch");
  });

  it("sends the campaign art style in the prompt and its exclusions as a negative prompt", async () => {
    const artStyle = "Ink and watercolor storybook, muted palette";
    const negativePrompt = "text, watermark, frame";
    const imported = await campaign({ artStyle, negativePrompt });
    await expect(application().getIllustrationConfig({ ownerUserId, campaignId: imported.campaignId }))
      .resolves.toMatchObject({ artStyle, negativePrompt });
    const { turnId } = await committingGeneration(imported.campaignId);
    await generateTurnIllustrationSegments(pool, turnId, { mode: "rebuild" }, providers());
    const job = (await pool.query<{ id: string; prompt: string; negative_prompt: string }>(
      "SELECT id, prompt, negative_prompt FROM image_jobs WHERE turn_id=$1 ORDER BY created_at LIMIT 1", [turnId]
    )).rows[0]!;
    expect(job.prompt.startsWith(`Art style: ${artStyle}\n\n`)).toBe(true);
    expect(job.negative_prompt).toBe(negativePrompt);

    const requests: Parameters<IllustrationWorkerPorts["imageProvider"]["executeImage"]>[0][] = [];
    const ports = createIllustrationWorkerPorts(pool, providers());
    const capturing: IllustrationWorkerPorts = {
      ...ports,
      imageProvider: {
        async executeImage(request) {
          requests.push(request);
          throw Object.assign(new Error("Captured request."), { code: "captured", permanent: true });
        }
      }
    };
    await pool.query("UPDATE image_jobs SET next_attempt_at = now() - interval '1 minute' WHERE id=$1", [job.id]);
    // Earlier tests leave queued jobs; the capturing port fails each one permanently.
    while (!requests.some((request) => request.jobId === job.id)
      && await runImageJob(pool, "accuracy-image", 30, capturing, {} as never)) { /* drain */ }
    expect(requests.find((request) => request.jobId === job.id)?.negativePrompt).toBe(negativePrompt);
  });

  it("still publishes a streamed image that finishes after its turn was accepted", async () => {
    const imported = await campaign();
    const { turnId, generationJobId } = await committingGeneration(imported.campaignId);
    const config = await loadConfig(pool, ownerUserId, imported.campaignId);
    const first = segmentIllustrationText(acceptedNarration, config.segment_word_count)[0]!;
    const { segmentIds } = await provisionalSegments(imported.campaignId, generationJobId, [first.text]);
    const image = await streamedImageJob(imported.campaignId, generationJobId, segmentIds[0]!);
    await promoteProvisionalSet(pool, ownerUserId, generationJobId, turnId, imported.campaignId, acceptedNarration, config, providers());
    await pool.query("UPDATE generation_jobs SET status='completed', result_turn_id=$2, completed_at=now() WHERE id=$1", [generationJobId, turnId]);
    await pool.query(
      `UPDATE image_jobs SET status='generating', lease_owner='accuracy-publisher', lease_expires_at=now() + interval '1 minute'
        WHERE id=$1`, [image.id]
    );

    const claimed = await createPostgresIllustrationAssetPublicationRepository(pool)
      .loadClaimedPublication({ imageJobId: image.id, workerId: "accuracy-publisher" });

    expect(claimed?.id).toBe(image.id);
  });

  type Collaborators = ReturnType<typeof providers>;
  /** A text model writes the prompts. */
  async function withTextProvider() {
    const text = await createProvider(pool, { name: `Accuracy writer ${crypto.randomUUID()}`, providerType: "openai_compatible", providerRole: "text", baseUrl: "http://127.0.0.1:9913",
      defaultModel: "accuracy-text-model", contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, configuration: {} }, credentialSecret);
    return (value: Collaborators): Collaborators => ({ ...value, resolution: { ...value.resolution, resolveDirect: async (request) => request.providerRole === "text"
      ? { status: "resolved", providerProfileId: text.id, providerType: "openai_compatible", model: "accuracy-text-model" } as never : value.resolution.resolveDirect(request) } });
  }

  describe("a passage that is still being streamed", () => {
    const passage = segmentIllustrationText(acceptedNarration, 500)[0]!;

    async function streamed(config: Record<string, unknown>, change: (value: Collaborators) => Collaborators = (value) => value) {
      const imported = await campaign(config), collaborators = change(providers());
      const generation = await streamingGeneration(imported.campaignId);
      const row = await loadConfig(pool, ownerUserId, imported.campaignId);
      const setId = (await createProvisionalSet(pool, ownerUserId, imported.campaignId, generation.id))!;
      await expect(createProvisionalSegment(pool, ownerUserId, imported.campaignId, generation.id, setId, passage, row, collaborators)).resolves.toBe(true);
      const segment = (await pool.query<{ id: string; status: string; prompt_source: string }>(
        "SELECT id,status,prompt_source FROM turn_illustration_segments WHERE illustration_set_id=$1", [setId])).rows[0]!;
      const count = async (table: string) => (await pool.query(`SELECT id FROM ${table} WHERE segment_id=$1`, [segment.id])).rowCount;
      return { campaignId: imported.campaignId, generation, setId, segment, collaborators, row,
        images: await count("image_jobs"), searches: await count("illustration_resolution_jobs"), prompts: await count("illustration_prompt_jobs") };
    }
    /** No provider of this kind can be used. */
    const without = (...roles: string[]) => (value: Collaborators): Collaborators => ({ ...value, resolution: { ...value.resolution,
      resolveDirect: async (request) => roles.includes(request.providerRole) ? { status: "unavailable" } as never : value.resolution.resolveDirect(request) } });

    it.each(["library_only", "library_then_generate"])("searches the library first with %s", async (sourcePolicy) => {
      const result = await streamed({ segmentPromptMode: "direct", sourcePolicy, matchingScope: "owner_library" });
      expect(result).toMatchObject({ searches: 1, images: 0, segment: { status: "generating" } });
    });

    it("asks for a new picture without a library search with generate_only", async () => {
      await expect(streamed({ segmentPromptMode: "direct" })).resolves.toMatchObject({ searches: 0, images: 1 });
    });

    it("fails the passage when no image provider can draw it, also after the turn is accepted", async () => {
      const result = await streamed({ segmentPromptMode: "direct" }, without("image"));
      expect(result).toMatchObject({ images: 0, segment: { status: "failed" } });
      const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [result.campaignId, acceptedNarration])).rows[0]!;
      await pool.query("UPDATE generation_jobs SET status='committing', expected_turn_number=2 WHERE id=$1", [result.generation.id]);
      await promoteProvisionalSet(pool, ownerUserId, result.generation.id, turn.id, result.campaignId, acceptedNarration, result.row, result.collaborators);
      expect((await pool.query("SELECT status,turn_id FROM turn_illustration_sets WHERE id=$1", [result.setId])).rows).toEqual([{ status: "failed", turn_id: turn.id }]);
    });

    it("draws the passage from its own text when no text provider can write the prompt", async () => {
      await expect(streamed({ segmentPromptMode: "ai_refined" }, without("text"))).resolves
        .toMatchObject({ prompts: 0, images: 1, segment: { status: "generating", prompt_source: "ai_fallback" } });
    });

    it("tries a prompt as often as the campaign allows", async () => {
      const result = await streamed({ segmentPromptMode: "ai_refined", maxAttempts: 7 }, await withTextProvider());
      // Also cancels the job, because the worker in the tests below takes the oldest one.
      expect((await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE segment_id=$1 RETURNING max_attempts", [result.segment.id])).rows)
        .toEqual([{ max_attempts: 7 }]);
    });

    it.each([
      ["the prompt was written", 1, "completed"],
      ["the last attempt failed", 3, "fallback"]
    ] as const)("stops asking for a prompt without an image provider once %s", async (_case, attempt, status) => {
      const imported = await campaign({ segmentPromptMode: "ai_refined" });
      const generation = await streamingGeneration(imported.campaignId);
      const { segmentIds } = await provisionalSegments(imported.campaignId, generation.id, [passage.text]);
      await queuePromptJob(imported.campaignId, generation.id, segmentIds[0]!);
      await pool.query("UPDATE illustration_prompt_jobs SET attempts=$2 WHERE segment_id=$1", [segmentIds[0], attempt - 1]);
      const refinement = capturingRefinement();
      const port: IllustrationPromptRefinementPort = status === "completed" ? refinement.port
        : { refinePrompt: async () => { throw new Error("The text provider refused."); } };
      await expect(runIllustrationPromptJob(pool, "accuracy-worker", 30, port, noCosts, without("image")(providers()))).resolves.toBe(true);
      expect((await pool.query("SELECT status FROM turn_illustration_segments WHERE id=$1", [segmentIds[0]])).rows).toEqual([{ status: "failed" }]);
      expect((await pool.query("SELECT status,lease_owner FROM illustration_prompt_jobs WHERE segment_id=$1", [segmentIds[0]])).rows)
        .toEqual([{ status, lease_owner: null }]);
    });
  });

  describe("a prompt request costs money", () => {
    const passage = segmentIllustrationText(acceptedNarration, 500)[0]!;

    /** One streamed passage whose prompt job is the only one that waits. */
    async function waitingPrompt() {
      await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')");
      const imported = await campaign({ segmentPromptMode: "ai_refined" });
      const generation = await streamingGeneration(imported.campaignId);
      const { setId, segmentIds } = await provisionalSegments(imported.campaignId, generation.id, [passage.text]);
      await queuePromptJob(imported.campaignId, generation.id, segmentIds[0]!);
      const refinement = capturingRefinement();
      const one = async (sql: string, id: string) => (await pool.query(sql, [id])).rows[0];
      return {
        campaignId: imported.campaignId, generationId: generation.id, setId, requests: refinement.requests,
        /** `during` runs while the text provider works. */
        run: (during: () => Promise<unknown> = async () => undefined, leaseSeconds = 30) => runIllustrationPromptJob(pool, "cost-worker", leaseSeconds, {
          refinePrompt: async (request) => { await during(); return refinement.port.refinePrompt(request); }
        }, noCosts, providers()),
        generationIs: (status: string) => pool.query("UPDATE generation_jobs SET status=$2 WHERE id=$1", [generation.id, status]),
        switchOff: () => pool.query("UPDATE campaign_illustration_configs SET enabled=false, source_policy='off' WHERE campaign_id=$1", [imported.campaignId]),
        job: () => one("SELECT status, attempts, error_code FROM illustration_prompt_jobs WHERE segment_id=$1", segmentIds[0]!),
        passage: () => one("SELECT status, prompt_source FROM turn_illustration_segments WHERE id=$1", segmentIds[0]!),
        images: async () => (await pool.query("SELECT turn_id, target_type FROM image_jobs WHERE segment_id=$1", [segmentIds[0]])).rows,
        spend: (attempts: number) => pool.query(
          "UPDATE illustration_prompt_jobs SET status='refining', attempts=$2, lease_owner='gone', lease_expires_at=now() - interval '1 minute' WHERE segment_id=$1", [segmentIds[0], attempts])
      };
    }

    it("keeps an answer that takes longer than the lease", async () => {
      const work = await waitingPrompt();
      await expect(work.run(() => new Promise((done) => setTimeout(done, 2_500)), 1)).resolves.toBe(true);
      await expect(work.job()).resolves.toMatchObject({ status: "completed", attempts: 1 });
      expect(work.requests).toHaveLength(1);
      expect(await work.images()).toHaveLength(1);
    });

    it("waits while the generation is paused and goes on with it", async () => {
      const work = await waitingPrompt();
      await work.generationIs("recoverable");
      await expect(work.run()).resolves.toBe(false);
      expect(work.requests).toHaveLength(0);
      await work.generationIs("generating");
      await expect(work.run()).resolves.toBe(true);
      await expect(work.job()).resolves.toMatchObject({ status: "completed", attempts: 1 });
    });

    it("does not ask again when the generation stops during the request", async () => {
      const work = await waitingPrompt();
      await work.run(() => work.generationIs("recoverable"));
      await expect(work.job()).resolves.toMatchObject({ status: "recoverable", error_code: "generation_not_active" });
      await expect(work.run()).resolves.toBe(false);
      expect(work.requests).toHaveLength(1);
    });

    it("ends the jobs of a failed generation, and a second try gets its own set", async () => {
      const work = await waitingPrompt();
      await work.generationIs("failed");
      await orphanProvisionalSet(pool, ownerUserId, work.generationId);
      await expect(work.job()).resolves.toMatchObject({ status: "cancelled", error_code: "generation_failed" });
      expect((await pool.query("SELECT status, is_active FROM turn_illustration_sets WHERE id=$1", [work.setId])).rows).toEqual([{ status: "orphaned", is_active: false }]);
      await work.generationIs("generating");
      const second = await createProvisionalSet(pool, ownerUserId, work.campaignId, work.generationId);
      expect(second).toBeTruthy();
      expect(second).not.toBe(work.setId);
    });

    it("draws an accepted turn whose first try failed and whose second try was not streamed", async () => {
      const work = await waitingPrompt();
      await orphanProvisionalSet(pool, ownerUserId, work.generationId);
      const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [work.campaignId, acceptedNarration])).rows[0]!;
      await pool.query("UPDATE generation_jobs SET status='committing', expected_turn_number=2 WHERE id=$1", [work.generationId]);
      await promoteProvisionalSet(pool, ownerUserId, work.generationId, turn.id, work.campaignId, acceptedNarration,
        await loadConfig(pool, ownerUserId, work.campaignId), providers());
      expect((await pool.query("SELECT id FROM turn_illustration_sets WHERE turn_id=$1 AND is_active", [turn.id])).rowCount).toBe(1);
    });

    it.each([["before", 0], ["during", 1]] as const)("ends the job when illustrations are switched off %s the request", async (when, requests) => {
      const work = await waitingPrompt();
      if (when === "before") await work.switchOff();
      await expect(work.run(() => work.switchOff())).resolves.toBe(true);
      expect(work.requests).toHaveLength(requests);
      await expect(work.job()).resolves.toMatchObject({ status: "cancelled", error_code: "illustrations_off" });
      await expect(work.passage()).resolves.toMatchObject({ status: "failed" });
      await expect(work.run()).resolves.toBe(false);
    });

    it("uses the answer when the turn is accepted during the request", async () => {
      const work = await waitingPrompt();
      const turn = (await pool.query<{ id: string }>("SELECT id FROM turns WHERE campaign_id=$1 AND turn_number=2", [work.campaignId])).rows[0]!;
      await work.run(async () => {
        await work.generationIs("completed");
        await pool.query("UPDATE turn_illustration_segments SET turn_id=$2 WHERE illustration_set_id=$1", [work.setId, turn.id]);
      });
      await expect(work.job()).resolves.toMatchObject({ status: "completed", attempts: 1 });
      expect(await work.images()).toEqual([{ turn_id: turn.id, target_type: "turn_illustration" }]);
    });

    it("draws the passage from its own text when a worker stopped during the last attempt", async () => {
      const work = await waitingPrompt();
      await work.spend(3);
      await expect(work.run()).resolves.toBe(true);
      expect(work.requests).toHaveLength(0);
      await expect(work.job()).resolves.toMatchObject({ status: "fallback", error_code: "refinement_exhausted" });
      await expect(work.passage()).resolves.toEqual({ status: "generating", prompt_source: "ai_fallback" });
    });

    it("holds a library search while the generation is paused", async () => {
      const work = await waitingPrompt();
      await pool.query("UPDATE illustration_resolution_jobs SET status='cancelled' WHERE status IN ('queued','matching','recoverable')");
      await pool.query("UPDATE campaign_illustration_configs SET source_policy='library_only' WHERE campaign_id=$1", [work.campaignId]);
      await work.run();
      await work.generationIs("recoverable");
      await expect(runIllustrationResolutionJob(pool, "cost-worker", 30, providers())).resolves.toBe(false);
      await work.generationIs("generating");
      await expect(runIllustrationResolutionJob(pool, "cost-worker", 30, providers())).resolves.toBe(true);
    });
  });

  describe("with an Auxiliary model", () => {
    const passage = segmentIllustrationText(acceptedNarration, 500)[0]!;
    type Request = Parameters<IllustrationPromptRefinementPort["refinePrompt"]>[0];
    type Answer = () => Promise<Pick<RefinedPrompt, "prompt">>;
    const written: Answer = async () => ({ prompt: "A lantern bridge at dusk" });
    const refused: Answer = async () => { throw new UnusableIllustrationPromptError("Refined prompt failed the fiction-only boundary."); };
    let warned: { mock: { calls: unknown[][] }; mockRestore(): void };
    beforeEach(() => { warned = vi.spyOn(logger, "warn").mockReturnValue(undefined); });
    afterEach(async () => {
      warned.mockRestore();
      await pool.query("UPDATE provider_profiles SET enabled=false,is_default=false WHERE provider_role IN ('text','auxiliary')");
    });
    const fallbacks = () => warned.mock.calls.map(([entry]) => entry as Record<string, unknown>).filter((entry) => entry.event === "auxiliary_model_fallback");
    const profile = (providerRole: "text" | "auxiliary", defaultModel: string) => createProvider(pool, { name: `${defaultModel} ${crypto.randomUUID()}`, providerType: "openai_compatible", providerRole,
      baseUrl: "http://127.0.0.1:9914", defaultModel, contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, isDefault: true, configuration: {} }, credentialSecret);

    /** One queued passage of a campaign. Each entry of `answers` belongs to one model. `frozen`: null when the turn began without an Auxiliary model. */
    async function queued(models: Readonly<{ auxiliary?: boolean; story?: boolean; choice?: "story" | "profile"; frozen?: null }>, config: Record<string, unknown> = {}) {
      await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')");
      const imported = await campaign({ segmentPromptMode: "ai_refined", ...config });
      const named = models.choice === "profile" ? await profile("auxiliary", "campaign-writer") : null;
      const story = models.story === false ? null : await profile("text", "story-writer"), auxiliary = models.auxiliary === false ? null : await profile("auxiliary", "auxiliary-writer");
      if (models.choice) await pool.query("UPDATE campaigns SET auxiliary_model_choice=$2,auxiliary_provider_profile_id=$3 WHERE id=$1", [imported.campaignId, models.choice, named?.id ?? null]);
      const generation = await streamingGeneration(imported.campaignId), row = await loadConfig(pool, ownerUserId, imported.campaignId);
      const setId = (await createProvisionalSet(pool, ownerUserId, imported.campaignId, generation.id))!;
      await createProvisionalSegment(pool, ownerUserId, imported.campaignId, generation.id, setId, passage, row, providers(), undefined, undefined, models.frozen);
      const segmentId = (await pool.query<{ id: string }>("SELECT id FROM turn_illustration_segments WHERE illustration_set_id=$1", [setId])).rows[0]!.id;
      const requests: Request[] = [], costs: Record<string, unknown>[] = [];
      return {
        campaignId: imported.campaignId, segmentId, story, auxiliary, named, requests, costs, generationId: generation.id,
        asked: () => requests.map((request) => request.model),
        job: async () => (await pool.query("SELECT * FROM illustration_prompt_jobs WHERE segment_id=$1", [segmentId])).rows[0],
        passage: async () => (await pool.query("SELECT status, prompt_source, resolved_prompt, direct_prompt FROM turn_illustration_segments WHERE id=$1", [segmentId])).rows[0],
        pictures: async () => (await pool.query("SELECT id FROM image_jobs WHERE segment_id=$1", [segmentId])).rowCount,
        activity: async () => (await pool.query<{ kind: string }>("SELECT snapshot->>'kind' AS kind FROM activity_event_outbox WHERE source='illustration_segment' AND source_id=$1", [segmentId])).rows.map((entry) => entry.kind),
        run: (answer: Answer, answers: Record<string, Answer> = {}) => runIllustrationPromptJob(pool, "auxiliary-worker", 30, { async refinePrompt(request) {
          requests.push(request);
          return { providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, metadata: {}, ...await (answers[request.model] ?? answer)() };
        } }, { recordIllustrationCost: async (_client, cost) => { costs.push(cost as never); return null; } }, providers()),
        /** The worker that has the job stops before it can save anything. */
        abandon: () => pool.query("UPDATE illustration_prompt_jobs SET status='refining', attempts=attempts+1, lease_owner='gone', lease_expires_at=now() - interval '1 minute' WHERE segment_id=$1", [segmentId])
      };
    }

    it("freezes both models with the job, and the Auxiliary model writes the prompt", async () => {
      const work = await queued({});
      await expect(work.job()).resolves.toMatchObject({ status: "queued", provider_profile_id: work.story!.id, requested_model: "story-writer", text_execution_snapshot: null,
        auxiliary_source: "default_auxiliary", auxiliary_provider_profile_id: work.auxiliary!.id, auxiliary_requested_model: "auxiliary-writer", prompt_model_role: "auxiliary" });
      // Models that are chosen later are not for this picture.
      await profile("text", "later-story-writer"); await profile("auxiliary", "later-auxiliary-writer");
      await expect(work.run(written)).resolves.toBe(true);
      expect(work.requests).toEqual([expect.objectContaining({ providerProfileId: work.auxiliary!.id, model: "auxiliary-writer", auxiliary: true })]);
      await expect(work.job()).resolves.toMatchObject({ status: "completed", attempts: 1, prompt_model_role: "auxiliary" });
      await expect(work.passage()).resolves.toMatchObject({ prompt_source: "ai_refined" });
      expect(work.costs).toEqual([expect.objectContaining({ providerProfileId: work.auxiliary!.id, requestedModel: "auxiliary-writer" })]);
      expect(fallbacks()).toEqual([]);
    });

    it("sends the same request to the story model as without an Auxiliary model, and stores the job as before", async () => {
      const without = await queued({ auxiliary: false }), columns = Object.entries(await without.job());
      expect(columns.filter(([name]) => /^auxiliary_|^prompt_model_role$/u.test(name)).map(([, value]) => value)).toEqual([null, null, null, null, null]);
      await without.run(written);
      expect(without.requests).toEqual([expect.not.objectContaining({ auxiliary: true })]);
      await expect(without.job()).resolves.toMatchObject({ status: "completed", attempts: 1, max_attempts: 3, prompt_model_role: null });
      const work = await queued({});
      await work.run(refused); await work.run(written);
      // The two campaigns differ in their ids and in the title of their world.
      const comparable = ({ campaignId: _campaign, segmentId: _segment, promptJobId: _job, claimAttempt: _attempt, currentClaim: _claim, providerProfileId: _profile, storyContext, ...request }: Request) =>
        ({ ...request, storyContext: storyContext.replace(/Lantern Coast \w+/gu, "Lantern Coast") });
      expect(comparable(work.requests[1]!)).toEqual(comparable(without.requests[0]!));
      const { auxiliary, model: _model, ...first } = comparable(work.requests[0]!), { model: _story, ...second } = comparable(work.requests[1]!);
      expect(auxiliary).toBe(true); expect(first).toEqual(second);
    });

    it.each([
      ["an unusable answer", refused, "invalid_output"],
      ["a failed request", async () => { throw new Error("Private provider text"); }, "provider_failed"],
      ["a passage that is too large for it", async () => { throw new ContextBudgetError("context_budget_exceeded", 0, 1); }, "too_large"]
    ] as const)("asks the frozen story model once after %s", async (_case, answer, reason) => {
      const work = await queued({}, { maxAttempts: 5 });
      await work.run(answer);
      await expect(work.job()).resolves.toMatchObject({ status: "recoverable", attempts: 1, max_attempts: 2, prompt_model_role: "story", lease_owner: null });
      expect(await work.activity()).toEqual(["illustration_segment.refining"]);
      await profile("text", "later-story-writer");
      await work.run(written);
      expect(work.asked()).toEqual(["auxiliary-writer", "story-writer"]);
      await expect(work.job()).resolves.toMatchObject({ status: "completed", attempts: 2, prompt_model_role: "story" });
      expect(work.costs).toEqual([expect.objectContaining({ providerProfileId: work.story!.id, requestedModel: "story-writer" })]);
      const { id: jobId } = await work.job();
      expect(fallbacks()).toEqual([{ event: "auxiliary_model_fallback", task: "illustration_prompt", campaignId: work.campaignId, jobId, source: "default_auxiliary", reason,
        providerProfileId: work.auxiliary!.id, storyProviderProfileId: work.story!.id }]);
    });

    it("names each failed try of the story model in the log, without its text", async () => {
      const work = await queued({ auxiliary: false }, { maxAttempts: 3 }), { id: jobId } = await work.job();
      const again = () => pool.query("UPDATE illustration_prompt_jobs SET next_attempt_at=now() WHERE id=$1", [jobId]);
      await work.run(refused); await again();
      await work.run(async () => { throw Object.assign(new Error("Private provider text"), { statusCode: 503 }); }); await again();
      await work.run(async () => { throw Object.assign(new Error("Private provider text"), { code: "provider_request_timeout", statusCode: 504 }); });
      await expect(work.job()).resolves.toMatchObject({ status: "fallback" });
      const tries = warned.mock.calls.map(([entry]) => entry as Record<string, unknown>).filter((entry) => entry.event === "illustration_prompt_try_failed");
      const same = { event: "illustration_prompt_try_failed", campaignId: work.campaignId, jobId, providerProfileId: work.story!.id, maxAttempts: 3 };
      expect(tries).toEqual([
        { ...same, attempt: 1, outcome: "tries_again", code: "unusable_answer", statusCode: null },
        { ...same, attempt: 2, outcome: "tries_again", code: null, statusCode: 503 },
        { ...same, attempt: 3, outcome: "uses_passage_text", code: "provider_request_timeout", statusCode: 504 }
      ]);
      expect(fallbacks()).toEqual([]);
    });

    it("draws the passage from its own text when both models fail", async () => {
      const work = await queued({}, { maxAttempts: 5 });
      await work.run(refused); await work.run(refused);
      await expect(work.run(written)).resolves.toBe(false);
      expect(work.asked()).toEqual(["auxiliary-writer", "story-writer"]);
      await expect(work.job()).resolves.toMatchObject({ status: "fallback", prompt_model_role: "story" });
      const passageRow = await work.passage();
      expect(passageRow).toMatchObject({ status: "generating", prompt_source: "ai_fallback", resolved_prompt: passageRow.direct_prompt });
      expect(await work.pictures()).toBe(1);
    });

    it("goes on with the story model after a restart, during the Auxiliary request or after it", async () => {
      const during = await queued({}, { maxAttempts: 5 });
      await during.abandon();
      await during.run(written);
      expect(during.asked()).toEqual(["story-writer"]);
      await expect(during.job()).resolves.toMatchObject({ status: "completed", attempts: 2, prompt_model_role: "story" });
      expect(fallbacks()).toEqual([expect.objectContaining({ reason: "provider_failed", providerProfileId: during.auxiliary!.id })]);

      const after = await queued({}, { maxAttempts: 5 });
      await after.run(refused);
      await after.abandon();
      // The story model had its one try, so the picture is made without another request.
      await after.run(written);
      expect(after.asked()).toEqual(["auxiliary-writer"]);
      await expect(after.job()).resolves.toMatchObject({ status: "fallback", error_code: "refinement_exhausted" });
      expect(await after.pictures()).toBe(1);
    });

    it("keeps the one try of the story model while the turn waits", async () => {
      const work = await queued({});
      await work.run(refused);
      await work.run(async () => { await pool.query("UPDATE generation_jobs SET status='recoverable' WHERE id=$1", [work.generationId]); return written(); });
      await pool.query("UPDATE generation_jobs SET status='generating' WHERE id=$1", [work.generationId]);
      await work.run(written);
      expect(work.asked()).toEqual(["auxiliary-writer", "story-writer", "story-writer"]);
      await expect(work.job()).resolves.toMatchObject({ status: "completed", prompt_model_role: "story" });
    });

    it("works without a story model, and uses the passage itself when the Auxiliary model fails", async () => {
      for (const [answer, status, source] of [[written, "completed", "ai_refined"], [refused, "fallback", "ai_fallback"]] as const) {
        const work = await queued({ story: false });
        await expect(work.job()).resolves.toMatchObject({ provider_profile_id: null, prompt_model_role: "auxiliary" });
        await work.run(answer); await work.run(answer);
        expect(work.asked()).toEqual(["auxiliary-writer"]);
        await expect(work.job()).resolves.toMatchObject({ status });
        await expect(work.passage()).resolves.toMatchObject({ status: "generating", prompt_source: source });
      }
    });

    it("goes on with the story model when the Auxiliary model was deleted", async () => {
      const work = await queued({});
      await pool.query("DELETE FROM provider_profiles WHERE id=$1", [work.auxiliary!.id]);
      await work.run(written); await work.run(written);
      expect(work.asked()).toEqual(["story-writer"]);
      await expect(work.job()).resolves.toMatchObject({ status: "completed", auxiliary_provider_profile_id: null, prompt_model_role: "story" });
    });

    it.each(["an Auxiliary model", "none"])("gives the passages that are queued after the turn was accepted the models of that turn: %s", async (kind) => {
      // Both times a default Auxiliary model exists when the passages are queued.
      const work = await queued(kind === "none" ? { frozen: null } : {}, { segmentWordCount: 100 });
      const frozen = kind === "none" ? null : { source: "default_auxiliary", providerProfileId: work.auxiliary!.id, model: "auxiliary-writer" };
      const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id",
        [work.campaignId, `${acceptedNarration} ${"The lamps along the pier went out one by one, and the crew kept its eyes on the dark water. ".repeat(24)}`])).rows[0]!;
      await profile("auxiliary", "later-auxiliary-writer");
      await pool.query(`UPDATE generation_jobs SET status='completed',result_turn_id=$2,expected_turn_number=2,streaming_segments_state=jsonb_build_object('provisionalSetId',
        (SELECT id FROM turn_illustration_sets WHERE generation_job_id=$1),'provisionalIllustrationReconciliation','pending','illustrationAuxiliaryText',$3::jsonb) WHERE id=$1`, [work.generationId, turn.id, JSON.stringify(frozen)]);
      expect(await reconcileNextAcceptedStreamingIllustration(pool, createApiIllustrationApplication(pool).generation)).toBe(true);
      const jobs = (await pool.query("SELECT auxiliary_source,auxiliary_provider_profile_id,auxiliary_requested_model,prompt_model_role FROM illustration_prompt_jobs WHERE campaign_id=$1", [work.campaignId])).rows;
      expect(jobs.length).toBeGreaterThan(1);
      expect(jobs).toEqual(jobs.map(() => ({ auxiliary_source: frozen?.source ?? null, auxiliary_provider_profile_id: frozen?.providerProfileId ?? null, auxiliary_requested_model: frozen?.model ?? null, prompt_model_role: frozen ? "auxiliary" : null })));
    });

    it("sends no picture text of a campaign to an Auxiliary model that the campaign did not choose", async () => {
      const turn = async (campaignId: string) => {
        const id = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!.id;
        await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE campaign_id=$1", [campaignId]);
        return ((await generateTurnIllustrationSegments(pool, id, { mode: "rebuild" }, providers())) as { setId: string }).setId;
      };
      const stored = async (campaignId: string) => (await pool.query("SELECT DISTINCT auxiliary_source,auxiliary_requested_model FROM illustration_prompt_jobs WHERE campaign_id=$1", [campaignId])).rows;
      const describe = (segmentId: string, asked: string[]) => describeSegmentIllustration(pool, segmentId, providers(), { async refinePrompt(request) {
        asked.push(request.model); if (request.auxiliary) throw new Error("down");
        return { providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, metadata: {}, ...await written() };
      } }, noCosts);
      // Each way to a picture prompt: a passage of the running turn, an accepted turn, and a new description.
      for (const [choice, asked, job] of [
        ["story", ["story-writer"], { auxiliary_source: null, auxiliary_requested_model: null }],
        ["profile", ["campaign-writer", "story-writer"], { auxiliary_source: "campaign_auxiliary", auxiliary_requested_model: "campaign-writer" }]
      ] as const) {
        const work = await queued({ choice }); await work.run(refused); await work.run(written); expect(work.asked().slice(0, asked.length)).toEqual(asked);
        const setId = await turn(work.campaignId); expect(await stored(work.campaignId)).toEqual([job]);
        const passageId = (await pool.query<{ id: string }>("SELECT id FROM turn_illustration_segments WHERE illustration_set_id=$1 LIMIT 1", [setId])).rows[0]!.id, described: string[] = [];
        await describe(passageId, described); expect(described).toEqual(asked);
        expect([...work.asked(), ...described]).not.toContain("auxiliary-writer");
      }
      // A profile that the campaign named and that is off leaves the work to the story model, not to the default one.
      const off = await queued({ choice: "profile" }); await pool.query("UPDATE provider_profiles SET enabled=false,is_default=false WHERE id=$1", [off.named!.id]);
      await turn(off.campaignId); expect(await stored(off.campaignId)).toContainEqual({ auxiliary_source: null, auxiliary_requested_model: null }); expect(JSON.stringify(await stored(off.campaignId))).not.toContain("auxiliary-writer");
      await pool.query("UPDATE campaigns SET auxiliary_model_choice='default',auxiliary_provider_profile_id=NULL");
    });

    it("writes a new description for the player by the same order", async () => {
      const work = await queued({});
      await work.run(written);
      const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [work.campaignId, acceptedNarration])).rows[0]!;
      await pool.query("UPDATE turn_illustration_sets SET turn_id=$2,status='generating' WHERE campaign_id=$1", [work.campaignId, turn.id]);
      await pool.query("UPDATE turn_illustration_segments SET turn_id=$2 WHERE campaign_id=$1", [work.campaignId, turn.id]);
      const asked: Request[] = [], costs: Record<string, unknown>[] = [];
      const describePicture = (answers: Record<string, Answer>) => describeSegmentIllustration(pool, work.segmentId, providers(), { async refinePrompt(request) {
        asked.push(request);
        return { providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, metadata: {}, ...await answers[request.model]!() };
      } }, { recordIllustrationCost: async (_client, cost) => { costs.push(cost as never); return null; } });
      await expect(describePicture({ "auxiliary-writer": written })).resolves.toMatchObject({ prompt: expect.stringContaining("A lantern bridge at dusk") });
      await expect(describePicture({ "auxiliary-writer": refused, "story-writer": written })).resolves.toMatchObject({ prompt: expect.stringContaining("A lantern bridge at dusk") });
      await expect(describePicture({ "auxiliary-writer": refused, "story-writer": refused })).rejects.toMatchObject({ statusCode: 502 });
      expect(asked.map((request) => request.model)).toEqual(["auxiliary-writer", "auxiliary-writer", "story-writer", "auxiliary-writer", "story-writer"]);
      expect(asked.map((request) => request.auxiliary === true)).toEqual([true, true, false, true, false]);
      expect(costs.map((cost) => cost.requestedModel)).toEqual(["auxiliary-writer", "story-writer"]);
      expect(fallbacks()).toEqual([1, 2].map(() => expect.objectContaining({ task: "illustration_description", reason: "invalid_output" })));
      // Nobody else can write it: the text that needs no model.
      await pool.query("UPDATE provider_profiles SET enabled=false,is_default=false WHERE provider_role='text'");
      await expect(describePicture({ "auxiliary-writer": refused })).resolves.toMatchObject({ prompt: expect.stringContaining("The ferry groaned") });
    });

    describe("while native text plans are on", () => {
      type StructuredOutput = "legacy" | "auto" | "required";
      const unavailable = { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
      const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: ["127.0.0.0/8"] }), fetcher: (input, init) => globalThis.fetch(input, init) });
      let server: Server, baseUrl = "";
      /** What reached the provider. `down` names the models that answer with an error. */
      let sent: { model: string; response_format?: { type?: string } }[] = [], down: string[] = [];
      beforeAll(async () => {
        server = createServer((request, response) => {
          if (request.method === "GET") {
            const slug = request.url?.split("/presets/")[1];
            const data = slug ? { slug, name: slug, status: "active", designated_version: { id: `${slug}-v1`, version: 1, system_prompt: "Fixture preset.", config: { model: "preset-writer", ...(slug === "cached-prompts" ? { cache_enabled: true } : {}) } } }
              : [{ id: "story-writer", object: "model" }, { id: "preset-writer", object: "model", context_length: 32768, supported_parameters: ["response_format", "structured_outputs"] }];
            response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ object: "list", data }));
            return;
          }
          let body = "";
          request.on("data", (chunk) => { body += chunk; });
          request.on("end", () => {
            const received = JSON.parse(body); sent.push(received);
            // A request with a schema gets an answer that fits it.
            const content = received.response_format?.type === "json_schema" ? { image_prompt: `A lantern bridge by ${received.model}`, characters: [] } : { prompt: `A lantern bridge by ${received.model}` };
            const answer = down.includes(received.model) ? { error: { message: "down" } }
              : { id: crypto.randomUUID(), model: received.model, choices: [{ message: { role: "assistant", content: JSON.stringify(content) }, finish_reason: "stop" }] };
            response.writeHead("error" in answer ? 400 : 200, { "content-type": "application/json" }); response.end(JSON.stringify(answer));
          });
        });
        await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      });
      beforeEach(() => { sent = []; down = []; });
      // The worker takes the oldest prompt, whoever queued it.
      afterEach(async () => { await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')"); });
      afterAll(async () => { await transport.close(); await new Promise<void>((done) => server.close(() => done())); });

      const native = () => createWorkerProviderApplicationComposition(pool, { credentialSecret, transport, nativeTextExecutionPlanAdmission: true }).illustration;
      const writer = (providerRole: "text" | "auxiliary", defaultModel: string, textResponseFormatPolicy: StructuredOutput) => createProvider(pool, { name: `${defaultModel} ${crypto.randomUUID()}`, providerType: "openai_compatible", providerRole,
        baseUrl, defaultModel, contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, isDefault: true, configuration: { textResponseFormatPolicy } }, credentialSecret);
      const choose = (id: string, policy: StructuredOutput) => pool.query("UPDATE provider_profiles SET configuration=configuration || jsonb_build_object('textResponseFormatPolicy',$2::text) WHERE id=$1", [id, policy]);
      const work = () => { const ports = createIllustrationWorkerPorts(pool, native()); return runIllustrationPromptJob(pool, "native-worker", 30, ports.promptRefinement, ports.costs, native()); };
      const stopped = () => warned.mock.calls.map(([entry]) => entry as Record<string, unknown>).filter((entry) => /unavailable$/u.test(String(entry.event)));
      const jobs = async (campaignId: string) => (await pool.query(`SELECT jobs.status, jobs.generation_job_id, jobs.provider_profile_id, jobs.requested_model, jobs.text_execution_snapshot, jobs.auxiliary_provider_profile_id,
        jobs.auxiliary_requested_model, jobs.auxiliary_text_execution_snapshot, jobs.prompt_model_role FROM illustration_prompt_jobs jobs WHERE jobs.campaign_id=$1 AND jobs.status<>'cancelled' ORDER BY jobs.created_at`, [campaignId])).rows;
      const passages = async (campaignId: string) => (await pool.query(`SELECT segments.prompt_source, segments.resolved_prompt, segments.direct_prompt, segments.generation_job_id FROM turn_illustration_segments segments
        JOIN turn_illustration_sets sets ON sets.id=segments.illustration_set_id WHERE segments.campaign_id=$1 AND sets.is_active ORDER BY segments.ordinal`, [campaignId])).rows;

      const pictures = async (turnId: string) => (await pool.query("SELECT DISTINCT sets.generation_job_id, segments.prompt_source FROM turn_illustration_sets sets JOIN turn_illustration_segments segments ON segments.illustration_set_id=sets.id WHERE sets.turn_id=$1 AND sets.is_active", [turnId])).rows;

      /** A campaign whose running turn has one passage for a picture. `auxiliary` is the setting of the Auxiliary model, when there is one. */
      async function streamed(output: StructuredOutput, auxiliaryOutput?: StructuredOutput) {
        await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')");
        const { campaignId } = await campaign({ segmentPromptMode: "ai_refined" });
        const story = await writer("text", "story-writer", output), auxiliary = auxiliaryOutput ? await writer("auxiliary", "auxiliary-writer", auxiliaryOutput) : null;
        const generation = await streamingGeneration(campaignId), setId = (await createProvisionalSet(pool, ownerUserId, campaignId, generation.id))!;
        await createProvisionalSegment(pool, ownerUserId, campaignId, generation.id, setId, segmentIllustrationText(acceptedNarration, 100)[0]!, await loadConfig(pool, ownerUserId, campaignId), native());
        return { campaignId, story, auxiliary, generationId: generation.id, setId };
      }

      it.each(["legacy", "auto"] as const)("queues and sends plain JSON for both models with %s, whatever the profiles say later", async (output) => {
        const { campaignId, story, auxiliary, generationId } = await streamed(output, output);
        const frozen = { generation_job_id: generationId, provider_profile_id: story.id, requested_model: "story-writer", text_execution_snapshot: null,
          auxiliary_provider_profile_id: auxiliary!.id, auxiliary_requested_model: "auxiliary-writer", auxiliary_text_execution_snapshot: null };
        expect(await jobs(campaignId)).toEqual([{ ...frozen, status: "queued", prompt_model_role: "auxiliary" }]);
        // A retry asks the models that were chosen when the prompt was queued, in the same form.
        await choose(story.id, "required"); await choose(auxiliary!.id, "required"); await writer("text", "later-story-writer", "required");
        down = ["auxiliary-writer"];
        await expect(work()).resolves.toBe(true);
        expect(await jobs(campaignId)).toEqual([{ ...frozen, status: "recoverable", prompt_model_role: "story" }]);
        await expect(work()).resolves.toBe(true);
        expect(await jobs(campaignId)).toEqual([{ ...frozen, status: "completed", prompt_model_role: "story" }]);
        expect(sent.at(-1)).toMatchObject({ model: "story-writer", response_format: { type: "json_object" } });
        expect(new Set(sent.map(({ model }) => model))).toEqual(new Set(["auxiliary-writer", "story-writer"]));
        expect(JSON.stringify(sent)).not.toContain("json_schema");
        expect(await passages(campaignId)).toEqual([expect.objectContaining({ prompt_source: "ai_refined", resolved_prompt: expect.stringContaining("A lantern bridge by story-writer") })]);
        expect(stopped()).toEqual([]);
      });

      it("uses the passage itself for an unverified model that needs a schema, and the log says why", async () => {
        const { campaignId, story } = await streamed("required");
        expect(await jobs(campaignId)).toEqual([]);
        const [passage, ...others] = await passages(campaignId);
        expect(others).toEqual([]); expect(passage).toMatchObject({ prompt_source: "ai_fallback", resolved_prompt: passage.direct_prompt });
        expect(stopped()).toEqual([{ event: "illustration_text_route_unavailable", task: "illustration_prompt", reason: "schema_not_verified", campaignId, providerProfileId: story.id }]);
        expect(sent).toEqual([]);
      });

      it("decides for each of the two models by its own profile", async () => {
        const strictAuxiliary = await streamed("legacy", "required");
        expect(await jobs(strictAuxiliary.campaignId)).toEqual([expect.objectContaining({ provider_profile_id: strictAuxiliary.story.id, text_execution_snapshot: null, auxiliary_provider_profile_id: null, prompt_model_role: null })]);
        expect(stopped()).toEqual([{ event: "auxiliary_model_unavailable", task: "illustration_prompt", reason: "schema_not_verified", campaignId: strictAuxiliary.campaignId }]);

        const strictStory = await streamed("required", "legacy");
        // This is also how a version before this rule saved a prompt for a "Legacy JSON" profile. Such a prompt stays as it was queued.
        expect(await jobs(strictStory.campaignId)).toEqual([expect.objectContaining({ provider_profile_id: null, text_execution_snapshot: unavailable, auxiliary_text_execution_snapshot: null, prompt_model_role: "auxiliary" })]);
        await choose(strictStory.story.id, "legacy");
        down = ["auxiliary-writer"];
        await work(); await work();
        expect(new Set(sent.map(({ model }) => model))).toEqual(new Set(["auxiliary-writer"]));
        expect(await jobs(strictStory.campaignId)).toEqual([expect.objectContaining({ status: "fallback" })]);
      });

      it("gives every passage of a turn the choice that the turn froze", async () => {
        const { campaignId, story, setId, generationId } = await streamed("legacy");
        const choice = (await prepareCampaignIllustrationTextExecution(pool, ownerUserId, campaignId, native())).textExecutionSnapshot;
        expect(choice).toEqual({ version: 3, state: "plain_json", providerProfileId: story.id, model: "story-writer" });
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, `${acceptedNarration} ${"The lamps along the pier went out one by one. ".repeat(40)}`])).rows[0]!;
        await choose(story.id, "required"); await writer("text", "later-story-writer", "required");
        await pool.query("UPDATE generation_jobs SET status='completed',result_turn_id=$2,expected_turn_number=2,streaming_segments_state=$3 WHERE id=$1", [generationId, turn.id,
          JSON.stringify({ provisionalSetId: setId, provisionalIllustrationReconciliation: "pending", illustrationPlainText: choice, illustrationAuxiliaryText: null })]);
        expect(await reconcileNextAcceptedStreamingIllustration(pool, composeApiIllustration(pool, native()).generation)).toBe(true);
        const queuedJobs = await jobs(campaignId);
        expect(queuedJobs.length).toBeGreaterThan(1);
        expect(queuedJobs).toEqual(queuedJobs.map(() => expect.objectContaining({ generation_job_id: generationId, provider_profile_id: story.id, requested_model: "story-writer", text_execution_snapshot: null })));
        expect(stopped()).toEqual([]);
      });

      it("makes the pictures again by the present setting for a turn that was accepted without a route", async () => {
        const { campaignId, story, generationId } = await streamed("required");
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!;
        await pool.query("UPDATE generation_jobs SET status='completed',result_turn_id=$2,expected_turn_number=2,streaming_segments_state=$3 WHERE id=$1",
          [generationId, turn.id, JSON.stringify({ illustrationTextExecutionSnapshot: unavailable })]);
        await generateTurnIllustrationSegments(pool, turn.id, { mode: "rebuild" }, native());
        expect(await jobs(campaignId)).toEqual([]);
        await choose(story.id, "legacy");
        await generateTurnIllustrationSegments(pool, turn.id, { mode: "rebuild" }, native());
        const rebuilt = await jobs(campaignId);
        // The generation keeps its evidence, which its own prompt jobs would have to copy.
        expect(rebuilt).toEqual([expect.objectContaining({ generation_job_id: null, provider_profile_id: story.id, requested_model: "story-writer", text_execution_snapshot: null })]);
        await expect(work()).resolves.toBe(true);
        expect(await jobs(campaignId)).toEqual([expect.objectContaining({ status: "completed" })]);
        expect(await pictures(turn.id)).toEqual([{ generation_job_id: generationId, prompt_source: "ai_refined" }]);
      });

      describe("when the pictures of an accepted turn have to be handed over later", () => {
        const reconcile = () => reconcileNextAcceptedStreamingIllustration(pool, composeApiIllustration(pool, native()).generation);
        const pending = async (generationId: string) => (await pool.query("SELECT streaming_segments_state->>'provisionalIllustrationReconciliation' AS state FROM generation_jobs WHERE id=$1", [generationId])).rows[0]!.state;
        const sets = async (campaignId: string) => (await pool.query("SELECT turn_id,status,is_active FROM turn_illustration_sets WHERE campaign_id=$1 ORDER BY created_at", [campaignId])).rows;
        const refusals = () => warned.mock.calls.map(([entry]) => entry as Record<string, unknown>).filter((entry) => entry.event === "accepted_turn_illustration_handover_refused");
        let accepted = 0;

        /** A turn that was accepted while the handover of its pictures failed. */
        async function waiting() {
          const { campaignId, story, setId, generationId } = await streamed("legacy");
          const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!;
          await pool.query("UPDATE generation_jobs SET status='completed',completed_at=now() - interval '1 day' + make_interval(secs => $4),result_turn_id=$2,expected_turn_number=2,streaming_segments_state=$3 WHERE id=$1", [generationId, turn.id,
            JSON.stringify({ provisionalSetId: setId, provisionalIllustrationReconciliation: "pending", illustrationPlainText: { version: 3, state: "plain_json", providerProfileId: story.id, model: "story-writer" }, illustrationAuxiliaryText: null }), accepted += 1]);
          return { campaignId, generationId, turnId: turn.id };
        }

        it("keeps the pictures that the player asked for in the meantime", async () => {
          const { campaignId, generationId, turnId } = await waiting();
          await expect(generateTurnIllustrationSegments(pool, turnId, { mode: "missing" }, native())).resolves.toMatchObject({ duplicate: false });
          await expect(reconcile()).resolves.toBe(true);
          expect(await pending(generationId)).toBeNull();
          expect(await sets(campaignId)).toEqual([{ turn_id: null, status: "orphaned", is_active: false }, { turn_id: turnId, status: "refining", is_active: true }]);
          await expect(reconcile()).resolves.toBe(false);
          // The prompt of the picture that was asked for is the one that is written.
          await expect(work()).resolves.toBe(true);
          expect((await jobs(campaignId)).map(({ status }) => status)).toEqual(["completed"]);
        });

        it("gives the pictures up when the campaign has none any more", async () => {
          const { campaignId, generationId } = await waiting();
          await pool.query("UPDATE campaign_illustration_configs SET enabled=false,source_policy='off' WHERE campaign_id=$1", [campaignId]);
          await expect(reconcile()).resolves.toBe(true);
          expect(await pending(generationId)).toBeNull();
          expect(await sets(campaignId)).toEqual([{ turn_id: null, status: "orphaned", is_active: false }]);
          expect(await jobs(campaignId)).toEqual([]);
        });

        it("goes on with the next turn when the database refuses one, and tries that one again later", async () => {
          const refused = await waiting(), next = await waiting();
          const name = `refuse_handover_${crypto.randomUUID().replaceAll("-", "")}`;
          const refuse = (code: string) => pool.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic refusal' USING ERRCODE='${code}'; END $$`);
          await refuse("P0001");
          await pool.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON turn_illustration_sets FOR EACH ROW WHEN (NEW.turn_id='${refused.turnId}') EXECUTE FUNCTION ${name}()`);
          const clock = vi.spyOn(Date, "now");
          try {
            await expect(reconcile()).resolves.toBe(true);
            expect(await pending(next.generationId)).toBeNull();
            expect(await pending(refused.generationId)).toBe("pending");
            // The worker looks all the time. It says this once, and its other picture work goes on.
            await expect(reconcile()).resolves.toBe(false);
            expect(refusals()).toEqual([{ event: "accepted_turn_illustration_handover_refused", campaignId: refused.campaignId, generationJobId: refused.generationId, errorCode: "P0001", errorMessage: "synthetic refusal" }]);
            const later = Date.now() + 10 * 60_000;
            clock.mockImplementation(() => later);
            // A failure that passes by itself is no reason to leave a turn out.
            await refuse("40001");
            await expect(reconcile()).rejects.toThrow("synthetic refusal");
            await pool.query(`DROP TRIGGER ${name} ON turn_illustration_sets`);
            await expect(reconcile()).resolves.toBe(true);
            expect(await pending(refused.generationId)).toBeNull();
            expect(await sets(refused.campaignId)).toEqual([{ turn_id: refused.turnId, status: "refining", is_active: true }]);
            expect(refusals()).toHaveLength(1);
          } finally {
            clock.mockRestore();
            await pool.query(`DROP TRIGGER IF EXISTS ${name} ON turn_illustration_sets`);
            await pool.query(`DROP FUNCTION IF EXISTS ${name}()`);
          }
        });
      });

      it("still writes and binds a prompt after an older version stored a route for its turn", async () => {
        const { campaignId, generationId, setId, story } = await streamed("legacy");
        const [passage] = segmentIllustrationText(acceptedNarration, 100);
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, passage!.text])).rows[0]!;
        // The older version goes on with the half-written turn. It does not know the plain JSON choice, and the key can never be removed again.
        await pool.query("UPDATE generation_jobs SET streaming_segments_state=$2 WHERE id=$1", [generationId, JSON.stringify({ provisionalSetId: setId,
          illustrationPlainText: { version: 3, state: "plain_json", providerProfileId: story.id, model: "story-writer" }, illustrationTextExecutionSnapshot: unavailable, illustrationAuxiliaryText: null })]);
        await expect(work()).resolves.toBe(true);
        expect(await jobs(campaignId)).toEqual([expect.objectContaining({ status: "completed", generation_job_id: generationId, requested_model: "story-writer", text_execution_snapshot: null })]);
        await withTransaction(pool, async (client) => promoteProvisionalSet(client, ownerUserId, generationId, turn.id, campaignId, passage!.text, await loadConfig(client, ownerUserId, campaignId), native(),
          undefined, unavailable as never));
        expect((await pool.query("SELECT turn_id FROM illustration_prompt_jobs WHERE campaign_id=$1", [campaignId])).rows).toEqual([{ turn_id: turn.id }]);
        // A new prompt of the turn still has to copy what the turn stored.
        await expect(pool.query("INSERT INTO illustration_prompt_jobs(owner_user_id,campaign_id,segment_id,generation_job_id,text_execution_snapshot) SELECT owner_user_id,campaign_id,segment_id,generation_job_id,$2 FROM illustration_prompt_jobs WHERE campaign_id=$1",
          [campaignId, JSON.stringify({ version: 3, state: "unavailable", errorCode: "no_provider" })])).rejects.toThrow(/snapshot/u);
      });

      it("can close the open prompts of a turn that stored another route", async () => {
        const { campaignId, generationId, setId } = await streamed("legacy");
        await pool.query("UPDATE generation_jobs SET streaming_segments_state=$2 WHERE id=$1", [generationId, JSON.stringify({ provisionalSetId: setId, illustrationTextExecutionSnapshot: unavailable })]);
        await orphanProvisionalSet(pool, ownerUserId, generationId);
        expect((await pool.query("SELECT status FROM illustration_prompt_jobs WHERE campaign_id=$1", [campaignId])).rows).toEqual([{ status: "cancelled" }]);
      });

      it("goes on with the next prompt when the database refuses one", async () => {
        const first = await streamed("legacy"), [refused] = (await pool.query<{ id: string }>("SELECT id FROM illustration_prompt_jobs WHERE campaign_id=$1", [first.campaignId])).rows;
        // `streamed` closes the prompts that others left, so this one steps aside for a moment.
        await pool.query("UPDATE illustration_prompt_jobs SET status='completed' WHERE id=$1", [refused!.id]);
        const second = await streamed("legacy");
        await pool.query("UPDATE illustration_prompt_jobs SET status='queued' WHERE id=$1", [refused!.id]);
        const name = `refuse_prompt_${crypto.randomUUID().replaceAll("-", "")}`;
        const refuse = (code: string) => pool.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic refusal' USING ERRCODE='${code}'; END $$`);
        await refuse("P0001");
        await pool.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON illustration_prompt_jobs FOR EACH ROW WHEN (OLD.id='${refused!.id}' AND NEW.status='refining') EXECUTE FUNCTION ${name}()`);
        const refusals = () => warned.mock.calls.map(([entry]) => entry as Record<string, unknown>).filter((entry) => entry.event === "illustration_prompt_claim_refused");
        const clock = vi.spyOn(Date, "now");
        try {
          await expect(work()).resolves.toBe(true);
          expect(await jobs(second.campaignId)).toEqual([expect.objectContaining({ status: "completed" })]);
          expect(await jobs(first.campaignId)).toEqual([expect.objectContaining({ status: "queued" })]);
          // The worker looks for prompts all the time. It says this once, and tries again later.
          await expect(work()).resolves.toBe(false);
          expect(refusals()).toEqual([{ event: "illustration_prompt_claim_refused", campaignId: first.campaignId, jobId: refused!.id, databaseErrorCode: "P0001" }]);
          const later = Date.now() + 10 * 60_000;
          clock.mockImplementation(() => later);
          // A failure of another kind is no reason to leave a prompt out.
          await refuse("40001");
          await expect(work()).rejects.toThrow("synthetic refusal");
          await pool.query(`DROP TRIGGER ${name} ON illustration_prompt_jobs`);
          await expect(work()).resolves.toBe(true);
          expect(await jobs(first.campaignId)).toEqual([expect.objectContaining({ status: "completed" })]);
          expect(refusals()).toHaveLength(1);
        } finally {
          clock.mockRestore();
          await pool.query(`DROP TRIGGER IF EXISTS ${name} ON illustration_prompt_jobs`);
          await pool.query(`DROP FUNCTION IF EXISTS ${name}()`);
        }
      });

      it.each(["native plans switched off", "prompts without a text model"] as const)("makes the pictures again with %s for a turn that was accepted without a route", async (change) => {
        const { campaignId, story, generationId } = await streamed("required");
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!;
        await pool.query("UPDATE generation_jobs SET status='completed',result_turn_id=$2,expected_turn_number=2,streaming_segments_state=$3 WHERE id=$1",
          [generationId, turn.id, JSON.stringify({ illustrationTextExecutionSnapshot: unavailable })]);
        const direct = change === "prompts without a text model";
        if (direct) await pool.query("UPDATE campaign_illustration_configs SET segment_prompt_mode='direct' WHERE campaign_id=$1", [campaignId]);
        await expect(generateTurnIllustrationSegments(pool, turn.id, { mode: "rebuild" }, direct ? native() : providers())).resolves.toMatchObject({ duplicate: false });
        expect(await jobs(campaignId)).toEqual(direct ? [] : [expect.objectContaining({ status: "queued", generation_job_id: null, provider_profile_id: story.id, text_execution_snapshot: null })]);
        if (!direct) await expect(work()).resolves.toBe(true);
        expect(await pictures(turn.id)).toEqual([{ generation_job_id: generationId, prompt_source: direct ? "direct" : "ai_refined" }]);
        // What the turn itself was written with stays on record.
        expect((await pool.query("SELECT streaming_segments_state FROM generation_jobs WHERE id=$1", [generationId])).rows).toEqual([{ streaming_segments_state: { illustrationTextExecutionSnapshot: unavailable } }]);
      });

      it("makes the pictures again for a turn that was written with a preset", async () => {
        const { campaignId, generationId } = await streamed("required");
        const preset = await createProvider(pool, { name: `preset ${crypto.randomUUID()}`, providerType: "openrouter", providerRole: "text", baseUrl, defaultModel: "@preset/picture-prompts",
          textSelection: { kind: "openrouter_preset", slug: "picture-prompts" }, contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, configuration: {}, apiKey: "test" }, credentialSecret);
        await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [campaignId, preset.id]);
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!;
        // Older versions of the story worker saved this for every turn of a preset.
        await pool.query("UPDATE generation_jobs SET status='completed',result_turn_id=$2,expected_turn_number=2,streaming_segments_state=$3 WHERE id=$1",
          [generationId, turn.id, JSON.stringify({ illustrationTextExecutionSnapshot: unavailable })]);
        await expect(generateTurnIllustrationSegments(pool, turn.id, { mode: "rebuild" }, native())).resolves.toMatchObject({ duplicate: false });
        expect(await jobs(campaignId)).toEqual([expect.objectContaining({ status: "queued", generation_job_id: null, text_execution_snapshot: expect.objectContaining({ version: 3, state: "prepared" }) })]);
        await expect(work()).resolves.toBe(true);
        expect(await jobs(campaignId)).toEqual([expect.objectContaining({ status: "completed" })]);
        expect(sent).toEqual([expect.objectContaining({ model: "preset-writer", response_format: expect.objectContaining({ type: "json_schema" }) })]);
        expect(await pictures(turn.id)).toEqual([{ generation_job_id: generationId, prompt_source: "ai_refined" }]);
      });

      /** A turn with a preset that keeps its answers in the response cache of OpenRouter. `freeze` stores the route like the worker does. */
      async function cachedPreset() {
        const { campaignId, generationId, setId } = await streamed("legacy");
        await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE campaign_id=$1", [campaignId]);
        await pool.query("DELETE FROM turn_illustration_segments WHERE illustration_set_id=$1", [setId]);
        const preset = await createProvider(pool, { name: `cached preset ${crypto.randomUUID()}`, providerType: "openrouter", providerRole: "text", baseUrl, defaultModel: "@preset/cached-prompts",
          textSelection: { kind: "openrouter_preset", slug: "cached-prompts" }, contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, configuration: {}, apiKey: "test" }, credentialSecret);
        await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [campaignId, preset.id]);
        const route = (await prepareCampaignIllustrationTextExecution(pool, ownerUserId, campaignId, native())).textExecutionSnapshot;
        expect(route).toMatchObject({ version: 3, state: "prepared", plan: { responseCache: { enabled: true } } });
        await pool.query("UPDATE generation_jobs SET streaming_segments_state=$2 WHERE id=$1", [generationId, JSON.stringify({ provisionalSetId: setId, illustrationTextExecutionSnapshot: route, illustrationAuxiliaryText: null })]);
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!;
        return { campaignId, generationId, setId, route, turnId: turn.id };
      }

      it("writes the picture prompts of a new turn with a preset that uses the response cache", async () => {
        const { campaignId, generationId, setId, route, turnId } = await cachedPreset();
        const config = await loadConfig(pool, ownerUserId, campaignId);
        // The first passage comes while the story streams, the others when the turn is accepted.
        await expect(createProvisionalSegment(pool, ownerUserId, campaignId, generationId, setId, segmentIllustrationText(acceptedNarration, 100)[0]!, config, native(), undefined, route, null)).resolves.toBe(true);
        await withTransaction(pool, (client) => promoteProvisionalSet(client, ownerUserId, generationId, turnId, campaignId, acceptedNarration, config, native(), undefined, route));
        const queuedJobs = await jobs(campaignId);
        expect(queuedJobs).toEqual([expect.objectContaining({ status: "queued", generation_job_id: generationId, text_execution_snapshot: route })]);
        await expect(work()).resolves.toBe(true);
        expect(await jobs(campaignId)).toEqual([expect.objectContaining({ status: "completed" })]);
        expect(await pictures(turnId)).toEqual([{ generation_job_id: generationId, prompt_source: "ai_refined" }]);
      });

      it("writes a new description for the player as plain JSON", async () => {
        const { campaignId, setId } = await streamed("legacy", "auto");
        const turn = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [campaignId, acceptedNarration])).rows[0]!;
        await pool.query("UPDATE turn_illustration_sets SET turn_id=$2,status='generating' WHERE id=$1", [setId, turn.id]);
        const passageId = (await pool.query<{ id: string }>("UPDATE turn_illustration_segments SET turn_id=$2 WHERE illustration_set_id=$1 RETURNING id", [setId, turn.id])).rows[0]!.id;
        const ports = createIllustrationWorkerPorts(pool, native());
        for (const [failing, author] of [[[], "auxiliary-writer"], [["auxiliary-writer"], "story-writer"]] as const) {
          down = [...failing];
          await expect(describeSegmentIllustration(pool, passageId, native(), ports.promptRefinement, ports.costs)).resolves.toMatchObject({ prompt: expect.stringContaining(`A lantern bridge by ${author}`) });
          expect(sent.at(-1)).toMatchObject({ model: author, response_format: { type: "json_object" } });
        }
      });
    });
  });

  describe("the character who led the turn", () => {
    async function led() {
      const imported = await campaign({ segmentPromptMode: "direct" }), scope = { ownerUserId, campaignId: imported.campaignId };
      await storeStartingProfile(pool, scope.campaignId, { name: "Alden", profile: { appearance: { hair: "copper braid" } } });
      await pool.query("UPDATE turns SET image_prompt='A ferry at dusk.', narration=$2 WHERE campaign_id=$1", [scope.campaignId, acceptedNarration]);
      const turns = (await pool.query<{ id: string }>("SELECT id FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [scope.campaignId])).rows.map((row) => row.id);
      const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
      const fences = async () => { const current = await repo.current(scope); return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: crypto.randomUUID() }; };
      const revision = async (id: string) => (await repo.detail(scope, id)).character.revision;
      return {
        scope, turns,
        create: async (name: string, profile: Record<string, string>) => (await repo.create(scope, { ...await fences(), name, aliases: [], profile })).character.id,
        remove: async (id: string) => { await repo.changeRemoval!(scope, id, "remove", { ...await fences(), expectedCharacterRevision: await revision(id) }); },
        merge: async (sourceCharacterId: string, targetId: string) => { await repo.merge!(scope, targetId, { ...await fences(), expectedCharacterRevision: await revision(targetId),
          expectedSourceCharacterRevision: await revision(sourceCharacterId), sourceCharacterId, reviewedAliases: [], choices: {} }); },
        lead: async (turnId: string, id: string) => { await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [turnId, id]); },
        reference: (turnId: string) => withTransaction(pool, (client) => readTurnVisualReference(client, scope, { turnId })),
        async prompts(turnId: string) {
          const manual = (await enqueueIllustration(pool, turnId, { replace: true } as never, providers())).id;
          const { setId } = await generateTurnIllustrationSegments(pool, turnId, { mode: "rebuild" }, providers()) as { setId: string };
          return {
            manual: (await pool.query("SELECT prompt FROM image_jobs WHERE id=$1", [manual])).rows[0].prompt as string,
            segment: (await pool.query("SELECT character_visual_reference AS reference FROM turn_illustration_sets WHERE id=$1", [setId])).rows[0].reference as string
          };
        }
      };
    }

    it("uses the chosen character's appearance and leaves an older turn to the Starting Character", async () => {
      const f = await led(), mara = await f.create("Mara", { "appearance.hair": "short black hair" });
      await f.lead(f.turns[1]!, mara);
      const switched = await f.prompts(f.turns[1]!), older = await f.prompts(f.turns[0]!);
      for (const text of Object.values(switched)) { expect(text).toContain("short black hair"); expect(text).not.toContain("copper braid"); }
      for (const text of Object.values(older)) { expect(text).toContain("copper braid"); expect(text).not.toContain("short black hair"); }
      // The Starting Character's reference is the one sent before point-of-view switching.
      expect(older.segment).toBe(characterVisualReference({ name: "Alden", profile: { appearance: { hair: "copper braid" } } },
        (await pool.query("SELECT character_snapshot FROM campaigns WHERE id=$1", [f.scope.campaignId])).rows[0].character_snapshot));
    });

    it("sends no reference for a character without an appearance", async () => {
      const f = await led(), mara = await f.create("Mara", { "story.role": "harbor keeper" });
      await f.lead(f.turns[1]!, mara);
      const { manual, segment } = await f.prompts(f.turns[1]!);
      expect(segment).toBe("");
      expect(manual).not.toMatch(/copper braid|Alden|Mara/u);
      // The refinement reads the empty reference again and must not take the Starting Character's.
      await application().setIllustrationConfig(f.scope, illustrationConfigSchema.parse({ enabled: true, sourcePolicy: "generate_only", providerProfileId: imageProviderId,
        model: "accuracy-image-model", segmentWordCount: 100, segmentPromptMode: "ai_refined" }));
      const generation = await streamingGeneration(f.scope.campaignId);
      await pool.query("UPDATE generation_jobs SET context_options=$2 WHERE id=$1", [generation.id, JSON.stringify({ pointOfView: { characterId: mara } })]);
      const { segmentIds } = await provisionalSegments(f.scope.campaignId, generation.id, ["She steps onto the rope bridge above the black river."]);
      await queuePromptJob(f.scope.campaignId, generation.id, segmentIds[0]!);
      const refinement = capturingRefinement();
      await runIllustrationPromptJob(pool, "accuracy-worker", 30, refinement.port, noCosts, providers());
      expect(refinement.requests).toHaveLength(1);
      expect(refinement.requests[0]!.storyContext).not.toContain("copper braid");
    });

    describe("and everyone else in a passage", () => {
      const miraHair = { "appearance.hair": "silver hair", "state.clothing": "an oilskin coat" };
      const stored = async (setId: string) => (await pool.query<{ id: string; status: string; resolved_prompt: string; direct_prompt: string; prompt_source: string; illustration_cast: IllustrationCast; prompt: string }>(
        `SELECT segments.id, segments.status, segments.resolved_prompt, segments.direct_prompt, segments.prompt_source, segments.illustration_cast, jobs.prompt
           FROM turn_illustration_segments segments LEFT JOIN image_jobs jobs ON jobs.segment_id=segments.id
          WHERE segments.illustration_set_id=$1 ORDER BY segments.ordinal`, [setId])).rows;

      it("describes the leader and the people that the passage names, and keeps who they are with it", async () => {
        const f = await led(), mira = await f.create("Mira", miraHair);
        await f.create("Tomas", { "appearance.hair": "white beard" });
        const { setId } = await generateTurnIllustrationSegments(pool, f.turns[1]!, { mode: "rebuild" }, providers()) as { setId: string };
        const [segment] = await stored(setId);
        expect(segment!.prompt).toMatch(/People in it:[\s\S]*hair: copper braid[\s\S]*Mira: hair: silver hair; wears now: an oilskin coat/u);
        expect(segment!.prompt).not.toMatch(/white beard|CANONICAL/u);
        expect(segment!.illustration_cast.members.map(({ id, characterId, leads, named }) => ({ id, characterId, leads, named }))).toEqual([
          { id: "C1", characterId: expect.any(String), leads: true, named: false }, { id: "C2", characterId: mira, leads: false, named: true }]);
        expect(segment!.illustration_cast.visible!.map((entry) => entry.id)).toEqual(["C1", "C2"]);
      });

      async function refining(f: Awaited<ReturnType<typeof led>>, change: Record<string, unknown> = {}) {
        await application().setIllustrationConfig(f.scope, illustrationConfigSchema.parse({ enabled: true, sourcePolicy: "generate_only", providerProfileId: imageProviderId,
          model: "accuracy-image-model", segmentWordCount: 100, segmentPromptMode: "ai_refined", maxAttempts: 2, ...change }));
        const collaborators = (await withTextProvider())(providers());
        const { setId } = await generateTurnIllustrationSegments(pool, f.turns[1]!, { mode: "rebuild" }, collaborators) as { setId: string };
        return { setId, run: (port: IllustrationPromptRefinementPort) => runIllustrationPromptJob(pool, "accuracy-worker", 30, port, noCosts, collaborators) };
      }

      it("gives the prompt writer ids for the people as they were when the passage was cut, and writes their looks into the answer", async () => {
        const f = await led(), mira = await f.create("Mira", miraHair);
        const { setId, run } = await refining(f, { artStyle: "Ink wash" });
        await f.remove(mira);
        const refinement = capturingRefinement({ prompt: "Medium shot, one person. [C2] steps onto a ferry beside [C5].", characters: [{ id: "C2", look: "a woman with silver hair in an oilskin coat" }, { id: "C5", look: "a sea monster" }] });
        await run(refinement.port);
        expect(refinement.requests[0]!.castList).toMatch(/^\[C1\] Alden\. Leads this turn: "you" or "I" in the passage\. Hair: copper braid\.\n\[C2\] Mira\. Hair: silver hair; wears now: an oilskin coat\.$/u);
        expect(refinement.requests[0]!.storyContext).not.toContain("Player character appearance");
        const [segment] = await stored(setId);
        expect(segment!.resolved_prompt).toBe("Medium shot, one person. A woman with silver hair in an oilskin coat steps onto a ferry beside another person.");
        expect(segment!.prompt).toBe(`Art style: Ink wash\n\n${segment!.resolved_prompt}`);
        expect(segment!.illustration_cast.visible).toEqual([{ id: "C2", look: "a woman with silver hair in an oilskin coat" }]);
        expect(segment!.illustration_cast.members).toHaveLength(2);
      });

      it("shows the same people again when a written prompt fails and is tried once more", async () => {
        const f = await led();
        await f.create("Mira", miraHair);
        const { setId, run } = await refining(f), refused: string[] = [];
        const port: IllustrationPromptRefinementPort = { refinePrompt: async (request) => { refused.push(request.castList!); throw new Error("The text provider refused."); } };
        await run(port);
        await pool.query("UPDATE illustration_prompt_jobs jobs SET next_attempt_at=now() FROM turn_illustration_segments segments WHERE segments.id=jobs.segment_id AND segments.illustration_set_id=$1", [setId]);
        await run(port);
        expect(refused).toHaveLength(2);
        expect(refused[1]).toBe(refused[0]);
        // The last failure uses the passage itself, with the leader and the people it names.
        const [segment] = await stored(setId);
        expect(segment).toMatchObject({ prompt_source: "ai_fallback", resolved_prompt: segment!.direct_prompt });
        expect(segment!.prompt).toContain("Mira: hair: silver hair");
        expect(segment!.illustration_cast.visible!.map((entry) => entry.id)).toEqual(["C1", "C2"]);
      });

      it("takes no list of people from an answer to an instruction that does not ask for one", async () => {
        const f = await led();
        await f.create("Mira", miraHair);
        const { setId, run } = await refining(f);
        await pool.query("UPDATE illustration_prompt_jobs jobs SET prompt_snapshot=$2 FROM turn_illustration_segments segments WHERE segments.id=jobs.segment_id AND segments.illustration_set_id=$1",
          [setId, JSON.stringify({ illustration_refinement: { content: "Refine the excerpt.", hash: "fixture", source: "user" } })]);
        await run(capturingRefinement({ prompt: "Mira on a ferry, foggy quay", characters: [] }).port);
        const [segment] = await stored(setId);
        expect(segment!.resolved_prompt).toMatch(/^Mira on a ferry, foggy quay\n\nPeople in the picture:\nAlden: hair: copper braid\.\nMira: hair: silver hair/u);
      });

      describe("when the player asks for a new description of a picture", () => {
        /** A passage that was cut before Alden changed and Mira was known. */
        async function outdated(change: Record<string, unknown>) {
          const f = await led(), { setId } = await refining(f);
          await pool.query("UPDATE turn_illustration_segments SET resolved_prompt='The first description.' WHERE illustration_set_id=$1", [setId]);
          const mira = await f.create("Mira", miraHair);
          await storeStartingProfile(pool, f.scope.campaignId, { name: "Alden", profile: { appearance: { hair: "shaved head" } } });
          await application().setIllustrationConfig(f.scope, illustrationConfigSchema.parse({ enabled: true, sourcePolicy: "generate_only", providerProfileId: imageProviderId,
            model: "accuracy-image-model", segmentWordCount: 100, artStyle: "Ink wash", ...change }));
          const state = async () => ({
            segments: (await pool.query("SELECT * FROM turn_illustration_segments WHERE illustration_set_id=$1 ORDER BY ordinal", [setId])).rows,
            jobs: (await pool.query("SELECT * FROM illustration_prompt_jobs WHERE campaign_id=$1 ORDER BY id", [f.scope.campaignId])).rows,
            pictures: (await pool.query("SELECT * FROM image_jobs WHERE campaign_id=$1 ORDER BY id", [f.scope.campaignId])).rows
          });
          return { ...f, mira, setId, state, segmentId: (await stored(setId))[0]!.id };
        }
        /** The text provider, with an instruction that was edited after the passage was cut. */
        async function edited(content: string) {
          const value = (await withTextProvider())(providers()), load = value.prompts.loadIllustrationPromptSnapshot;
          return { ...value, prompts: { ...value.prompts, loadIllustrationPromptSnapshot: async (scope: Parameters<typeof load>[0]) => {
            const current = await load(scope);
            return { ...current, snapshot: { ...current.snapshot, illustration_refinement: { ...current.snapshot.illustration_refinement, content } } };
          } } } as Collaborators;
        }

        it("asks with the current instruction, style and people, and stores nothing", async () => {
          const f = await outdated({ segmentPromptMode: "ai_refined" }), before = await f.state(), costs: Record<string, unknown>[] = [];
          const refinement = capturingRefinement({ prompt: "[C2] on a ferry beside [C1].", characters: [{ id: "C2", look: "a woman with silver hair" }, { id: "C1", look: "a man with a shaved head" }] });
          const instruction = 'Draw it as an etching. Answer with "image_prompt" and "characters".';
          const written = await describeSegmentIllustration(pool, f.segmentId, await edited(instruction), refinement.port,
            { recordIllustrationCost: async (_client, cost) => { costs.push(cost as never); return null; } });

          const { rows: [alden] } = await pool.query<{ id: string }>("SELECT id FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist'", [f.scope.campaignId]);
          expect(written).toEqual({ segmentId: f.segmentId, describesPeople: true,
            describedPeople: [{ characterId: f.mira, look: "a woman with silver hair" }, { characterId: alden?.id ?? null, look: "a man with a shaved head" }],
            prompt: "Art style: Ink wash\n\nA woman with silver hair on a ferry beside a man with a shaved head." });
          expect(refinement.requests).toHaveLength(1);
          expect(refinement.requests[0]).toMatchObject({ systemPrompt: instruction, turnId: f.turns[1], requestScopeId: expect.any(String), model: "accuracy-text-model" });
          expect(refinement.requests[0]!.castList).toMatch(/^\[C1\] Alden\. Leads this turn: "you" or "I" in the passage\. Hair: shaved head\.\n\[C2\] Mira\. Hair: silver hair/u);
          expect(refinement.requests[0]!.storyContext).toContain("Ink wash");
          expect(refinement.requests[0]!.promptJobId).toBeUndefined();
          expect(costs).toEqual([expect.objectContaining({ campaignId: f.scope.campaignId, turnId: f.turns[1], operation: "illustration_prompt_refinement" })]);
          expect(await f.state()).toEqual(before);
        });

        it("uses the text of the segment without a text request when the campaign does so", async () => {
          const f = await outdated({ segmentPromptMode: "direct" }), before = await f.state(), refinement = capturingRefinement();
          const { prompt, describesPeople } = await describeSegmentIllustration(pool, f.segmentId, (await withTextProvider())(providers()), refinement.port, noCosts);
          expect(prompt).toMatch(/^Art style: Ink wash\n\n[\s\S]*hair: shaved head[\s\S]*Mira: hair: silver hair/u);
          expect(prompt).not.toContain("copper braid");
          expect(describesPeople).toBe(true);
          expect(refinement.requests).toEqual([]);
          expect(await f.state()).toEqual(before);
        });

        it("reports a failed text request and an older turn, and changes nothing", async () => {
          const f = await outdated({ segmentPromptMode: "ai_refined" }), before = await f.state(), collaborators = (await withTextProvider())(providers());
          const refusing: IllustrationPromptRefinementPort = { refinePrompt: async () => { throw new Error("The text provider refused."); } };
          await expect(describeSegmentIllustration(pool, f.segmentId, collaborators, refusing, noCosts)).rejects.toMatchObject({ statusCode: 502 });
          expect(await f.state()).toEqual(before);
          const older = await generateTurnIllustrationSegments(pool, f.turns[0]!, { mode: "rebuild" }, collaborators) as { setId: string };
          await expect(describeSegmentIllustration(pool, (await stored(older.setId))[0]!.id, collaborators, refusing, noCosts)).rejects.toMatchObject({ statusCode: 409 });
        });

        /** A passage from before cast lists. */
        async function withoutCast() {
          const f = await outdated({ segmentPromptMode: "direct" });
          await pool.query("UPDATE turn_illustration_segments SET illustration_cast=NULL WHERE id=$1", [f.segmentId]);
          await pool.query("UPDATE turn_illustration_sets SET character_visual_reference='Alden; hair: copper braid' WHERE id=$1", [f.setId]);
          return f;
        }

        it("sends the leader's current reference when the people cannot be read", async () => {
          const f = await withoutCast();
          const broken = new Proxy(pool, { get: (target, key) => key === "query" ? target.query.bind(target) : key !== "connect" ? Reflect.get(target, key) : async () => {
            const client = await target.connect();
            return new Proxy(client, { get: (inner, name) => {
              const value = Reflect.get(inner, name);
              if (name === "query") return (text: string, values?: unknown[]) => typeof text === "string" && text.includes("previous_narration")
                ? inner.query("SELECT no_such_column") : inner.query(text, values);
              return typeof value === "function" ? value.bind(inner) : value;
            } });
          } });
          const { prompt, describesPeople, describedPeople } = await describeSegmentIllustration(broken, f.segmentId, providers(), capturingRefinement().port, noCosts);
          expect(describedPeople).toBeUndefined();
          expect(prompt).toMatch(/CANONICAL CHARACTER REFERENCE:[\s\S]*shaved head/u);
          expect(describesPeople).toBe(true);
          await pool.query("UPDATE image_jobs SET status='failed' WHERE segment_id=$1", [f.segmentId]);
          const { id } = await regenerateSegmentIllustration(pool, f.segmentId, { variantIndex: 0, prompt, describesPeople }, providers());
          expect((await pool.query("SELECT prompt FROM image_jobs WHERE id=$1", [id])).rows).toEqual([{ prompt }]);
        });

        it("remembers with the picture whom its text describes, also after a retry", async () => {
          const f = await withoutCast();
          const shown = async (id: string) => {
            await pool.query("DELETE FROM turn_illustration_segment_assets WHERE segment_id=$1", [f.segmentId]);
            const digest = sha256(crypto.randomUUID());
            const asset = (await pool.query<{ id: string }>(
              `INSERT INTO assets(owner_user_id,campaign_id,turn_id,storage_driver,storage_path,mime_type,byte_length,content_hash)
               VALUES ($1,$2,$3,'filesystem',$4,'image/png',4,$5) RETURNING id`, [ownerUserId, f.scope.campaignId, f.turns[1], `fixture/${digest}.png`, digest])).rows[0]!.id;
            await pool.query("INSERT INTO turn_illustration_segment_assets(segment_id,owner_user_id,asset_id,image_job_id,variant_index) VALUES($1,$2,$3,$4,0)", [f.segmentId, ownerUserId, asset, id]);
            const { segments } = await application().listCampaignIllustrationSegments(f.scope);
            const { describesPeople, describedPeople } = segments.find((segment) => segment.id === f.segmentId)!.variants[0]!;
            return { describesPeople, describedPeople };
          };
          const describedPeople = [{ characterId: null, look: "a man with a shaved head" }];
          for (const about of [{ describesPeople: true, describedPeople }, { describesPeople: true }, { describesPeople: false }]) {
            await pool.query("UPDATE image_jobs SET status='failed' WHERE segment_id=$1", [f.segmentId]);
            const { id } = await regenerateSegmentIllustration(pool, f.segmentId, { variantIndex: 0, prompt: "Alden on a ferry.", ...about }, providers());
            expect(await shown(id)).toEqual({ describedPeople: null, ...about });
            await pool.query("UPDATE image_jobs SET status='failed' WHERE id=$1", [id]);
            await retryImageJob(pool, id);
            expect(await shown(id)).toEqual({ describedPeople: null, ...about });
          }
        });

        it("does not add the old reference of a passage without a cast list to a new description", async () => {
          const f = await withoutCast();
          const { prompt, describesPeople } = await describeSegmentIllustration(pool, f.segmentId, providers(), capturingRefinement().port, noCosts);
          const sent = async (request: { prompt: string; describesPeople?: boolean }) => {
            await pool.query("UPDATE image_jobs SET status='failed' WHERE segment_id=$1", [f.segmentId]);
            const { id } = await regenerateSegmentIllustration(pool, f.segmentId, { variantIndex: 0, ...request }, providers());
            return (await pool.query<{ prompt: string }>("SELECT prompt FROM image_jobs WHERE id=$1", [id])).rows[0]!.prompt;
          };
          expect(await sent({ prompt, describesPeople })).toBe(prompt);
          expect(await sent({ prompt: "Alden on a ferry." })).toContain("copper braid");
        });
      });

      it("keeps the leader's reference when the people cannot be read, and the transaction stays usable", async () => {
        const f = await led();
        await withTransaction(pool, async (client) => {
          const broken = new Proxy(client, { get: (target, key) => key !== "query" ? Reflect.get(target, key)
            : (text: string, values?: unknown[]) => target.query(text.includes("previous_narration") ? "SELECT no_such_column" : text, text.includes("previous_narration") ? [] : values) });
          expect(await readIllustrationCastSource(broken, f.scope, { turnId: f.turns[1]! })).toBeNull();
          expect((await readIllustrationCastSource(client, f.scope, { turnId: f.turns[1]! }))!.people.map((person) => person.name)).toEqual(["Alden"]);
        });
      });
    });

    it("follows a merge and keeps a removed character's last appearance", async () => {
      const f = await led(), mara = await f.create("Mara", { "appearance.hair": "short black hair" }), double = await f.create("The keeper", {});
      await f.lead(f.turns[1]!, double);
      expect(await f.reference(f.turns[1]!)).toBe("");
      await f.merge(double, mara);
      expect(await f.reference(f.turns[1]!)).toContain("short black hair");
      await f.lead(f.turns[1]!, mara);
      await f.remove(mara);
      expect(await f.reference(f.turns[1]!)).toContain("short black hair");
    });

    it("a failed read gives no reference and leaves the transaction usable", async () => {
      const f = await led(), mara = await f.create("Mara", { "appearance.hair": "short black hair" });
      await f.lead(f.turns[1]!, mara);
      await withTransaction(pool, async (client) => {
        const broken = new Proxy(client, { get: (target, key) => key !== "query" ? Reflect.get(target, key)
          : (text: string, values?: unknown[]) => target.query(text.includes("campaign_cast_state") ? "SELECT no_such_column" : text, text.includes("campaign_cast_state") ? [] : values) });
        expect(await readTurnVisualReference(broken, f.scope, { turnId: f.turns[1]! })).toBe("");
        expect((await client.query("SELECT 1 AS usable")).rows).toEqual([{ usable: 1 }]);
      });
    });
  });
});
