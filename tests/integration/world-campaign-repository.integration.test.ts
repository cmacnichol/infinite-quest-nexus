import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { characterProfileSchema, worldContentSchema, WORLD_CONTENT_SCHEMA_VERSION } from "../../packages/contracts/src/world-library.js";
import { worldImportRequestSchema } from "../../packages/contracts/src/world-library.js";
import { generationRequestSchema } from "../../packages/contracts/src/generation.js";
import { createApiGenerationApplication } from "../helpers/runtime-application-fixtures.js";
import {
  createPostgresChronicleGenerationTransactionPort
} from "../../packages/database/src/chronicle-repository.js";
import {
  createPostgresWorldRepositoryAdapters
} from "../../packages/database/src/world-repository.js";
import {
  createDatabasePool,
  initialOwnerId,
  type DatabaseClient,
  type DatabasePool
} from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createPostgresCampaignAuthorityAdapters } from "../../packages/database/src/campaign-state-repository.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { clearStoryMemoryEnrollment } from "../../packages/database/src/story-memory-policy-repository.js";
import { memoryGeneration } from "../helpers/memory-applications.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe.sequential : describe.skip;

function content(title: string, marker: string) {
  const characterId = `character-${marker.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`;
  return worldContentSchema.parse({
    schemaVersion: WORLD_CONTENT_SCHEMA_VERSION,
    world: {
      title,
      genre: "test",
      tone: "neutral",
      premise: `Premise ${marker}`,
      backgroundStory: `Background ${marker}`,
      firstAction: `Action ${marker}`,
      rules: `Rules ${marker}`
    },
    rpgStats: [{ id: "shared-stat", name: "Shared stat", value: 50, note: "" }],
    defaultTriggers: [{ id: "shared-trigger", name: "Shared trigger", rules: "Track it.", value: "Initial" }],
    playableCharacters: [{
      id: characterId,
      name: `Character ${marker}`,
      characterText: `Character guidance ${marker}`,
      rpgStats: [{ id: "character-stat", name: "Character stat", value: 60, note: "" }],
      defaultTriggers: [{ id: "character-trigger", name: "Character trigger", rules: "Track it.", value: "Ready" }]
    }]
  });
}

integration("PostgreSQL world campaign repository adapters", () => {
  let pool: DatabasePool;
  let ownerUserId = "";

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await pool.query("DROP TRIGGER IF EXISTS campaign_migration_target_race_trigger ON campaign_world_migrations");
    await pool.query("DROP FUNCTION IF EXISTS block_campaign_migration_target_race()");
    await pool.query("DELETE FROM campaigns");
    await pool.query("DELETE FROM campaign_world_transfers");
    await pool.query("DELETE FROM imports");
    await pool.query("DELETE FROM provider_profiles");
    await pool.query("DELETE FROM world_versions");
    await pool.query("DELETE FROM world_drafts");
    await pool.query("DELETE FROM worlds");
    await pool.query("DELETE FROM activity_events");
    await pool.query("DELETE FROM users WHERE system_key IS NULL");
  });

  afterAll(async () => {
    await pool?.end();
  });

  function unwrap<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false }>): T {
    if (!result.ok) throw new Error("repository fixture transition failed");
    return result.value;
  }

  function createAdapters() {
    const memory = createPostgresChronicleGenerationTransactionPort({
      embeddings: {
        async resolve(database, scope) {
          const selected = await (database as DatabaseClient).query<{ id: string }>(
            `SELECT id FROM provider_profiles
              WHERE owner_user_id = $1 AND provider_role = 'embedding' AND enabled = true
              ORDER BY is_default DESC, name, id LIMIT 1`,
            [scope.ownerUserId]
          );
          return selected.rows[0]?.id
            ? { status: "resolved" as const, resolutionSource: "dedicated_embedding" as const, resolvedRole: "embedding" as const, providerProfileId: selected.rows[0].id, providerType: "openai_compatible", model: "embed-v1" }
            : { status: "unconfigured" as const, resolutionSource: "none" as const, resolvedRole: null };
        },
        async load() { throw new Error("provider loading is outside this repository test"); },
        async embed() { throw new Error("provider transport is outside this repository test"); },
        async fingerprint() { throw new Error("provider fingerprinting is outside this repository test"); },
        async recordHealth() {},
        async recordCost() { return null; },
        logDiagnostic() {}
      }
    });
    return createPostgresWorldRepositoryAdapters(pool, { memory });
  }

  async function createFixtureWorld(
    adapters: ReturnType<typeof createPostgresWorldRepositoryAdapters>,
    label: string,
    fixtureOwnerUserId = ownerUserId,
  ) {
    const title = `${label} ${crypto.randomUUID()}`;
    const created = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction,
      { ownerUserId: fixtureOwnerUserId },
      { title, content: content(title, "One") }
    )));
    return { title, created };
  }

  async function publishFixtureWorld(
    adapters: ReturnType<typeof createPostgresWorldRepositoryAdapters>,
    worldId: string,
    expectedRevision: number,
    releaseNotes: string,
    fixtureOwnerUserId = ownerUserId,
  ) {
    return unwrap(await adapters.transaction.command((transaction) => adapters.worlds.publishWorld(
      transaction,
      { ownerUserId: fixtureOwnerUserId, worldId },
      { expectedRevision, releaseNotes }
    )));
  }

  async function createFixtureCampaign(
    adapters: ReturnType<typeof createPostgresWorldRepositoryAdapters>,
    worldVersionId: string,
    label: string,
    fixtureOwnerUserId = ownerUserId,
  ) {
    const title = `${label} ${crypto.randomUUID()}`;
    const created = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(
      transaction,
      { ownerUserId: fixtureOwnerUserId },
      {
        worldVersionId,
        title,
        storyLengthProfile: "standard",
        storyContextBudgetTokens: 32_000,
        turnControlStyle: "flexible_action"
      }
    )));
    return { title, created };
  }

  it("create without characterTracking stores track_and_use", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Tracking default world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Tracking default version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Tracking default campaign");
    expect((await pool.query("SELECT character_tracking FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ character_tracking: "track_and_use" });
  });

  it("create with track stores track", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Tracking chosen world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Tracking chosen version");
    const created = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(transaction, { ownerUserId }, {
      worldVersionId: version.worldVersionId, title: `Tracking chosen campaign ${crypto.randomUUID()}`, storyLengthProfile: "standard",
      storyContextBudgetTokens: 32_000, turnControlStyle: "flexible_action", characterTracking: "track"
    })));
    expect((await pool.query("SELECT character_tracking FROM campaigns WHERE id=$1", [created.id])).rows[0]).toEqual({ character_tracking: "track" });
  });

  it("update after the first turn is allowed", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Tracking update world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Tracking update version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Tracking update campaign");
    await pool.query("UPDATE campaigns SET active_turn_number=3 WHERE id=$1", [campaign.created.id]);
    const scope = { ownerUserId, campaignId: campaign.created.id };
    const result = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, { characterTracking: "track" }));
    expect(result).toMatchObject({ ok: true, value: { id: campaign.created.id, activeTurnNumber: 3 } });
    expect((await pool.query("SELECT character_tracking FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ character_tracking: "track" });
  });

  it("requires each turn-control-style fence and preserves rows for stale active turn and state revision", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Style fence world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Style fence version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Style fence campaign");
    const scope = { ownerUserId, campaignId: campaign.created.id };

    for (const [name, request, blocker] of [
      ["style", { expectedActiveTurnNumber: 0, expectedStateRevision: 0 }, "turn_control_style"],
      ["active turn", { expectedTurnControlStyle: "flexible_action", expectedStateRevision: 0 }, "active_turn_number"],
      ["state revision", { expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0 }, "state_revision"]
    ] as const) {
      const result = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(
        transaction, scope, { turnControlStyle: "flexible_scene", ...request }
      ));
      expect(result, name).toMatchObject({ ok: false, failure: {
        reason: "turn_control_style_fence_required",
        details: { actualTurnControlStyle: "flexible_action", blockers: [blocker] }
      } });
      expect((await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ turn_control_style: "flexible_action" });
    }

    // Past the first turn only a change within a Play Mode reaches the fences, so stale fences use Action only to Flexible.
    await pool.query("UPDATE campaigns SET turn_control_style='action_only', active_turn_number=1 WHERE id=$1", [campaign.created.id]);
    const staleTurn = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
      turnControlStyle: "flexible_action", expectedTurnControlStyle: "action_only", expectedActiveTurnNumber: 0, expectedStateRevision: 0
    }));
    expect(staleTurn).toMatchObject({ ok: false, failure: { reason: "active_turn_changed", details: { expectedTurnNumber: 0, actualTurnNumber: 1 } } });
    expect((await pool.query("SELECT turn_control_style, active_turn_number FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ turn_control_style: "action_only", active_turn_number: 1 });

    await pool.query("UPDATE campaigns SET turn_control_style='flexible_action', active_turn_number=0 WHERE id=$1", [campaign.created.id]);
    await pool.query("UPDATE campaign_state SET revision=1 WHERE campaign_id=$1", [campaign.created.id]);
    const staleRevision = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
      turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
    }));
    expect(staleRevision).toMatchObject({ ok: false, failure: { reason: "state_revision_changed", details: { expectedStateRevision: 0, actualStateRevision: 1 } } });
    expect((await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ turn_control_style: "flexible_action" });
  });

  describe("Play Mode lock", () => {
    async function lockedFixture(style: "action_only" | "flexible_action" | "flexible_scene", activeTurnNumber: number) {
      const adapters = createAdapters();
      const world = await createFixtureWorld(adapters, "Play Mode lock world");
      const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Play Mode lock version");
      const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Play Mode lock campaign");
      await pool.query("UPDATE campaigns SET turn_control_style=$2, active_turn_number=$3 WHERE id=$1", [campaign.created.id, style, activeTurnNumber]);
      return { adapters, campaignId: campaign.created.id, scope: { ownerUserId, campaignId: campaign.created.id } };
    }
    const storedStyle = async (campaignId: string) => (await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaignId])).rows[0]?.turn_control_style;

    it("refuses a Game to Storyteller change after the first accepted turn", async () => {
      const { adapters, campaignId, scope } = await lockedFixture("flexible_action", 1);
      const result = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
        turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 1, expectedStateRevision: 0
      }));
      expect(result).toMatchObject({ ok: false, failure: { reason: "play_mode_locked", details: { campaignId, turnControlStyle: "flexible_action", activeTurnNumber: 1 } } });
      expect(await storedStyle(campaignId)).toBe("flexible_action");
    });

    it("refuses a Storyteller to Game change after the first accepted turn", async () => {
      const { adapters, campaignId, scope } = await lockedFixture("flexible_scene", 1);
      const result = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
        turnControlStyle: "flexible_action", expectedTurnControlStyle: "flexible_scene", expectedActiveTurnNumber: 1, expectedStateRevision: 0
      }));
      expect(result).toMatchObject({ ok: false, failure: { reason: "play_mode_locked" } });
      expect(await storedStyle(campaignId)).toBe("flexible_scene");
    });

    it("allows Action only to Flexible after the first accepted turn", async () => {
      const { adapters, campaignId, scope } = await lockedFixture("action_only", 1);
      const updated = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
        turnControlStyle: "flexible_action", expectedTurnControlStyle: "action_only", expectedActiveTurnNumber: 1, expectedStateRevision: 0
      })));
      expect(updated.turnControlStyle).toBe("flexible_action");
      expect(await storedStyle(campaignId)).toBe("flexible_action");
      expect((await pool.query("SELECT event_type FROM activity_events WHERE campaign_id=$1 AND event_type='campaign_turn_control_style_changed'", [campaignId])).rows).toHaveLength(1);
    });

    it("allows a Play Mode change before the first turn", async () => {
      const { adapters, campaignId, scope } = await lockedFixture("flexible_action", 0);
      const updated = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
        turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
      })));
      expect(updated.turnControlStyle).toBe("flexible_scene");
      expect(await storedStyle(campaignId)).toBe("flexible_scene");
    });

    it("checks the lock before the fences", async () => {
      const { adapters, scope } = await lockedFixture("flexible_action", 1);
      const result = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, { turnControlStyle: "flexible_scene" }));
      expect(result).toMatchObject({ ok: false, failure: { reason: "play_mode_locked" } });
    });
  });

  it("preserves mechanics, pending state, history, and revision across Action to Story to Action", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Direction preservation world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Direction preservation version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Direction preservation campaign");
    const state = {
      rpgStats: [{ id: "health", name: "Health", value: 37 }],
      eventTriggers: [{ id: "alarm", name: "Alarm", value: "armed" }],
      pendingEventTriggers: [{ id: "arrival", timing: "before", condition: "arrive" }]
    };
    await pool.query(
      "UPDATE campaign_state SET rpg_stats=$2::jsonb, event_triggers=$3::jsonb, pending_event_triggers=$4::jsonb WHERE campaign_id=$1",
      [campaign.created.id, JSON.stringify(state.rpgStats), JSON.stringify(state.eventTriggers), JSON.stringify(state.pendingEventTriggers)]
    );
    await pool.query(
      "INSERT INTO turns (owner_user_id,campaign_id,turn_number,narration) VALUES ($1,$2,1,'Existing accepted history.')",
      [ownerUserId, campaign.created.id]
    );
    const before = (await pool.query("SELECT rpg_stats,event_triggers,pending_event_triggers,revision FROM campaign_state WHERE campaign_id=$1", [campaign.created.id])).rows[0];
    const historyBefore = await pool.query("SELECT turn_number,narration FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [campaign.created.id]);
    const scope = { ownerUserId, campaignId: campaign.created.id };
    const story = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
      turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
    })));
    expect(story.turnControlStyle).toBe("flexible_scene");
    const action = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
      turnControlStyle: "flexible_action", expectedTurnControlStyle: "flexible_scene", expectedActiveTurnNumber: 0, expectedStateRevision: 0
    })));
    expect(action.turnControlStyle).toBe("flexible_action");
    expect((await pool.query("SELECT rpg_stats,event_triggers,pending_event_triggers,revision FROM campaign_state WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toEqual(before);
    expect((await pool.query("SELECT turn_number,narration FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [campaign.created.id])).rows).toEqual(historyBefore.rows);
  });

  it("invalidates only the changed campaign model chains and scopes its activity audit", async () => {
    const adapters = createAdapters();
    const ownWorld = await createFixtureWorld(adapters, "Own chain world");
    const ownVersion = await publishFixtureWorld(adapters, ownWorld.created.id, ownWorld.created.draftRevision, "Own chain version");
    const changedCampaign = await createFixtureCampaign(adapters, ownVersion.worldVersionId, "Changed chain campaign");
    const untouchedCampaign = await createFixtureCampaign(adapters, ownVersion.worldVersionId, "Untouched chain campaign");
    const foreignOwner = (await pool.query<{ id: string }>("INSERT INTO users (display_name,status) VALUES ($1,'active') RETURNING id", [`Foreign chain owner ${crypto.randomUUID()}`])).rows[0]!.id;
    const foreignWorld = await createFixtureWorld(adapters, "Foreign chain world", foreignOwner);
    const foreignVersion = await publishFixtureWorld(adapters, foreignWorld.created.id, foreignWorld.created.draftRevision, "Foreign chain version", foreignOwner);
    const foreignCampaign = await createFixtureCampaign(adapters, foreignVersion.worldVersionId, "Foreign chain campaign", foreignOwner);
    const ownProvider = (await pool.query<{ id: string }>(`INSERT INTO provider_profiles (owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES ($1,$2,'openai_compatible','text','http://provider.test','test-model') RETURNING id`, [ownerUserId, `Own chain provider ${crypto.randomUUID()}`])).rows[0]!.id;
    const foreignProvider = (await pool.query<{ id: string }>(`INSERT INTO provider_profiles (owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES ($1,$2,'openai_compatible','text','http://provider.test','test-model') RETURNING id`, [foreignOwner, `Foreign chain provider ${crypto.randomUUID()}`])).rows[0]!.id;
    const insertChain = async (chainOwner: string, campaignId: string, worldVersionId: string, providerId: string, fingerprint: string) => {
      await pool.query(`INSERT INTO model_chains (owner_user_id,campaign_id,world_version_id,provider_profile_id,model,endpoint_identity,prompt_protocol_version,context_fingerprint,previous_response_id) VALUES ($1,$2,$3,$4,'test-model','provider.test','story-v1',$5,$6)`, [chainOwner,campaignId,worldVersionId,providerId,fingerprint,`response-${fingerprint}`]);
    };
    await insertChain(ownerUserId, changedCampaign.created.id, ownVersion.worldVersionId, ownProvider, "changed");
    await insertChain(ownerUserId, untouchedCampaign.created.id, ownVersion.worldVersionId, ownProvider, "untouched");
    await insertChain(foreignOwner, foreignCampaign.created.id, foreignVersion.worldVersionId, foreignProvider, "foreign");

    unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, { ownerUserId, campaignId: changedCampaign.created.id }, {
      turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
    })));
    for (const [campaignId, expected] of [[changedCampaign.created.id, 0], [untouchedCampaign.created.id, 1], [foreignCampaign.created.id, 1]] as const) {
      expect((await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM model_chains WHERE campaign_id=$1", [campaignId])).rows[0]!.count).toBe(expected);
    }
    expect((await pool.query("SELECT owner_user_id,campaign_id,event_type,details FROM activity_events WHERE event_type='campaign_turn_control_style_changed' ORDER BY created_at", [])).rows).toEqual([expect.objectContaining({ owner_user_id: ownerUserId, campaign_id: changedCampaign.created.id, event_type: "campaign_turn_control_style_changed", details: expect.objectContaining({ fromTurnControlStyle: "flexible_action", toTurnControlStyle: "flexible_scene" }) })]);
  });

  it("blocks each unresolved generation status but permits an unchanged-style compatible save", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Unresolved style world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Unresolved style version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Unresolved style campaign");
    const provider = (await pool.query<{ id: string }>(`INSERT INTO provider_profiles (owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES ($1,$2,'openai_compatible','text','http://provider.test','test-model') RETURNING id`, [ownerUserId, `Style fence provider ${crypto.randomUUID()}`])).rows[0]!.id;
    const pending = [{ id: "pending", condition: "still waiting" }];
    await pool.query("UPDATE campaign_state SET pending_event_triggers=$2::jsonb WHERE campaign_id=$1", [campaign.created.id, JSON.stringify(pending)]);
    const scope = { ownerUserId, campaignId: campaign.created.id };
    for (const status of ["queued", "replacement_queued", "assessing", "generating", "validating", "committing", "recoverable"]) {
      const job = await pool.query<{ id: string }>(`INSERT INTO generation_jobs (owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status,prompt_protocol_version,prompt_snapshot) VALUES ($1,$2,$3,$4,1,'Wait',$5,'story-v1','{}'::jsonb) RETURNING id`, [ownerUserId,campaign.created.id,provider,crypto.randomUUID(),status]);
      const before = (await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0];
      const blocked = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, { turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0 }));
      expect(blocked, status).toMatchObject({ ok: false, failure: { reason: "generation_in_progress", details: { unresolvedGenerationStatuses: [status] } } });
      expect((await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual(before);
      expect((await pool.query("SELECT pending_event_triggers FROM campaign_state WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toEqual({ pending_event_triggers: pending });
      await pool.query("DELETE FROM generation_jobs WHERE id=$1", [job.rows[0]!.id]);
    }
    await pool.query(`INSERT INTO generation_jobs (owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status,prompt_protocol_version,prompt_snapshot) VALUES ($1,$2,$3,$4,1,'Wait','queued','story-v1','{}'::jsonb)`, [ownerUserId,campaign.created.id,provider,crypto.randomUUID()]);
    const saved = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, { title: "Compatible title save", turnControlStyle: "flexible_action" })));
    expect(saved.title).toBe("Compatible title save");
    expect(saved.turnControlStyle).toBe("flexible_action");
    expect((await pool.query("SELECT pending_event_triggers FROM campaign_state WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toEqual({ pending_event_triggers: pending });
  });

  it("serializes production enqueue with style settings in both lock orders", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Settings enqueue ordering world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Settings enqueue ordering version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Settings enqueue ordering campaign");
    // This fixture verifies legacy enqueue/style locking, independently of memory review.
    await clearStoryMemoryEnrollment(pool, { ownerUserId, campaignId: campaign.created.id });
    const provider = (await pool.query<{ id: string }>(`INSERT INTO provider_profiles (owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES ($1,$2,'openai_compatible','text','http://provider.test','test-model') RETURNING id`, [ownerUserId, `Settings enqueue provider ${crypto.randomUUID()}`])).rows[0]!.id;
    const generation = createApiGenerationApplication(pool);
    const scope = { ownerUserId, campaignId: campaign.created.id };
    const enqueue = (key: string) => generation.enqueueAppend(scope, generationRequestSchema.parse({
      action: "Continue the scene.", providerProfileId: provider, idempotencyKey: key,
      requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit",
      context: { budgetTokens: 32_000, compression: "auto", recentTurns: 8 }
    }));
    const lockWaits = async (minimum: number) => {
      for (let attempt = 0; attempt < 1_000; attempt += 1) {
        const result = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (result.rows[0]!.count >= minimum) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw new Error("expected PostgreSQL lock waiter was not observed");
    };

    const advisoryKey = 907_942;
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_lock($1)", [advisoryKey]);
      await pool.query(`CREATE OR REPLACE FUNCTION block_style_change_for_enqueue_ordering() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${advisoryKey}); RETURN NEW; END $$`);
      await pool.query("CREATE TRIGGER style_change_enqueue_ordering BEFORE UPDATE OF turn_control_style ON campaigns FOR EACH ROW EXECUTE FUNCTION block_style_change_for_enqueue_ordering()");
      const styleFirst = adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
        turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
      }));
      await lockWaits(1);
      const queuedBehindStyle = enqueue(crypto.randomUUID());
      await lockWaits(2);
      expect((await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM generation_jobs WHERE campaign_id=$1", [campaign.created.id])).rows[0]!.count).toBe(0);
      await holder.query("SELECT pg_advisory_unlock($1)", [advisoryKey]);
      await holder.query("COMMIT");
      expect((await styleFirst).ok).toBe(true);
      expect((await queuedBehindStyle).status).toBe("queued");
      expect((await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ turn_control_style: "flexible_scene" });
      expect((await pool.query("SELECT count(*)::int AS count FROM generation_jobs WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toEqual({ count: 1 });
      expect((await pool.query("SELECT generation_policy, requested_input_mode, resolved_input_mode, input_mode_source FROM generation_jobs WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toMatchObject({
        generation_policy: { playMode: "story_only", turnControlStyle: "flexible_scene" },
        requested_input_mode: "scene", resolved_input_mode: "scene", input_mode_source: "explicit"
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      await pool.query("DROP TRIGGER IF EXISTS style_change_enqueue_ordering ON campaigns");
      await pool.query("DROP FUNCTION IF EXISTS block_style_change_for_enqueue_ordering()");
    }

    await pool.query("DELETE FROM generation_jobs WHERE campaign_id=$1", [campaign.created.id]);
    await pool.query("UPDATE campaigns SET turn_control_style='flexible_action' WHERE id=$1", [campaign.created.id]);
    const enqueueHolder = await pool.connect();
    try {
      await enqueueHolder.query("BEGIN");
      await enqueueHolder.query("SELECT id FROM campaigns WHERE id=$1 FOR UPDATE", [campaign.created.id]);
      const enqueueFirst = enqueue(crypto.randomUUID());
      await lockWaits(1);
      const styleBehindEnqueue = adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(transaction, scope, {
        turnControlStyle: "flexible_scene", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
      }));
      await lockWaits(2);
      await enqueueHolder.query("COMMIT");
      expect((await enqueueFirst).status).toBe("queued");
      expect(await styleBehindEnqueue).toMatchObject({ ok: false, failure: { reason: "generation_in_progress", details: { unresolvedGenerationStatuses: ["queued"] } } });
      expect((await pool.query("SELECT turn_control_style FROM campaigns WHERE id=$1", [campaign.created.id])).rows[0]).toEqual({ turn_control_style: "flexible_action" });
      expect((await pool.query("SELECT count(*)::int AS count FROM generation_jobs WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toEqual({ count: 1 });
      expect((await pool.query("SELECT generation_policy, requested_input_mode, resolved_input_mode, input_mode_source FROM generation_jobs WHERE campaign_id=$1", [campaign.created.id])).rows[0]).toMatchObject({
        generation_policy: { playMode: "legacy", turnControlStyle: "flexible_action" },
        requested_input_mode: "scene", resolved_input_mode: "scene", input_mode_source: "explicit"
      });
    } finally {
      await enqueueHolder.query("ROLLBACK").catch(() => undefined);
      enqueueHolder.release();
    }
  });
  it("rejects malformed generation policies on both persisted job and turn rows", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Policy validation world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Policy validation version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Policy validation campaign");
    const provider = (await pool.query<{ id: string }>(`INSERT INTO provider_profiles (owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES ($1,$2,'openai_compatible','text','http://provider.test','test-model') RETURNING id`, [ownerUserId, `Policy validation provider ${crypto.randomUUID()}`])).rows[0]!.id;
    const job = (await pool.query<{ id: string }>(`INSERT INTO generation_jobs (owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status,prompt_protocol_version,prompt_snapshot) VALUES ($1,$2,$3,$4,1,'Wait','recoverable','story-v1','{}'::jsonb) RETURNING id`, [ownerUserId,campaign.created.id,provider,crypto.randomUUID()])).rows[0]!.id;
    const policy = { version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1", prompts: { systemSupplement: "Story only.", systemSupplementHash: "system-hash", choiceRepairSystem: "Repair choices.", choiceRepairSystemHash: "repair-hash" } };
    await pool.query("UPDATE generation_jobs SET generation_policy=$2::jsonb WHERE id=$1", [job,JSON.stringify(policy)]);
    const turn = (await pool.query<{ id: string }>("INSERT INTO turns (owner_user_id,campaign_id,turn_number,narration,generation_policy) VALUES ($1,$2,1,'A quiet opening.',$3::jsonb) RETURNING id", [ownerUserId,campaign.created.id,JSON.stringify(policy)])).rows[0]!.id;
    for (const malformed of [{ ...policy, version: "1" }, { ...policy, prompts: { ...policy.prompts, choiceRepairSystem: null } }, { ...policy, prompts: { systemSupplement: "Story only." } }, { ...policy, turnControlStyle: "flexible_action" }, { version: 1, playMode: "legacy", turnControlStyle: "flexible_action", protocolVersion: "story-only-v1" }]) {
      await expect(pool.query("UPDATE generation_jobs SET generation_policy=$2::jsonb WHERE id=$1", [job,JSON.stringify(malformed)])).rejects.toMatchObject({ code: "23514" });
      await expect(pool.query("UPDATE turns SET generation_policy=$2::jsonb WHERE id=$1", [turn,JSON.stringify(malformed)])).rejects.toMatchObject({ code: "23514" });
    }
  });  it("loads and preserves mixed authored event rules before the first turn", async () => {
    const adapters = createAdapters();
    const rule = "When the gate opens, the keeper greets the traveler.";
    const structured = {
      id: "keeper-leaves", label: "Departure", timing: "after", condition: "The keeper leaves.",
      effect: "The lantern goes dark.", addTextAfter: true, triggeredCount: 0,
      lastTriggeredTurn: null, lastTriggeredAt: null
    };
    const authored = content("Opening compatibility", "Opening");
    authored.eventTriggers = [rule, structured];
    const world = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction, { ownerUserId }, { title: authored.world.title, content: authored }
    )));
    const version = await publishFixtureWorld(adapters, world.id, world.draftRevision, "Opening rules");
    const { created } = await createFixtureCampaign(adapters, version.worldVersionId, "Opening campaign");
    const campaignId = created.id;
    const scope = { ownerUserId, campaignId };
    const authority = createPostgresCampaignAuthorityAdapters(pool, { memory: {} as never, turnPages: {} as never });
    const expected = [{
      id: "world-event-1", label: "World event 1", timing: "before", condition: rule, effect: rule,
      addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
    }, structured];
    const sync = await authority.transaction.read((transaction) => authority.sync.readCampaignSyncSnapshot(transaction, scope));
    expect(sync.projection.world.firstAction).toBe(authored.world.firstAction);
    expect(sync.projection.campaign.activeTurnNumber).toBe(0);
    expect(sync.projection.playerConfig.eventTriggers).toEqual(expected);
    for (const turnNumber of [undefined, 0]) {
      const runtime = await authority.transaction.read((transaction) => authority.state.getCampaignRuntimeState(transaction, scope, turnNumber));
      expect(runtime.eventTriggers).toEqual(expected);
    }
    const stored = await pool.query("SELECT event_triggers, initial_state_snapshot FROM campaign_state WHERE campaign_id=$1", [campaignId]);
    expect(stored.rows[0].event_triggers).toEqual(expected);
    expect(stored.rows[0].initial_state_snapshot.eventTriggers).toEqual(expected);
    expect((await pool.query("SELECT content FROM world_versions WHERE id=$1", [version.worldVersionId])).rows[0].content.eventTriggers).toEqual([rule, structured]);
    expect((await pool.query("SELECT count(*)::int AS count FROM turns WHERE campaign_id=$1", [campaignId])).rows[0].count).toBe(0);
    await expect(authority.transaction.read((transaction) => authority.sync.readCampaignSyncSnapshot(
      transaction, { ownerUserId: crypto.randomUUID(), campaignId }
    ))).rejects.toMatchObject({ kind: "not_found" });

    // An already-created zero-turn campaign must also load without a data migration.
    await pool.query("UPDATE campaign_state SET event_triggers=$2, initial_state_snapshot=jsonb_set(initial_state_snapshot,'{eventTriggers}',$2::jsonb) WHERE campaign_id=$1", [campaignId, JSON.stringify([rule, structured])]);
    const legacySync = await authority.transaction.read((transaction) => authority.sync.readCampaignSyncSnapshot(transaction, scope));
    expect(legacySync.projection.playerConfig.eventTriggers).toEqual(expected);
    const initial = await authority.transaction.read((transaction) => authority.state.getCampaignRuntimeState(transaction, scope, 0));
    expect(initial.eventTriggers).toEqual(expected);
    expect((await pool.query("SELECT event_triggers FROM campaign_state WHERE campaign_id=$1", [campaignId])).rows[0].event_triggers).toEqual([rule, structured]);
  });

  it("rejects unsupported event rules before creating any campaign rows", async () => {
    const adapters = createAdapters();
    const authored = content("Invalid opening rules", "Invalid");
    authored.eventTriggers = [42];
    const world = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction, { ownerUserId }, { title: authored.world.title, content: authored }
    )));
    const version = await publishFixtureWorld(adapters, world.id, world.draftRevision, "Invalid rule");
    const summary = await adapters.transaction.read((transaction) => adapters.campaigns.getWorldVersionPlayableCharacterSummary(
      transaction, { ownerUserId, worldVersionId: version.worldVersionId }
    ));
    expect(summary.readiness).toMatchObject({ ready: false, issues: [{ code: "invalid-event-rule", eventIndex: 0 }] });
    const result = await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(transaction, { ownerUserId }, {
      worldVersionId: version.worldVersionId, title: "Invalid campaign", storyLengthProfile: "standard",
      storyContextBudgetTokens: 32_000, turnControlStyle: "flexible_action"
    }));
    expect(result).toMatchObject({ ok: false, failure: { reason: "invalid_transition", details: { issues: summary.readiness.issues } } });
    expect((await pool.query("SELECT count(*)::int AS count FROM campaigns WHERE world_version_id=$1", [version.worldVersionId])).rows[0].count).toBe(0);
  });

  it("requires a selection for multiple playable characters without inserting a campaign", async () => {
    const adapters = createAdapters();
    const authored = content("Two character world", "First");
    authored.playableCharacters.push({ ...authored.playableCharacters[0]!, id: "second", name: "Second", characterText: "Second guidance", rpgStats: [], defaultTriggers: [] });
    const world = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction, { ownerUserId }, { title: authored.world.title, content: authored }
    )));
    const version = await publishFixtureWorld(adapters, world.id, world.draftRevision, "Two characters");
    const request = { worldVersionId: version.worldVersionId, title: "Selection campaign", storyLengthProfile: "standard" as const,
      storyContextBudgetTokens: 32_000 as const, turnControlStyle: "flexible_action" as const };
    const missing = await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(transaction, { ownerUserId }, request));
    expect(missing).toMatchObject({ ok: false, failure: { reason: "invalid_transition", details: { selectionIssue: "required" } } });
    const unknown = await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(transaction, { ownerUserId }, { ...request, selectedCharacterId: "absent" }));
    expect(unknown).toMatchObject({ ok: false, failure: { reason: "invalid_transition", details: { selectionIssue: "unknown" } } });
    expect((await pool.query("SELECT count(*)::int AS count FROM campaigns WHERE world_version_id=$1", [version.worldVersionId])).rows[0].count).toBe(0);
    const selected = await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(transaction, { ownerUserId }, { ...request, selectedCharacterId: "second" }));
    expect(selected).toMatchObject({ ok: true, value: { selectedCharacterId: "second" } });
  });

  it("createCampaign creates the cast state and the Starting Character cast row", async () => {
    const adapters = createAdapters();
    const authored = content("Starting character cast row", "Starting");
    authored.playableCharacters[0]!.profile = characterProfileSchema.parse({ story: { role: "courier" } });
    const world = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction, { ownerUserId }, { title: authored.world.title, content: authored }
    )));
    const version = await publishFixtureWorld(adapters, world.id, world.draftRevision, "Starting row");
    const created = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(transaction, { ownerUserId }, {
      worldVersionId: version.worldVersionId, title: "Starting row campaign", storyLengthProfile: "standard",
      storyContextBudgetTokens: 32_000, turnControlStyle: "flexible_action"
    })));
    const rows = (await pool.query<{ selected: string | null }>(
      `SELECT origin->>'selectedCharacterId' AS selected FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist'`, [created.id])).rows;
    expect(rows).toHaveLength(1);
    const campaign = (await pool.query<{ selected_character_id: string | null }>("SELECT selected_character_id FROM campaigns WHERE id=$1", [created.id])).rows[0]!;
    expect(rows[0]!.selected).toBe(campaign.selected_character_id);
    expect(campaign.selected_character_id).not.toBeNull();
    expect((await pool.query("SELECT 1 FROM campaign_cast_state WHERE campaign_id=$1", [created.id])).rowCount).toBe(1);
    // Creation seeds revision 1 in the journal, with one edit record.
    const seeded = (await pool.query(`SELECT starting.character_profile_revision AS revision, starting.character_profile=item->'command'->'campaignProfile' AS same,
        item->'command'->>'editSource' AS source, e.effective_turn_number AS turn,
        (SELECT count(*)::int FROM campaign_character_profile_edits WHERE campaign_id=c.id) AS edits,
        (SELECT count(*)::int FROM activity_events WHERE campaign_id=c.id AND event_type='campaign_character_profile_updated') AS updates
      FROM campaigns c JOIN campaign_starting_profiles starting ON starting.campaign_id=c.id JOIN campaign_cast_events e ON e.campaign_id=c.id, jsonb_array_elements(e.payload) item WHERE c.id=$1 AND item->'command'->>'kind'='set_starting_profile'`, [created.id])).rows;
    expect(seeded).toEqual([{ revision: 1, same: true, source: "world_version_seed", turn: 0, edits: 1, updates: 0 }]);
    // The same event turns the automatic portrait on.
    expect((await pool.query("SELECT array_agg(item->'command'->>'kind') AS kinds FROM campaign_cast_events e, jsonb_array_elements(e.payload) item WHERE e.campaign_id=$1 GROUP BY e.id", [created.id])).rows)
      .toEqual([{ kinds: ["set_starting_profile", "set_automation"] }]);
  });

  it("creates from historical named event rules and retains the published version", async () => {
    const adapters = createAdapters();
    const authored = content("Historical opening rules", "Historical");
    const legacyRule = { id: "arrival", name: "Arrival", trigger_condition: "A traveler arrives.", effect: "Open the gate." };
    const actionRule = { id: "alarm", name: "Alarm", condition: "The bell rings.", action: "The guards arrive.", cooldownTurns: 3 };
    authored.eventTriggers = [legacyRule, actionRule];
    const world = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction, { ownerUserId }, { title: authored.world.title, content: authored }
    )));
    const version = await publishFixtureWorld(adapters, world.id, world.draftRevision, "Historical rules");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Historical campaign");
    expect((await pool.query("SELECT event_triggers FROM campaign_state WHERE campaign_id=$1", [campaign.created.id])).rows[0].event_triggers)
      .toMatchObject([{ id: "arrival", label: "Arrival", timing: "before", condition: "A traveler arrives.", effect: "Open the gate." },
        { id: "alarm", label: "Alarm", timing: "before", condition: "The bell rings.", effect: "The guards arrive." }]);
    expect((await pool.query("SELECT content FROM world_versions WHERE id=$1", [version.worldVersionId])).rows[0].content.eventTriggers)
      .toEqual([legacyRule, actionRule]);
  });

  it("creates and lists raw-Date worlds only inside the explicit owner scope", async () => {
    const foreignOwner = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, status) VALUES ($1, 'active') RETURNING id",
      [`Foreign world owner ${crypto.randomUUID()}`]
    );
    const foreignOwnerUserId = foreignOwner.rows[0]!.id;
    const adapters = createAdapters();
    const ownTitle = `Adapter world ${crypto.randomUUID()}`;
    const foreignTitle = `Foreign adapter world ${crypto.randomUUID()}`;

    const own = await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction,
      { ownerUserId },
      { title: ownTitle, content: content(ownTitle, "Owned") }
    ));
    const foreign = await adapters.transaction.command((transaction) => adapters.worlds.createWorld(
      transaction,
      { ownerUserId: foreignOwnerUserId },
      { title: foreignTitle, content: content(foreignTitle, "Foreign") }
    ));

    expect(own.ok).toBe(true);
    expect(foreign.ok).toBe(true);
    if (!own.ok || !foreign.ok) throw new Error("world fixture creation failed");
    expect(own.value.createdAt).toBeInstanceOf(Date);
    expect(own.value.updatedAt).toBeInstanceOf(Date);

    const listed = await adapters.transaction.read((transaction) => adapters.worlds.listWorlds(
      transaction,
      { ownerUserId }
    ));

    expect(listed.worlds.map((world) => world.id)).toContain(own.value.id);
    expect(listed.worlds.map((world) => world.id)).not.toContain(foreign.value.id);
    expect(listed.worlds.find((world) => world.id === own.value.id)?.createdAt).toBeInstanceOf(Date);

    await expect(adapters.transaction.read((transaction) => adapters.worlds.getWorld(
      transaction,
      { ownerUserId: foreignOwnerUserId, worldId: own.value.id }
    ))).rejects.toMatchObject({ reason: "world_not_found" });
    const foreignMutation = await adapters.transaction.command((transaction) => adapters.worlds.updateWorldStatus(
      transaction,
      { ownerUserId: foreignOwnerUserId, worldId: own.value.id },
      { status: "archived" }
    ));
    expect(foreignMutation).toMatchObject({ ok: false, failure: { reason: "world_not_found" } });
    const foreignDeletion = await adapters.transaction.command((transaction) => adapters.worlds.deleteWorld(
      transaction,
      { ownerUserId: foreignOwnerUserId, worldId: own.value.id },
      { confirmation: "DELETE", expectedTitle: ownTitle }
    ));
    expect(foreignDeletion).toMatchObject({ ok: false, failure: { reason: "world_not_found" } });
  });

  it("rolls back repository writes when the caller-owned command transaction fails", async () => {
    const adapters = createAdapters();
    const title = `Rolled back adapter world ${crypto.randomUUID()}`;

    await expect(adapters.transaction.command(async (transaction) => {
      const created = await adapters.worlds.createWorld(
        transaction,
        { ownerUserId },
        { title, content: content(title, "Rollback") }
      );
      expect(created.ok).toBe(true);
      throw new Error("synthetic caller failure");
    })).rejects.toThrow("synthetic caller failure");

    const persisted = await pool.query(
      "SELECT id FROM worlds WHERE owner_user_id = $1 AND title = $2",
      [ownerUserId, title]
    );
    expect(persisted.rowCount).toBe(0);
  });

  it("keeps photo assignment gated on world creation and standalone import", async () => {
    const adapters = createAdapters();
    const title = `Photo creation gate ${crypto.randomUUID()}`;
    const supplied = content(title, "Created");
    supplied.playableCharacters[0]!.photoAssetId = crypto.randomUUID();
    const created = unwrap(await adapters.transaction.command((transaction) =>
      adapters.worlds.createWorld(transaction, { ownerUserId }, { title, content: supplied })));
    const imported = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.importWorld(transaction, { ownerUserId },
      { sourceName: "world.json", worldExport: { format: "infinite-quest-world", formatVersion: 1, title, content: supplied } })));
    const rows = await pool.query(
      `SELECT content FROM world_drafts WHERE world_id IN ($1,$2)
       UNION ALL SELECT content FROM world_versions WHERE world_id=$2`, [created.id, imported.worldId]);
    expect(rows.rowCount).toBe(3);
    for (const row of rows.rows) expect(row.content.playableCharacters[0]).not.toHaveProperty("photoAssetId");
    // A stored link without a world_version_asset binding is not authority.
    await pool.query(
      `UPDATE world_drafts SET content=jsonb_set(content,'{playableCharacters,0,photoAssetId}',to_jsonb($2::text),true) WHERE world_id=$1`,
      [created.id, crypto.randomUUID()]);
    await publishFixtureWorld(adapters, created.id, created.draftRevision, "Unbound photo stripped");
    const version = await pool.query("SELECT content FROM world_versions WHERE world_id=$1", [created.id]);
    expect(version.rows[0]!.content.playableCharacters[0]).not.toHaveProperty("photoAssetId");
  });

  it("preserves bound character photos through draft edits and publication", async () => {
    const adapters = createAdapters();
    const { title, created } = await createFixtureWorld(adapters, "Photo world");
    const base = content(title, "One");
    const photos = [crypto.randomUUID(), crypto.randomUUID()];
    const first = base.playableCharacters[0]!;
    const stored = { ...base, assets: photos.map((assetId) => ({ assetId, role: "world_version_asset" as const })),
      playableCharacters: [{ ...first, photoAssetId: photos[0] }, { ...first, id: "second-photo", name: "Second", photoAssetId: photos[1] }] };
    await pool.query("UPDATE world_drafts SET content=$2::jsonb WHERE world_id=$1", [created.id, JSON.stringify(stored)]);
    const changed = { ...stored, world: { ...stored.world, premise: "Revised premise" } };
    const rejected = await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(transaction,
      { ownerUserId, worldId: created.id }, { expectedRevision: created.draftRevision,
        content: { ...changed, playableCharacters: changed.playableCharacters.map((character, index) => index === 0 ? { ...character, photoAssetId: crypto.randomUUID() } : character) } }));
    expect(rejected.ok).toBe(false);
    // A legacy editor omits photos and may reorder the roster before saving.
    const olderClient = { ...changed, playableCharacters: changed.playableCharacters.slice().reverse()
      .map(({ photoAssetId: _photo, ...character }) => character) };
    const saved = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(transaction,
      { ownerUserId, worldId: created.id }, { expectedRevision: created.draftRevision, content: olderClient })));
    expect(saved.content.playableCharacters.map((character) => character.photoAssetId)).toEqual([photos[1], photos[0]]);
    await publishFixtureWorld(adapters, created.id, saved.revision, "Preserved photos");
    const result = await pool.query<{ content: typeof stored }>("SELECT content FROM world_versions WHERE world_id=$1", [created.id]);
    expect(result.rows[0]!.content.playableCharacters.map((character) => character.photoAssetId)).toEqual([photos[1], photos[0]]);
  });

  it("removes a photo with null or with its character, keeps the asset list in step, and refuses a picture the owner does not have", async () => {
    const adapters = createAdapters();
    const { title, created } = await createFixtureWorld(adapters, "Photo refusal world");
    const base = content(title, "One");
    const photos = [crypto.randomUUID(), crypto.randomUUID()];
    const first = base.playableCharacters[0]!;
    const stored = { ...base, assets: photos.map((assetId) => ({ assetId, role: "world_version_asset" as const })),
      playableCharacters: [{ ...first, photoAssetId: photos[0] }, { ...first, id: "second-photo", name: "Second", photoAssetId: photos[1] }] };
    await pool.query("UPDATE world_drafts SET content=$2::jsonb WHERE world_id=$1", [created.id, JSON.stringify(stored)]);
    const storedDraft = async () => (await pool.query<{ revision: number; content: typeof stored }>(
      "SELECT revision,content FROM world_drafts WHERE world_id=$1", [created.id])).rows[0]!;
    const before = await storedDraft();
    const save = (next: typeof stored) => adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(transaction,
      { ownerUserId, worldId: created.id }, { expectedRevision: before.revision, content: next }));
    const changes = {
      changed: { ...stored, playableCharacters: stored.playableCharacters.map((character, index) => index === 1 ? { ...character, photoAssetId: crypto.randomUUID() } : character) },
      cleared: { ...stored, playableCharacters: stored.playableCharacters.map((character, index) => index === 1 ? { ...character, photoAssetId: null } : character) },
      unbound: { ...stored, assets: stored.assets.filter((asset) => asset.assetId !== photos[1]) }
    };
    expect(await save(changes.changed as typeof stored)).toEqual({ ok: false, failure: { reason: "invalid_transition", details: { worldId: created.id,
      issues: [{ code: "photo_unavailable", message: expect.any(String), characterIndex: 1, field: "photoAssetId" }] } } });
    expect(await storedDraft()).toEqual(before);
    const restore = () => pool.query("UPDATE world_drafts SET content=$2::jsonb,revision=$3 WHERE world_id=$1", [created.id, JSON.stringify(stored), before.revision]);
    const unbound = unwrap(await save(changes.unbound as typeof stored));
    expect([unbound.content.playableCharacters[1]!.photoAssetId, unbound.content.assets]).toEqual([photos[1], stored.assets]);
    await restore();
    const cleared = unwrap(await save(changes.cleared as typeof stored));
    expect(cleared.content.playableCharacters[1]).not.toHaveProperty("photoAssetId");
    expect(cleared.content.assets).toEqual([stored.assets[0]]);
    await restore();
    // Removing the character removes its photo association; the remaining character keeps its own.
    const deleted = unwrap(await save({ ...stored, playableCharacters: [stored.playableCharacters[0]!] }));
    expect(deleted.content.playableCharacters.map((character) => [character.id, character.photoAssetId])).toEqual([[first.id, photos[0]]]);
    expect((await storedDraft()).content.playableCharacters.map((character) => character.photoAssetId)).toEqual([photos[0]]);
    expect((await storedDraft()).content.assets).toEqual([stored.assets[0]]);
  });

  it("stores a client-supplied pointOfViewEligible on world creation and standalone import carries it", async () => {
    const adapters = createAdapters();
    const title = `Point of view creation gate ${crypto.randomUUID()}`;
    const supplied = content(title, "Created");
    supplied.playableCharacters[0]!.pointOfViewEligible = false;
    const created = unwrap(await adapters.transaction.command((transaction) =>
      adapters.worlds.createWorld(transaction, { ownerUserId }, { title, content: supplied })));
    expect((created.draftContent as { playableCharacters: Array<{ pointOfViewEligible?: boolean }> }).playableCharacters[0]!.pointOfViewEligible).toBe(false);
    const draft = await pool.query("SELECT content FROM world_drafts WHERE world_id=$1", [created.id]);
    expect(draft.rows[0]!.content.playableCharacters[0].pointOfViewEligible).toBe(false);
    const imported = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.importWorld(transaction, { ownerUserId },
      { sourceName: "world.json", worldExport: { format: "infinite-quest-world", formatVersion: 1, title, content: supplied } })));
    const importedRows = await pool.query(
      `SELECT content FROM world_drafts WHERE world_id=$1 UNION ALL SELECT content FROM world_versions WHERE world_id=$1`, [imported.worldId]);
    expect(importedRows.rowCount).toBe(2);
    for (const row of importedRows.rows) expect(row.content.playableCharacters[0].pointOfViewEligible).toBe(false);
  });

  it("stores pointOfViewEligible sent on a draft update and keeps the stored value by roster id when the key is omitted", async () => {
    const adapters = createAdapters();
    const { title, created } = await createFixtureWorld(adapters, "Point of view draft world");
    const base = content(title, "One");
    const first = base.playableCharacters[0]!;
    const stored = { ...base, playableCharacters: [{ ...first, pointOfViewEligible: false }, { ...first, id: "second-pov", name: "Second" }] };
    await pool.query("UPDATE world_drafts SET content=$2::jsonb WHERE world_id=$1", [created.id, JSON.stringify(stored)]);
    // The client reorders the roster, omits the key on the first entry (keeps false) and sends it for the second.
    const { pointOfViewEligible: _omitted, ...firstWithoutKey } = stored.playableCharacters[0]!;
    const supplied = { ...stored, world: { ...stored.world, premise: "Revised premise" },
      playableCharacters: [{ ...stored.playableCharacters[1]!, pointOfViewEligible: true }, firstWithoutKey] };
    const saved = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(transaction,
      { ownerUserId, worldId: created.id }, { expectedRevision: created.draftRevision, content: supplied })));
    const expectStored = (characters: ReadonlyArray<Record<string, unknown>>) => {
      expect(characters.map((character) => character.id)).toEqual(["second-pov", first.id]);
      expect(characters[0]!.pointOfViewEligible).toBe(true);
      expect(characters[1]!.pointOfViewEligible).toBe(false);
    };
    expectStored(saved.content.playableCharacters);
    const draft = await pool.query("SELECT content FROM world_drafts WHERE world_id=$1", [created.id]);
    expect(draft.rows[0]!.content.world.premise).toBe("Revised premise");
    expectStored(draft.rows[0]!.content.playableCharacters);
    await publishFixtureWorld(adapters, created.id, saved.revision, "Preserved point of view");
    const version = await pool.query("SELECT content FROM world_versions WHERE world_id=$1", [created.id]);
    expectStored(version.rows[0]!.content.playableCharacters);
  });

  it("locks draft revisions and keeps published content immutable across status changes and forks", async () => {
    const adapters = createAdapters();
    const fixture = await createFixtureWorld(adapters, "Locked immutable world");
    const stale = await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      {
        expectedRevision: fixture.created.draftRevision + 1,
        content: content(fixture.title, "Stale")
      }
    ));
    expect(stale).toMatchObject({
      ok: false,
      failure: {
        reason: "draft_revision_changed",
        details: {
          expectedDraftRevision: fixture.created.draftRevision + 1,
          actualDraftRevision: fixture.created.draftRevision
        }
      }
    });

    const saved = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      {
        expectedRevision: fixture.created.draftRevision,
        content: content(fixture.title, "Published")
      }
    )));
    expect(saved.updatedAt).toBeInstanceOf(Date);
    const published = await publishFixtureWorld(adapters, fixture.created.id, saved.revision, "Immutable one");
    expect(published.publishedAt).toBeInstanceOf(Date);

    const nextDraft = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      {
        expectedRevision: saved.revision,
        content: content(fixture.title, "Unpublished")
      }
    )));
    const publishedRow = await pool.query<{ content: Record<string, any> }>(
      "SELECT content FROM world_versions WHERE id = $1 AND owner_user_id = $2",
      [published.worldVersionId, ownerUserId]
    );
    expect(publishedRow.rows[0]?.content.world.backgroundStory).toBe("Background Published");

    const archived = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldStatus(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      { status: "archived" }
    )));
    expect(archived.status).toBe("archived");
    expect(archived.updatedAt).toBeInstanceOf(Date);
    const archivedEdit = await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      {
        expectedRevision: nextDraft.revision,
        content: content(fixture.title, "Forbidden")
      }
    ));
    expect(archivedEdit).toMatchObject({ ok: false, failure: { reason: "invalid_transition" } });

    const forked = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.forkWorld(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      { title: `Fork ${crypto.randomUUID()}`, sourceWorldVersionId: published.worldVersionId }
    )));
    expect(forked).toMatchObject({
      sourceWorldId: fixture.created.id,
      sourceWorldVersionId: published.worldVersionId,
      revision: 1
    });

    const detail = await adapters.transaction.read((transaction) => adapters.worlds.getWorld(
      transaction,
      { ownerUserId, worldId: fixture.created.id }
    ));
    expect(detail.versions.map((version) => version.id)).toContain(published.worldVersionId);
    expect(detail.createdAt).toBeInstanceOf(Date);
    expect(detail.versions[0]?.publishedAt).toBeInstanceOf(Date);
  });

  it("blocks referenced deletions before deleting unreferenced versions and worlds", async () => {
    const adapters = createAdapters();
    const fixture = await createFixtureWorld(adapters, "Deletion blocker world");
    const first = await publishFixtureWorld(
      adapters,
      fixture.created.id,
      fixture.created.draftRevision,
      "Deletion blocker version"
    );
    const campaign = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [ownerUserId, first.worldVersionId, `Deletion blocker campaign ${crypto.randomUUID()}`]
    );

    const blockedVersion = await adapters.transaction.command((transaction) => adapters.worlds.deleteWorldVersion(
      transaction,
      { ownerUserId, worldId: fixture.created.id, worldVersionId: first.worldVersionId },
      { confirmation: "DELETE", expectedVersionNumber: first.versionNumber }
    ));
    expect(blockedVersion).toMatchObject({
      ok: false,
      failure: { reason: "deletion_blocked", details: { blockers: ["current_campaigns:1"] } }
    });
    const blockedWorld = await adapters.transaction.command((transaction) => adapters.worlds.deleteWorld(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      { confirmation: "DELETE", expectedTitle: fixture.title }
    ));
    expect(blockedWorld).toMatchObject({
      ok: false,
      failure: { reason: "deletion_blocked", details: { blockers: ["campaigns:1"] } }
    });

    await pool.query("DELETE FROM campaigns WHERE id = $1 AND owner_user_id = $2", [campaign.rows[0]!.id, ownerUserId]);
    const deletedVersion = await adapters.transaction.command((transaction) => adapters.worlds.deleteWorldVersion(
      transaction,
      { ownerUserId, worldId: fixture.created.id, worldVersionId: first.worldVersionId },
      { confirmation: "DELETE", expectedVersionNumber: first.versionNumber }
    ));
    expect(deletedVersion).toEqual({ ok: true, value: undefined });
    const deletedWorld = await adapters.transaction.command((transaction) => adapters.worlds.deleteWorld(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      { confirmation: "DELETE", expectedTitle: fixture.title }
    ));
    expect(deletedWorld).toEqual({ ok: true, value: undefined });
    const remaining = await pool.query("SELECT id FROM worlds WHERE id = $1", [fixture.created.id]);
    expect(remaining.rowCount).toBe(0);
  });

  it("migrates a campaign only to a newer version of its current owner-scoped world", async () => {
    const adapters = createAdapters();
    const fixture = await createFixtureWorld(adapters, "Migration world");
    const first = await publishFixtureWorld(adapters, fixture.created.id, fixture.created.draftRevision, "Version one");
    const saved = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(
      transaction,
      { ownerUserId, worldId: fixture.created.id },
      { expectedRevision: first.draftRevision, content: content(fixture.title, "Two") }
    )));
    const second = await publishFixtureWorld(adapters, fixture.created.id, saved.revision, "Version two");
    const other = await createFixtureWorld(adapters, "Other migration world");
    const otherVersion = await publishFixtureWorld(adapters, other.created.id, other.created.draftRevision, "Other version");
    const campaign = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [ownerUserId, first.worldVersionId, `Migration campaign ${crypto.randomUUID()}`]
    );
    const campaignId = campaign.rows[0]!.id;
    const foreign = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, status) VALUES ($1, 'active') RETURNING id",
      [`Foreign migration owner ${crypto.randomUUID()}`]
    );
    const foreignMigration = await adapters.transaction.command((transaction) => adapters.campaigns.migrateCampaignWorldVersion(
      transaction,
      { ownerUserId: foreign.rows[0]!.id, campaignId },
      { worldVersionId: second.worldVersionId, note: "foreign scope" }
    ));
    expect(foreignMigration).toMatchObject({ ok: false, failure: { reason: "campaign_not_found" } });

    const crossWorld = await adapters.transaction.command((transaction) => adapters.campaigns.migrateCampaignWorldVersion(
      transaction,
      { ownerUserId, campaignId },
      { worldVersionId: otherVersion.worldVersionId, note: "must transfer" }
    ));
    expect(crossWorld).toMatchObject({ ok: false, failure: { reason: "world_transfer_required" } });

    const migrated = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.migrateCampaignWorldVersion(
      transaction,
      { ownerUserId, campaignId },
      { worldVersionId: second.worldVersionId, note: "explicit upgrade" }
    )));
    expect(migrated).toMatchObject({
      campaignId,
      fromWorldVersionId: first.worldVersionId,
      toWorldVersionId: second.worldVersionId,
      worldVersionNumber: 2
    });
    expect(migrated.migratedAt).toBeInstanceOf(Date);
    const persisted = await pool.query<{ world_version_id: string; migrations: number }>(
      `SELECT c.world_version_id,
              (SELECT count(*)::int FROM campaign_world_migrations WHERE campaign_id = c.id) AS migrations
         FROM campaigns c WHERE c.id = $1 AND c.owner_user_id = $2`,
      [campaignId, ownerUserId]
    );
    expect(persisted.rows[0]).toEqual({ world_version_id: second.worldVersionId, migrations: 1 });
    expect((await pool.query(
      "SELECT id FROM activity_events WHERE owner_user_id = $1 AND campaign_id = $2 AND event_type = 'campaign_world_migrated'",
      [ownerUserId, campaignId]
    )).rowCount).toBe(1);

    await pool.query(
      `INSERT INTO campaign_world_transfers (
         owner_user_id, idempotency_key, from_world_version_id, to_world_version_id,
         character_strategy, state_strategy, target_defaults_policy, source_fingerprint
       ) VALUES ($1,$2,$3,$4,'preserve_source','preserve','retain_source',$5)`,
      [ownerUserId, crypto.randomUUID(), first.worldVersionId, otherVersion.worldVersionId, "a".repeat(64)]
    );
    const auditedVersion = await adapters.transaction.command((transaction) => adapters.worlds.deleteWorldVersion(
      transaction,
      { ownerUserId, worldId: fixture.created.id, worldVersionId: first.worldVersionId },
      { confirmation: "DELETE", expectedVersionNumber: first.versionNumber }
    ));
    expect(auditedVersion).toMatchObject({
      ok: false,
      failure: {
        reason: "deletion_blocked",
        details: { blockers: ["campaign_migrations:1", "campaign_transfers:1"] }
      }
    });
  });

  it("owns the complete campaign lifecycle and playable-character reads", async () => {
    const adapters = createAdapters();
    const foreign = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, status) VALUES ($1, 'active') RETURNING id",
      [`Foreign campaign owner ${crypto.randomUUID()}`]
    );
    const foreignOwnerUserId = foreign.rows[0]!.id;
    const ownWorld = await createFixtureWorld(adapters, "Owned campaign world");
    const ownVersion = await publishFixtureWorld(
      adapters,
      ownWorld.created.id,
      ownWorld.created.draftRevision,
      "Owned campaign version"
    );
    const foreignWorld = await createFixtureWorld(adapters, "Foreign campaign world", foreignOwnerUserId);
    const foreignVersion = await publishFixtureWorld(
      adapters,
      foreignWorld.created.id,
      foreignWorld.created.draftRevision,
      "Foreign campaign version",
      foreignOwnerUserId
    );

    const ownCampaign = await createFixtureCampaign(adapters, ownVersion.worldVersionId, "Owned campaign");
    const foreignCampaign = await createFixtureCampaign(
      adapters,
      foreignVersion.worldVersionId,
      "Foreign campaign",
      foreignOwnerUserId
    );
    expect(ownCampaign.created).toMatchObject({
      status: "active",
      activeTurnNumber: 0,
      turnControlStyle: "flexible_action",
      worldId: ownWorld.created.id,
      worldVersionId: ownVersion.worldVersionId,
      selectedCharacterId: "character-one",
      selectedCharacterName: "Character One"
    });
    const state = await pool.query<{ trackers: unknown[]; rpg_stats: unknown[]; initial_state_snapshot: Record<string, unknown> }>(
      "SELECT trackers, rpg_stats, initial_state_snapshot FROM campaign_state WHERE campaign_id = $1 AND owner_user_id = $2",
      [ownCampaign.created.id, ownerUserId]
    );
    expect(state.rows[0]?.trackers).toHaveLength(2);
    expect(state.rows[0]?.rpg_stats).toHaveLength(2);
    expect(state.rows[0]?.initial_state_snapshot).toMatchObject({ scratchpad: "" });

    const listed = await adapters.transaction.read((transaction) => adapters.campaigns.listCampaigns(
      transaction,
      { ownerUserId }
    ));
    expect(listed.campaigns.map((campaign) => campaign.id)).toContain(ownCampaign.created.id);
    expect(listed.campaigns.map((campaign) => campaign.id)).not.toContain(foreignCampaign.created.id);
    expect(listed.campaigns.find((campaign) => campaign.id === ownCampaign.created.id)?.createdAt).toBeInstanceOf(Date);
    expect(listed.campaigns.find((campaign) => campaign.id === ownCampaign.created.id)?.updatedAt).toBeInstanceOf(Date);

    const characters = await adapters.transaction.read((transaction) => adapters.campaigns.listWorldVersionPlayableCharacters(
      transaction,
      { ownerUserId, worldVersionId: ownVersion.worldVersionId }
    ));
    const summary = await adapters.transaction.read((transaction) => adapters.campaigns.getWorldVersionPlayableCharacterSummary(
      transaction,
      { ownerUserId, worldVersionId: ownVersion.worldVersionId }
    ));
    expect(characters).toEqual([{ id: "character-one", name: "Character One", rpgStatCount: 1, defaultTriggerCount: 1 }]);
    expect(summary).toMatchObject({ characters, readiness: { ready: true, issues: [] } });

    const foreignCreate = await adapters.transaction.command((transaction) => adapters.campaigns.createCampaign(
      transaction,
      { ownerUserId: foreignOwnerUserId },
      {
        worldVersionId: ownVersion.worldVersionId,
        title: `Spoofed campaign ${crypto.randomUUID()}`,
        storyLengthProfile: "standard",
        storyContextBudgetTokens: 32_000,
        turnControlStyle: "flexible_action"
      }
    ));
    expect(foreignCreate).toMatchObject({ ok: false, failure: { reason: "world_version_not_found" } });
    await expect(adapters.transaction.read((transaction) => adapters.campaigns.getWorldVersionPlayableCharacterSummary(
      transaction,
      { ownerUserId: foreignOwnerUserId, worldVersionId: ownVersion.worldVersionId }
    ))).rejects.toMatchObject({ reason: "world_version_not_found" });

    const foreignUpdate = await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(
      transaction,
      { ownerUserId: foreignOwnerUserId, campaignId: ownCampaign.created.id },
      { title: "Spoofed title" }
    ));
    expect(foreignUpdate).toMatchObject({ ok: false, failure: { reason: "campaign_not_found" } });
    const updated = unwrap(await adapters.transaction.command((transaction) => adapters.campaigns.updateCampaign(
      transaction,
      { ownerUserId, campaignId: ownCampaign.created.id },
      {
        title: `${ownCampaign.title} updated`, status: "archived", storyLengthProfile: "long", turnControlStyle: "action_only",
        expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 0, expectedStateRevision: 0
      }
    )));
    expect(updated).toMatchObject({
      title: `${ownCampaign.title} updated`,
      status: "archived",
      storyLengthProfile: "long",
      turnControlStyle: "action_only"
    });
    expect(updated.updatedAt).toBeInstanceOf(Date);

    const wrongTitle = await adapters.transaction.command((transaction) => adapters.campaigns.deleteCampaign(
      transaction,
      { ownerUserId, campaignId: ownCampaign.created.id },
      { confirmation: "DELETE", expectedTitle: ownCampaign.title }
    ));
    expect(wrongTitle).toMatchObject({ ok: false, failure: { reason: "invalid_transition" } });
    const foreignDelete = await adapters.transaction.command((transaction) => adapters.campaigns.deleteCampaign(
      transaction,
      { ownerUserId: foreignOwnerUserId, campaignId: ownCampaign.created.id },
      { confirmation: "DELETE", expectedTitle: `${ownCampaign.title} updated` }
    ));
    expect(foreignDelete).toMatchObject({ ok: false, failure: { reason: "campaign_not_found" } });
    const deleted = await adapters.transaction.command((transaction) => adapters.campaigns.deleteCampaign(
      transaction,
      { ownerUserId, campaignId: ownCampaign.created.id },
      { confirmation: "DELETE", expectedTitle: `${ownCampaign.title} updated` }
    ));
    expect(deleted).toEqual({ ok: true, value: undefined });
    expect((await pool.query("SELECT id FROM campaigns WHERE id = $1", [ownCampaign.created.id])).rowCount).toBe(0);
  });

  it("defaults new world campaigns to chunked retrieval and shadow comparison without an embedding provider", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Retrieval defaults world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Retrieval defaults");
    const existing = await createFixtureCampaign(adapters, version.worldVersionId, "Existing campaign");
    await pool.query(
      `INSERT INTO campaign_memory_configs (campaign_id, owner_user_id, retrieval_implementation, retrieval_shadow_enabled)
       VALUES ($1,$2,'legacy_hybrid',false)
       ON CONFLICT (campaign_id) DO UPDATE SET retrieval_implementation = 'legacy_hybrid', retrieval_shadow_enabled = false`,
      [existing.created.id, ownerUserId]
    );

    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "New campaign");
    const configs = await pool.query(
      `SELECT campaign_id, embedding_enabled, retrieval_implementation, retrieval_shadow_enabled
         FROM campaign_memory_configs WHERE owner_user_id = $1 ORDER BY campaign_id`,
      [ownerUserId]
    );
    expect(configs.rows).toHaveLength(2);
    expect(configs.rows).toEqual(expect.arrayContaining([
      { campaign_id: existing.created.id, embedding_enabled: false, retrieval_implementation: "legacy_hybrid", retrieval_shadow_enabled: false },
      { campaign_id: campaign.created.id, embedding_enabled: false, retrieval_implementation: "chunked_hybrid", retrieval_shadow_enabled: true }
    ]));
    expect((await pool.query("SELECT id FROM chronicle_jobs WHERE campaign_id = $1", [campaign.created.id])).rows).toEqual([]);
    expect((await pool.query("SELECT id FROM chronicle_chunk_jobs WHERE campaign_id = $1", [campaign.created.id])).rows).toEqual([]);
  });

  it.each([
    [false, "disabled-model"],
    [true, "   "],
    [true, "@preset/story"]
  ] as const)("ignores ineligible defaults (enabled=%s, model=%s), non-default and foreign profiles", async (enabled, model) => {
    const adapters = createAdapters();
    await pool.query(
      `WITH foreign_owner AS (INSERT INTO users (display_name,status) VALUES ('Other owner','active') RETURNING id)
       INSERT INTO provider_profiles (owner_user_id, name, provider_type, provider_role, base_url, default_model, enabled, is_default)
       VALUES ($1,'Default','openai_compatible','embedding','http://provider.invalid/v1',$2,$3,true),
              ($1,'Other','openai_compatible','embedding','http://provider.invalid/v1','other-model',true,false),
              ((SELECT id FROM foreign_owner),'Foreign','openai_compatible','embedding','http://provider.invalid/v1','foreign-model',true,true)`,
      [ownerUserId, model, enabled]
    );
    const world = await createFixtureWorld(adapters, "Ineligible defaults");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Ineligible defaults");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Lexical campaign");
    const saved = await pool.query(
      `SELECT embedding_enabled, embedding_provider_profile_id, embedding_model,
              (SELECT count(*)::int FROM chronicle_chunk_jobs WHERE campaign_id=$1) AS chunk_jobs
         FROM campaign_memory_configs WHERE campaign_id=$1`,
      [campaign.created.id]
    );
    expect(saved.rows).toEqual([{
      embedding_enabled: false, embedding_provider_profile_id: null, embedding_model: "", chunk_jobs: 0
    }]);
  });

  it("saves the default embedding model and queues chunk indexing atomically with campaign creation", async () => {
    const adapters = createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) });
    const provider = await pool.query<{ id: string }>(
      `INSERT INTO provider_profiles (
         owner_user_id, name, provider_type, provider_role, base_url, default_model, is_default
       ) VALUES ($1,$2,'openai_compatible','embedding','http://provider.invalid/v1',$3,true)
       RETURNING id`,
      [ownerUserId, `Campaign embedding ${crypto.randomUUID()}`, "campaign-embedding-model"]
    );
    const world = await createFixtureWorld(adapters, "Campaign embedding world");
    const version = await publishFixtureWorld(
      adapters,
      world.created.id,
      world.created.draftRevision,
      "Campaign embedding version"
    );
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Embedded campaign");

    const saved = await pool.query(
      `SELECT embedding_enabled, embedding_provider_profile_id, embedding_model,
              retrieval_implementation, retrieval_shadow_enabled,
              (SELECT count(*)::int FROM chronicle_jobs WHERE campaign_id=$1) AS jobs,
              (SELECT count(*)::int FROM chronicle_chunk_jobs WHERE campaign_id=$1) AS chunk_jobs
         FROM campaign_memory_configs WHERE campaign_id=$1 AND owner_user_id=$2`,
      [campaign.created.id, ownerUserId]
    );
    expect(saved.rows).toEqual([{
      embedding_enabled: true, embedding_provider_profile_id: provider.rows[0]!.id, embedding_model: "campaign-embedding-model",
      retrieval_implementation: "chunked_hybrid", retrieval_shadow_enabled: true, jobs: 0, chunk_jobs: 1
    }]);

    let rolledBackCampaignId = "";
    await expect(adapters.transaction.command(async (transaction) => {
      const created = unwrap(await adapters.campaigns.createCampaign(
        transaction,
        { ownerUserId },
        {
          worldVersionId: version.worldVersionId,
          title: `Rolled back embedded campaign ${crypto.randomUUID()}`,
          storyLengthProfile: "standard",
          storyContextBudgetTokens: 32_000,
          turnControlStyle: "flexible_action"
        }
      ));
      rolledBackCampaignId = created.id;
      throw new Error("synthetic campaign creation rollback");
    })).rejects.toThrow("synthetic campaign creation rollback");
    expect(rolledBackCampaignId).not.toBe("");
    const rolledBack = await pool.query<{ campaigns: string; configs: string; jobs: string; chunk_jobs: string }>(
      `SELECT
         (SELECT count(*)::text FROM campaigns WHERE id = $1) AS campaigns,
         (SELECT count(*)::text FROM campaign_memory_configs WHERE campaign_id = $1) AS configs,
         (SELECT count(*)::text FROM chronicle_jobs WHERE campaign_id = $1) AS jobs,
         (SELECT count(*)::text FROM chronicle_chunk_jobs WHERE campaign_id = $1) AS chunk_jobs`,
      [rolledBackCampaignId]
    );
    expect(rolledBack.rows[0]).toEqual({ campaigns: "0", configs: "0", jobs: "0", chunk_jobs: "0" });
  });

  it("creates a campaign with embeddings disabled when the default text profile is a native preset", async () => {
    const adapters = createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) });
    const provider = await pool.query<{ id: string }>(
      `INSERT INTO provider_profiles (
         owner_user_id, name, provider_type, provider_role, base_url, default_model,
         text_selection, enabled, is_default
       ) VALUES ($1,$2,'openrouter','text','https://openrouter.ai/api/v1',$3,$4,true,true)
       RETURNING id`,
      [
        ownerUserId,
        `Native preset campaign ${crypto.randomUUID()}`,
        "stale/concrete-model",
        JSON.stringify({ kind: "openrouter_preset", slug: "nexus-nsfw" })
      ]
    );
    const inference = vi.spyOn(globalThis, "fetch");
    const world = await createFixtureWorld(adapters, "Native preset campaign world");
    const version = await publishFixtureWorld(
      adapters,
      world.created.id,
      world.created.draftRevision,
      "Native preset campaign version"
    );

    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Native preset campaign");

    expect(provider.rows[0]?.id).toBeTruthy();
    await expect(pool.query<{
      embedding_enabled: boolean;
      embedding_provider_profile_id: string | null;
    }>(
      `SELECT embedding_enabled, embedding_provider_profile_id
         FROM campaign_memory_configs WHERE campaign_id=$1`,
      [campaign.created.id]
    )).resolves.toMatchObject({ rows: [{
      embedding_enabled: false,
      embedding_provider_profile_id: null
    }] });
    await expect(pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM chronicle_jobs WHERE campaign_id=$1",
      [campaign.created.id]
    )).resolves.toMatchObject({ rows: [{ count: "0" }] });
    expect(inference).not.toHaveBeenCalled();
  });

  it("blocks campaign deletion while durable work remains active", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Campaign deletion work world");
    const version = await publishFixtureWorld(adapters, world.created.id, world.created.draftRevision, "Work blocker version");
    const campaign = await createFixtureCampaign(adapters, version.worldVersionId, "Work blocker campaign");
    await pool.query(
      "INSERT INTO chronicle_jobs (owner_user_id, campaign_id, job_type) VALUES ($1,$2,'reindex_campaign')",
      [ownerUserId, campaign.created.id]
    );

    const blocked = await adapters.transaction.command((transaction) => adapters.campaigns.deleteCampaign(
      transaction,
      { ownerUserId, campaignId: campaign.created.id },
      { confirmation: "DELETE", expectedTitle: campaign.title }
    ));
    expect(blocked).toMatchObject({
      ok: false,
      failure: { reason: "deletion_blocked", details: { blockers: ["memory:1"] } }
    });
  });

  it("serializes world deletion with concurrent campaign creation and returns a typed blocker", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Concurrent deletion world");
    const version = await publishFixtureWorld(
      adapters,
      world.created.id,
      world.created.draftRevision,
      "Concurrent deletion version"
    );
    const campaignWriter = await pool.connect();
    let writerOpen = false;
    try {
      await campaignWriter.query("BEGIN");
      writerOpen = true;
      const writerBackend = await campaignWriter.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const writerPid = writerBackend.rows[0]!.pid;
      await campaignWriter.query(
        "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3)",
        [ownerUserId, version.worldVersionId, `Concurrent blocker ${crypto.randomUUID()}`]
      );
      const deletion = adapters.transaction.command((transaction) => adapters.worlds.deleteWorld(
        transaction,
        { ownerUserId, worldId: world.created.id },
        { confirmation: "DELETE", expectedTitle: world.title }
      ));

      let waitingOnWriter = false;
      for (let attempt = 0; attempt < 100 && !waitingOnWriter; attempt += 1) {
        const waiting = await pool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
              WHERE $1::int = ANY(pg_blocking_pids(pid))
           ) AS waiting`,
          [writerPid]
        );
        waitingOnWriter = waiting.rows[0]?.waiting === true;
        if (!waitingOnWriter) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(waitingOnWriter).toBe(true);
      await campaignWriter.query("COMMIT");
      writerOpen = false;

      await expect(deletion).resolves.toMatchObject({
        ok: false,
        failure: { reason: "deletion_blocked", details: { blockers: ["campaigns:1"] } }
      });
    } finally {
      if (writerOpen) await campaignWriter.query("ROLLBACK");
      campaignWriter.release();
    }
  });

  it("serializes target-version deletion with campaign migration and returns a typed blocker", async () => {
    const adapters = createAdapters();
    const world = await createFixtureWorld(adapters, "Concurrent migration world");
    const first = await publishFixtureWorld(
      adapters,
      world.created.id,
      world.created.draftRevision,
      "Concurrent migration version one"
    );
    const saved = unwrap(await adapters.transaction.command((transaction) => adapters.worlds.updateWorldDraft(
      transaction,
      { ownerUserId, worldId: world.created.id },
      { expectedRevision: first.draftRevision, content: content(world.title, "Concurrent Two") }
    )));
    const second = await publishFixtureWorld(
      adapters,
      world.created.id,
      saved.revision,
      "Concurrent migration version two"
    );
    const campaign = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [ownerUserId, first.worldVersionId, `Concurrent migration campaign ${crypto.randomUUID()}`]
    );
    const campaignId = campaign.rows[0]!.id;
    await pool.query(
      `CREATE FUNCTION block_campaign_migration_target_race() RETURNS trigger
       LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM pg_advisory_xact_lock(hashtext(NEW.to_world_version_id::text));
         RETURN NEW;
       END
       $$`
    );
    await pool.query(
      `CREATE TRIGGER campaign_migration_target_race_trigger
       BEFORE INSERT ON campaign_world_migrations
       FOR EACH ROW EXECUTE FUNCTION block_campaign_migration_target_race()`
    );

    const blocker = await pool.connect();
    let blockerOpen = false;
    try {
      await blocker.query("BEGIN");
      blockerOpen = true;
      const blockerBackend = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const blockerPid = blockerBackend.rows[0]!.pid;
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [second.worldVersionId]);

      const migration = adapters.transaction.command((transaction) => adapters.campaigns.migrateCampaignWorldVersion(
        transaction,
        { ownerUserId, campaignId },
        { worldVersionId: second.worldVersionId, note: "coordinated target race" }
      ));
      let migrationPid: number | null = null;
      for (let attempt = 0; attempt < 100 && migrationPid === null; attempt += 1) {
        const waiting = await pool.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
            WHERE $1::int = ANY(pg_blocking_pids(pid))
              AND query LIKE '%INSERT INTO campaign_world_migrations%'
            LIMIT 1`,
          [blockerPid]
        );
        migrationPid = waiting.rows[0]?.pid ?? null;
        if (migrationPid === null) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(migrationPid).not.toBeNull();

      const deletion = adapters.transaction.command((transaction) => adapters.worlds.deleteWorldVersion(
        transaction,
        { ownerUserId, worldId: world.created.id, worldVersionId: second.worldVersionId },
        { confirmation: "DELETE", expectedVersionNumber: second.versionNumber }
      ));
      let deletionWaitingOnMigration = false;
      for (let attempt = 0; attempt < 100 && !deletionWaitingOnMigration; attempt += 1) {
        const waiting = await pool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
              WHERE $1::int = ANY(pg_blocking_pids(pid))
           ) AS waiting`,
          [migrationPid]
        );
        deletionWaitingOnMigration = waiting.rows[0]?.waiting === true;
        if (!deletionWaitingOnMigration) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }

      await blocker.query("COMMIT");
      blockerOpen = false;
      const [migrationOutcome, deletionOutcome] = await Promise.allSettled([migration, deletion]);
      expect(deletionWaitingOnMigration).toBe(true);
      expect(migrationOutcome).toMatchObject({
        status: "fulfilled",
        value: { ok: true, value: { toWorldVersionId: second.worldVersionId } }
      });
      expect(deletionOutcome).toMatchObject({
        status: "fulfilled",
        value: {
          ok: false,
          failure: {
            reason: "deletion_blocked",
            details: { blockers: ["current_campaigns:1", "campaign_migrations:1"] }
          }
        }
      });
    } finally {
      if (blockerOpen) await blocker.query("ROLLBACK");
      blocker.release();
    }
  });

  it("exports and idempotently imports portable worlds inside the explicit owner scope", async () => {
    const adapters = createAdapters();
    const source = await createFixtureWorld(adapters, "Portable source");
    const published = await publishFixtureWorld(
      adapters,
      source.created.id,
      source.created.draftRevision,
      "Portable source release"
    );

    const exported = await adapters.transaction.read((transaction) => adapters.worlds.exportWorld(
      transaction,
      { ownerUserId, worldId: source.created.id, worldVersionId: published.worldVersionId }
    ));
    expect(exported).toMatchObject({
      format: "infinite-quest-world",
      formatVersion: 1,
      title: source.title,
      content: { world: { title: source.title } }
    });

    const request = worldImportRequestSchema.parse({
      sourceName: "portable-world.json",
      worldExport: exported
    });
    const firstPreview = await adapters.transaction.read((transaction) => adapters.worlds.previewWorldImport(
      transaction,
      { ownerUserId },
      request
    ));
    expect(firstPreview).toMatchObject({ duplicate: false, existingWorldId: null, title: source.title });

    const firstImport = await adapters.transaction.command((transaction) => adapters.worlds.importWorld(
      transaction,
      { ownerUserId },
      request
    ));
    expect(firstImport).toMatchObject({ ok: true, value: { duplicate: false } });
    if (!firstImport.ok) throw new Error("portable world import failed");

    const duplicatePreview = await adapters.transaction.read((transaction) => adapters.worlds.previewWorldImport(
      transaction,
      { ownerUserId },
      request
    ));
    expect(duplicatePreview).toMatchObject({
      duplicate: true,
      existingWorldId: firstImport.value.worldId
    });

    const duplicateImport = await adapters.transaction.command((transaction) => adapters.worlds.importWorld(
      transaction,
      { ownerUserId },
      request
    ));
    expect(duplicateImport).toEqual({
      ok: true,
      value: { ...firstImport.value, duplicate: true }
    });

    const foreignOwner = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, status) VALUES ($1, 'active') RETURNING id",
      [`Portable foreign owner ${crypto.randomUUID()}`]
    );
    const foreignExport = adapters.transaction.read((transaction) => adapters.worlds.exportWorld(
      transaction,
      {
        ownerUserId: foreignOwner.rows[0]!.id,
        worldId: source.created.id,
        worldVersionId: published.worldVersionId
      }
    ));
    await expect(foreignExport).rejects.toMatchObject({
      kind: "not_found",
      reason: "world_version_not_found"
    });
  });

  it("promotes selected active campaign discoveries into an owner-scoped reviewable draft", async () => {
    const adapters = createAdapters();
    const source = await createFixtureWorld(adapters, "Promotion source");
    const published = await publishFixtureWorld(
      adapters,
      source.created.id,
      source.created.draftRevision,
      "Promotion source release"
    );
    const campaign = await createFixtureCampaign(adapters, published.worldVersionId, "Promotion campaign");
    const target = await createFixtureWorld(adapters, "Promotion target");
    const turn = await pool.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id, campaign_id, turn_number, narration)
       VALUES ($1,$2,1,$3) RETURNING id`,
      [ownerUserId, campaign.created.id, "The observatory reveals a hidden moon."]
    );
    const factId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO campaign_canonical_facts (
         id, owner_user_id, campaign_id, world_version_id, source_turn_id,
         source_turn_number, source_fact_index, content, normalized_content,
         valid_from_turn
       ) VALUES ($1,$2,$3,$4,$5,1,0,$6,$7,1)`,
      [
        factId,
        ownerUserId,
        campaign.created.id,
        published.worldVersionId,
        turn.rows[0]!.id,
        "A hidden moon orbits beyond the observatory.",
        "a hidden moon orbits beyond the observatory"
      ]
    );

    const promoted = await adapters.transaction.command((transaction) => adapters.worlds.promoteCampaignDiscoveries(
      transaction,
      { ownerUserId, campaignId: campaign.created.id },
      {
        draftWorldId: target.created.id,
        expectedWorldVersionId: published.worldVersionId,
        discoveryFactIds: [factId]
      }
    ));
    expect(promoted).toEqual({
      ok: true,
      value: {
        worldId: target.created.id,
        draftRevision: target.created.draftRevision + 1,
        promotedFactCount: 1
      }
    });
    const draft = await pool.query<{ revision: number; content: Record<string, unknown> }>(
      "SELECT revision, content FROM world_drafts WHERE owner_user_id = $1 AND world_id = $2",
      [ownerUserId, target.created.id]
    );
    expect(draft.rows[0]).toMatchObject({
      revision: target.created.draftRevision + 1,
      content: {
        defaults: {
          promotedCampaignDiscoveries: [{
            campaignId: campaign.created.id,
            factId,
            sourceTurnId: turn.rows[0]!.id,
            content: "A hidden moon orbits beyond the observatory."
          }]
        }
      }
    });
  });
});
