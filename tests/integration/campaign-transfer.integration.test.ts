import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { campaignCreateSchema, worldContentSchema, worldCreateSchema, worldPublishSchema } from "../../packages/contracts/src/world-library.js";
import { campaignTransferCommitRequestSchema, campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { branchCampaign, createCampaign, createWorld, importLegacyStory, previewCampaignWorldTransfer, publishWorld, rebuildCampaignMemories, transferCampaignWorld } from "../helpers/memory-aware-services.js";
import { readFile } from "node:fs/promises";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import type { CastCommand } from "../../packages/contracts/src/campaign-cast.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

function content(title: string, characterId: string) {
  return worldContentSchema.parse({
    schemaVersion: 4,
    world: {
      title,
      genre: "synthetic",
      tone: "neutral",
      premise: `Premise for ${title}`,
      backgroundStory: `Background for ${title}`,
      firstAction: "Begin.",
      rules: "Synthetic rules."
    },
    playableCharacters: [{ id: characterId, name: `Character ${characterId}`, characterText: "Synthetic guidance." }]
  });
}

integration("cross-world campaign transfer", () => {
  let pool: DatabasePool;

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  async function publishedWorld(label: string, characterId: string) {
    const title = `${label} ${crypto.randomUUID()}`;
    const created = await createWorld(pool, worldCreateSchema.parse({ title, content: content(title, characterId) }));
    const version = await publishWorld(pool, created.id, worldPublishSchema.parse({ expectedRevision: created.draftRevision }));
    return { ...created, ...version, title };
  }

  it("copies authoritative history and state, remaps assets, and retries idempotently", async () => {
    const sourceWorld = await publishedWorld("Transfer Source", "source-hero");
    const targetWorld = await publishedWorld("Transfer Target", "target-hero");
    const source = await createCampaign(pool, campaignCreateSchema.parse({
      worldVersionId: sourceWorld.worldVersionId,
      title: `Source Campaign ${crypto.randomUUID()}`,
      selectedCharacterId: "source-hero"
    }));
    const ownerUserId = await initialOwnerId(pool);
    const sourceCorrectionFactId = crypto.randomUUID();
    const sourceCorrectionContent = "The transfer gate recognizes the copper seal.";
    const currentProfile = {
      name: "Transferred Hero",
      profile: {
        identity: { aliases: ["The Voyager"], pronouns: "they/them" },
        story: { role: "World walker" },
        appearance: { hair: "silver braid" },
        unclassifiedNotes: ""
      }
    };
    await pool.query(
      `UPDATE campaigns
          SET first_appearance_eligible = true, updated_at = now()
        WHERE id = $1 AND owner_user_id = $2`,
      [source.id, ownerUserId]
    );
    await storeStartingProfile(pool, source.id, currentProfile, 4);
    const turn = await pool.query<{ id: string }>(
      `INSERT INTO turns (
         owner_user_id, campaign_id, turn_number, action, narration, choices,
         state_snapshot_private, model_metadata
       ) VALUES ($1,$2,1,'Enter the gate.','The traveler enters the gate.','[]',$3,$4) RETURNING id`,
      [ownerUserId, source.id, JSON.stringify({ scratchpad: "private", trackers: [], eventTriggers: [], pendingEventTriggers: [], rpgStats: [] }),
        JSON.stringify({ model: "synthetic-model", providerPromptProtocolVersion: "test" })]
    );
    await pool.query("UPDATE campaigns SET active_turn_number = 1 WHERE id = $1 AND owner_user_id = $2", [source.id, ownerUserId]);
    await pool.query(
      `UPDATE campaign_state SET scratchpad_private = 'private', scratchpad_safe_for_prompt = true,
              trackers = $3, default_triggers = $4, revision = 1, updated_at = now()
        WHERE campaign_id = $1 AND owner_user_id = $2`,
      [source.id, ownerUserId, JSON.stringify([
        { name: "Transferred oath", value: "unbroken", rules: "Update when tested." }
      ]), JSON.stringify([
        { name: "Transferred promise", value: "pending", rules: "Update when fulfilled." },
        { name: "Transferred promise", value: "remembered", rules: "Keep independently editable." }
      ])]
    );
    await pool.query(
      `INSERT INTO campaign_state_edits (
         owner_user_id, campaign_id, effective_turn_number, revision, state_snapshot_private, changed_fields
       ) VALUES ($1,$2,1,1,$3,'["scratchpad"]')`,
      [ownerUserId, source.id, JSON.stringify({
        scratchpad: "private", trackers: [], eventTriggers: [], pendingEventTriggers: [], rpgStats: [],
        continuitySummary: "", openThreads: [],
        canonicalFacts: [{ id: sourceCorrectionFactId, content: sourceCorrectionContent }]
      })]
    );
    await rebuildCampaignMemories(pool, source.id);
    const asset = await pool.query<{ id: string }>(
      `INSERT INTO assets (owner_user_id, campaign_id, turn_id, content_hash, storage_driver, storage_path, mime_type, byte_length)
       VALUES ($1,$2,$3,$4,'filesystem',$5,'image/png',4) RETURNING id`,
      [ownerUserId, source.id, turn.rows[0]!.id, `transfer-${crypto.randomUUID()}`, `transfer/${crypto.randomUUID()}.png`]
    );
    await pool.query(
      `INSERT INTO asset_references (owner_user_id, asset_id, campaign_id, turn_id, asset_role)
       VALUES ($1,$2,$3,$4,'turn_illustration')`,
      [ownerUserId, asset.rows[0]!.id, source.id, turn.rows[0]!.id]
    );

    const previewRequest = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: targetWorld.worldVersionId });
    const preview = await previewCampaignWorldTransfer(pool, source.id, previewRequest);
    expect(preview.allowed).toBe(true);
    expect(preview.counts).toMatchObject({ turns: 1, stateEdits: 1, assets: 1 });
    const commitRequest = campaignTransferCommitRequestSchema.parse({
      ...previewRequest,
      idempotencyKey: crypto.randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber,
      expectedStateRevision: preview.expectedStateRevision,
      sourceFingerprint: preview.sourceFingerprint
    });
    const transferred = await transferCampaignWorld(pool, source.id, commitRequest);
    expect((await pool.query("SELECT first_appearance_eligible FROM campaigns WHERE id=$1 AND owner_user_id=$2",
      [transferred.targetCampaignId, ownerUserId])).rows[0]?.first_appearance_eligible).toBe(true);
    const retried = await transferCampaignWorld(pool, source.id, commitRequest);
    expect(retried).toMatchObject({ targetCampaignId: transferred.targetCampaignId, reused: true });

    const copied = await pool.query<{
      world_version_id: string;
      active_turn_number: number;
      selected_character_id: string;
      character_snapshot: Record<string, unknown>;
      character_profile: Record<string, unknown>;
      character_profile_revision: number;
      revision: number;
      trackers: unknown;
      default_triggers: unknown;
      turn_count: number;
      edit_count: number;
      reference_count: number;
      job_count: number;
      chain_count: number;
      cost_count: number;
    }>(
      `SELECT c.world_version_id, c.active_turn_number, c.selected_character_id, c.character_snapshot,
              starting.character_profile, starting.character_profile_revision, cs.revision, cs.trackers, cs.default_triggers,
              (SELECT count(*)::int FROM turns WHERE campaign_id = c.id) AS turn_count,
              (SELECT count(*)::int FROM campaign_state_edits WHERE campaign_id = c.id) AS edit_count,
              (SELECT count(*)::int FROM asset_references ar JOIN turns t ON t.id = ar.turn_id
                WHERE ar.campaign_id = c.id AND t.campaign_id = c.id) AS reference_count,
              (SELECT count(*)::int FROM generation_jobs WHERE campaign_id = c.id) AS job_count,
              (SELECT count(*)::int FROM model_chains WHERE campaign_id = c.id) AS chain_count,
              (SELECT count(*)::int FROM provider_cost_events WHERE campaign_id = c.id) AS cost_count
         FROM campaigns c JOIN campaign_state cs ON cs.campaign_id = c.id JOIN campaign_starting_profiles starting ON starting.campaign_id = c.id
        WHERE c.id = $1`,
      [transferred.targetCampaignId]
    );
    expect(copied.rows[0]).toMatchObject({
      world_version_id: targetWorld.worldVersionId,
      active_turn_number: 1,
      selected_character_id: "source-hero",
      character_profile: currentProfile,
      character_profile_revision: 1,
      revision: 1,
      trackers: [
        expect.objectContaining({ id: "Transferred oath", name: "Transferred oath" })
      ],
      default_triggers: [
        expect.objectContaining({ id: "Transferred promise", name: "Transferred promise", value: "pending" }),
        expect.objectContaining({ id: "Transferred promise-2", name: "Transferred promise", value: "remembered" })
      ],
      turn_count: 1,
      edit_count: 1,
      reference_count: 1,
      job_count: 0,
      chain_count: 0,
      cost_count: 0
    });
    expect(copied.rows[0]?.character_snapshot).toMatchObject({ id: "source-hero" });
    const transferredCorrection = await pool.query<{
      state_snapshot_private: { canonicalFacts?: Array<{ id: string; content: string }> };
    }>(
      `SELECT state_snapshot_private FROM campaign_state_edits
        WHERE owner_user_id=$1 AND campaign_id=$2 AND revision=1`,
      [ownerUserId, transferred.targetCampaignId]
    );
    expect(transferredCorrection.rows[0]?.state_snapshot_private.canonicalFacts).toEqual([
      { id: expect.any(String), content: sourceCorrectionContent }
    ]);
    expect(transferredCorrection.rows[0]?.state_snapshot_private.canonicalFacts?.[0]?.id)
      .not.toBe(sourceCorrectionFactId);
    expect(await pool.query(
      `SELECT revision, edit_source, next_profile
         FROM campaign_character_profile_edits WHERE campaign_id = $1`,
      [transferred.targetCampaignId]
    )).toMatchObject({
      rows: [{ revision: 1, edit_source: "transfer", next_profile: currentProfile }]
    });
    const sourceStillExists = await pool.query<{ active_turn_number: number }>("SELECT active_turn_number FROM campaigns WHERE id = $1", [source.id]);
    expect(sourceStillExists.rows[0]?.active_turn_number).toBe(1);
    expect(transferred.chronicleMemoryCount).toBeGreaterThan(0);
  });

  it("branches and transfers v7 commands", async () => {
    const ownerUserId = await initialOwnerId(pool);
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast v7 copy ${crypto.randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "v7.story", story }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const activeTurn = (await repo.current(scope)).boundary.turnNumber;
    expect(activeTurn).toBeGreaterThanOrEqual(2);
    // Introduce Mara at turn 1 so a branch at turn 1 retains her.
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [scope.campaignId]);
    const initial = await repo.current(scope);
    const mara = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: crypto.randomUUID(), name: "Mara", aliases: [], profile: {} });
    await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [scope.campaignId, activeTurn]);
    const characterId = mara.character.id;
    // Journal fixture data: no writer produces these commands in this release. Writers store a Learned alias at its turn.
    const insertEvent = async (effectiveTurnNumber: number, commands: CastCommand[]) => {
      const eventId = crypto.randomUUID();
      const revision = Number((await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [scope.campaignId])).rows[0]!.revision);
      await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
        VALUES($1,$2,$3,$4,0,$5,$6,$7,$8)`, [eventId, ownerUserId, scope.campaignId, effectiveTurnNumber, `fixture:${eventId}`, "c".repeat(64),
        JSON.stringify(commands.map(command => ({ command }))), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
    };
    await insertEvent(1, [
      { kind: "set_point_of_view_eligible", characterId, value: true },
      { kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 1 },
      { kind: "learn_alias", characterId, alias: "The Widow", turnNumber: 1 },
      { kind: "forget_alias", characterId, alias: "The Widow" }
    ]);
    await insertEvent(2, [{ kind: "learn_alias", characterId, alias: "Gravedigger", turnNumber: 2 }]);
    await repo.rebuild(scope);
    const v7Commands = async (campaignId: string) => (await pool.query<{ payload: Array<{ command: CastCommand & { characterId: string } }> }>(
      "SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence", [campaignId])).rows
      .flatMap(row => row.payload.map(item => item.command))
      .filter(command => ["set_point_of_view_eligible", "learn_alias", "forget_alias"].includes(command.kind));
    const withoutCharacter = (commands: Array<CastCommand & { characterId: string }>) => commands.map(({ characterId: _id, ...command }) => command);
    const sourceCommands = await v7Commands(scope.campaignId);
    expect(sourceCommands).toHaveLength(5);

    const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: 1, title: `Cast v7 branch ${crypto.randomUUID()}` });
    const branchMara = (await repo.current({ ownerUserId, campaignId: branch.id })).characters.find(person => person.name === "Mara")!;
    expect(branchMara.id).not.toBe(characterId);
    expect(branchMara).toMatchObject({ pointOfViewEligible: true, learnedAliases: [{ alias: "Red Hood", learnedFromTurn: 1 }] });
    const branchCommands = await v7Commands(branch.id);
    expect(branchCommands.map(command => command.characterId)).toEqual([branchMara.id, branchMara.id, branchMara.id, branchMara.id]);
    expect(withoutCharacter(branchCommands)).toEqual(withoutCharacter(sourceCommands.slice(0, 4)));

    const targetWorld = await publishedWorld("Cast v7 target", "v7-target-hero");
    const previewRequest = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: targetWorld.worldVersionId });
    const preview = await previewCampaignWorldTransfer(pool, scope.campaignId, previewRequest);
    expect(preview.allowed).toBe(true);
    const transferred = await transferCampaignWorld(pool, scope.campaignId, campaignTransferCommitRequestSchema.parse({
      ...previewRequest, idempotencyKey: crypto.randomUUID(), expectedActiveTurnNumber: preview.expectedActiveTurnNumber,
      expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
    const transferScope = { ownerUserId, campaignId: transferred.targetCampaignId };
    const transferMara = (await repo.current(transferScope)).characters.find(person => person.name === "Mara")!;
    expect(transferMara.id).not.toBe(characterId);
    expect(transferMara).toMatchObject({ pointOfViewEligible: true,
      learnedAliases: [{ alias: "Red Hood", learnedFromTurn: 1 }, { alias: "Gravedigger", learnedFromTurn: 2 }] });
    const transferCommands = await v7Commands(transferred.targetCampaignId);
    expect(transferCommands.every(command => command.characterId === transferMara.id)).toBe(true);
    // A cross-world transfer carries the commands unchanged apart from the remapped character.
    expect(withoutCharacter(transferCommands)).toEqual(withoutCharacter(sourceCommands));
  });

  it("rejects same-world targets and stale commit preconditions", async () => {
    const sourceWorld = await publishedWorld("Transfer Guard", "guard-hero");
    const otherWorld = await publishedWorld("Transfer Guard Target", "other-hero");
    const source = await createCampaign(pool, campaignCreateSchema.parse({
      worldVersionId: sourceWorld.worldVersionId,
      title: `Guard Campaign ${crypto.randomUUID()}`,
      selectedCharacterId: "guard-hero"
    }));
    const sameWorld = await previewCampaignWorldTransfer(pool, source.id, campaignTransferPreviewRequestSchema.parse({
      targetWorldVersionId: sourceWorld.worldVersionId
    }));
    expect(sameWorld.allowed).toBe(false);
    expect(sameWorld.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "same_world_use_version_migration" })]));

    const previewRequest = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: otherWorld.worldVersionId });
    const preview = await previewCampaignWorldTransfer(pool, source.id, previewRequest);
    const ownerUserId = await initialOwnerId(pool);
    await pool.query("UPDATE campaign_state SET revision = revision + 1, updated_at = now() WHERE campaign_id = $1 AND owner_user_id = $2", [source.id, ownerUserId]);
    await expect(transferCampaignWorld(pool, source.id, campaignTransferCommitRequestSchema.parse({
      ...previewRequest,
      idempotencyKey: crypto.randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber,
      expectedStateRevision: preview.expectedStateRevision,
      sourceFingerprint: preview.sourceFingerprint
    }))).rejects.toMatchObject({ statusCode: 409 });
  });
});
