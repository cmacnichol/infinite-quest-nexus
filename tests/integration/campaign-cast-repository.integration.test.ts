import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresCampaignCastRepository, captureCastGenerationSnapshotWithClient, applyCastBatchWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { buildScopedEntityCatalog } from "../../packages/domain/src/entity-references.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { applyCastBoundaryChange } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { removeCast, storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("campaign cast PostgreSQL foundation", () => {
  let pool: DatabasePool;
  let ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  async function fixture() {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Cast fixture')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ entities: [{ id: "mara", name: "Mara" }] })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Cast fixture',2)",
      [campaignId, ownerUserId, worldVersionId]);
    await storeStartingProfile(pool, campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    const turns = [];
    for (const n of [1, 2]) {
      const turnId = randomUUID();
      const narration = n === 1 ? "Mara has blue eyes. She waits in the forest." : "Mara waits at the harbor.";
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [turnId, ownerUserId, campaignId, n, narration]);
      turns.push({ kind: "turn" as const, turnId, turnNumber: n, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration });
    }
    return { scope: { ownerUserId, campaignId }, worldVersionId, evidence: turns[0]!, later: turns[1]!, boundary: { turnNumber: 2, timelineRevision: 0 } };
  }

  it("promotes reviewed fields once and fences stale or reused requests", async () => {
    const f = await fixture(), worldId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Destination')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_drafts(world_id,owner_user_id,revision,content) VALUES($1,$2,1,$3)", [worldId, ownerUserId, JSON.stringify({ world: { title: "Destination" } })]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const created = await repo.create(f.scope, { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: "create-promotion", name: "Sera", aliases: [], profile: { "story.goals": "Find home", "appearance.description": "Blue coat" } });
    const preview = await repo.promotionPreview!(f.scope, created.character.id, worldId);
    expect(preview.destinations.find(item => item.path === "story.goals")?.tickedByDefault).toBe(false);
    const request = { worldId, expectedDraftRevision: preview.draftRevision, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, expectedCharacterRevision: preview.characterRevision, mode: "add" as const,
      selections: [{ destinationPath: "name", sourcePath: "name" }, { destinationPath: "appearance.otherVisualDetails", sourcePath: "current.appearance.description" }], idempotencyKey: "promote" };
    const result = await repo.promote!(f.scope, created.character.id, request);
    expect(await repo.promote!(f.scope, created.character.id, request)).toEqual(result);
    await expect(repo.promote!(f.scope, created.character.id, { ...request, selections: request.selections.slice(0, 1) })).rejects.toMatchObject({ code: "cast_idempotency_conflict" });
    await expect(repo.promote!(f.scope, created.character.id, { ...request, idempotencyKey: "stale" })).rejects.toMatchObject({ code: "cast_promotion_conflict" });
    const { default: Fastify } = await import("fastify");
    const { createCampaignCastApplication } = await import("../../packages/application/src/campaign-cast/use-cases.js");
    const { registerCampaignCastRoutes } = await import("../../services/api/src/campaign-cast-routes.js");
    const api = Fastify();
    await api.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(repo), enabled: true, lifecycleEnabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const stale = await api.inject({ method: "POST", url: `/api/v1/campaigns/${f.scope.campaignId}/cast/${created.character.id}/promote`, payload: { ...request, idempotencyKey: "stale-api" } });
      expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("cast_promotion_conflict");
    } finally { await api.close(); }
    const row = (await pool.query("SELECT revision,content FROM world_drafts WHERE world_id=$1", [worldId])).rows[0]!;
    expect(row.revision).toBe(2);
    expect(row.content.playableCharacters[0]).toMatchObject({ id: result.characterId, name: "Sera", source: { type: "campaign-promotion" }, profile: { appearance: { otherVisualDetails: "Blue coat" }, story: { goals: "" } } });
    expect(JSON.stringify(row.content)).not.toContain(f.scope.campaignId);
    const next = await repo.promotionPreview!(f.scope, created.character.id, worldId);
    const replace = { ...request, mode: "replace" as const, targetCharacterId: result.characterId, expectedDraftRevision: next.draftRevision,
      selections: [{ destinationPath: "appearance.otherVisualDetails", sourcePath: "current.appearance.description" }], idempotencyKey: "replace" };
    await pool.query(`UPDATE world_drafts SET content=jsonb_set(jsonb_set(content, '{playableCharacters,0,campaignUse}', '"both"'), '{playableCharacters,0,rpgStats}', '[{"name":"Strength","value":3}]') WHERE world_id=$1`, [worldId]);
    const replaced = await repo.promote!(f.scope, created.character.id, replace);
    expect(await repo.promote!(f.scope, created.character.id, replace)).toEqual(replaced);
    const afterReplace = (await pool.query("SELECT content FROM world_drafts WHERE world_id=$1", [worldId])).rows[0]!.content.playableCharacters[0];
    expect(afterReplace).toMatchObject({ id: result.characterId, campaignUse: "both", rpgStats: [{ name: "Strength", value: 3 }], profile: { story: { goals: "" } } });
    await expect(repo.promotionPreview!(f.scope, created.character.id, randomUUID())).rejects.toMatchObject({ code: "cast_world_character_unavailable" });
    const protagonist = (await repo.current(f.scope)).characters.find(item => item.origin.kind === "protagonist")!;
    await expect(repo.promotionPreview!(f.scope, protagonist.id, worldId)).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    await pool.query("UPDATE worlds SET status='archived' WHERE id=$1", [worldId]);
    await expect(repo.promotionPreview!(f.scope, created.character.id, worldId)).rejects.toMatchObject({ code: "cast_world_character_unavailable" });
    await expect(createPostgresCampaignCastRepository(pool, { editingEnabled: true }).promotionPreview!(f.scope, created.character.id, worldId)).rejects.toMatchObject({ code: "cast_lifecycle_disabled" });
    await pool.query("UPDATE worlds SET status='active' WHERE id=$1", [worldId]);
    const draftBeforeRewind = (await pool.query("SELECT revision,content FROM world_drafts WHERE world_id=$1", [worldId])).rows[0];
    await withTransaction(pool, async client => {
      await client.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [f.scope.campaignId]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: randomUUID() });
    });
    expect((await pool.query("SELECT revision,content FROM world_drafts WHERE world_id=$1", [worldId])).rows[0]).toEqual(draftBeforeRewind);
    expect(await repo.promote!(f.scope, created.character.id, replace)).toEqual(replaced);
  });

  it("cast status reports characterTracking setting, effective level and limit", async () => {
    const f = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, discoveryEnabled: true, castContextEnabled: false });
    expect((await repo.workspaceRead!(f.scope, true)).status.characterTracking).toEqual({ setting: null, effective: "track_and_use", limitedBy: null });
    await pool.query("UPDATE campaigns SET character_tracking='track_and_use' WHERE id=$1", [f.scope.campaignId]);
    // A cached status-only read must see the new setting.
    expect((await repo.workspaceRead!(f.scope, true)).status.characterTracking).toEqual({ setting: "track_and_use", effective: "track_and_use", limitedBy: "context_disabled" });
    await pool.query("UPDATE campaigns SET character_tracking='off' WHERE id=$1", [f.scope.campaignId]);
    expect((await repo.workspaceRead!(f.scope, true)).status.characterTracking).toEqual({ setting: "off", effective: "off", limitedBy: null });
    const noEditing = createPostgresCampaignCastRepository(pool, { editingEnabled: false, discoveryEnabled: true });
    await pool.query("UPDATE campaigns SET character_tracking='track' WHERE id=$1", [f.scope.campaignId]);
    expect((await noEditing.workspaceRead!(f.scope)).status.characterTracking).toEqual({ setting: "track", effective: "off", limitedBy: "editing_disabled" });
  });

  it("rejects lifecycle commands through the generic batch path", async () => {
    const f = await fixture(), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const created = await repo.create(f.scope, { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const receipt = (await pool.query("SELECT receipt FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence DESC LIMIT 1", [f.scope.campaignId])).rows[0].receipt;
    expect(receipt.result.character).not.toHaveProperty("removed");
    expect(receipt.result.character).not.toHaveProperty("mergedIntoCharacterId");
    expect(receipt.result.character).not.toHaveProperty("activeMerges");
    await expect(repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "remove", characterId: created.character.id }] })).rejects.toThrow(/dedicated/i);
    expect((await repo.current(f.scope)).characters.find(person => person.id === created.character.id)?.removed).toBe(false);
  });

  async function castFromRoster(roster: { id: string; name: string; goals?: string }[]) {
    const f = await fixture();
    const content = { world: { title: "Cast review" }, playableCharacters: roster.map(({ id, name, goals }) => ({
      id, name, campaignUse: "supporting", characterText: "", profile: { story: { goals: goals ?? "" } }
    })) };
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify(content)]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    async function seed(characterId: string) {
      const preview = await repo.fromWorldPreview!(f.scope, { characterId });
      return repo.fromWorld!(f.scope, { characterId, expectedWorldVersionId: f.worldVersionId, previewFingerprint: preview.previewFingerprint,
        expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() });
    }
    return { f, repo, seed, content };
  }

  it.each([false, true])("a replaced state edit reports observation source and the later value in list and detail (starting cast: %s)", async startingCast => {
    const { f, repo, seed } = await castFromRoster([{ id: "guide", name: "Mara" }]);
    await pool.query("UPDATE campaigns SET active_turn_number=12 WHERE id=$1", [f.scope.campaignId]);
    const boundary = { turnNumber: 12, timelineRevision: 0 };
    const created = startingCast ? await seed("guide") : await repo.create(f.scope, {
      expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {}
    });
    const characterId = created.character.id;
    await repo.applyBatch(f.scope, { boundary, idempotencyKey: randomUUID(), commands: [
      { kind: "override", characterId, field: "state.location", value: "the docks" }
    ] });
    const turnId = randomUUID(), narration = "Mara waits in the palace.";
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,20,$4)", [turnId, ownerUserId, f.scope.campaignId, narration]);
    await pool.query("UPDATE campaigns SET active_turn_number=20 WHERE id=$1", [f.scope.campaignId]);
    await repo.applyBatch(f.scope, { boundary: { turnNumber: 20, timelineRevision: 0 }, idempotencyKey: randomUUID(), commands: [
      { kind: "observe", characterId, field: "state.location", value: "the palace", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
        evidence: { kind: "turn", turnId, turnNumber: 20, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }
    ] });
    const list = await repo.current(f.scope), detail = await repo.detail(f.scope, characterId);
    for (const character of [list.characters.find(person => person.id === characterId)!, detail.character]) {
      expect(character.profile["state.location"]).toBe("the palace");
      expect(character.fieldSources?.["state.location"]).toBe("observation");
    }
    expect(detail.overrides).toEqual(expect.arrayContaining([expect.objectContaining({ field: "state.location", value: "the docks" })]));
  });

  it("promotes a renamed seed only to a reviewed roster target in the chosen world", async () => {
    const { f, repo, seed, content } = await castFromRoster([{ id: "guide", name: "Sera" }, { id: "other", name: "Keeper" }]);
    const seeded = await seed("guide");
    const { character } = await repo.editAuthoredProfile!(f.scope, seeded.character.id, {
      expectedBoundary: seeded.boundary, expectedCastRevision: seeded.revision, expectedCharacterRevision: seeded.character.revision,
      name: "Renamed in campaign", idempotencyKey: randomUUID()
    });
    const world = (await pool.query("SELECT world_id FROM world_versions WHERE id=$1", [f.worldVersionId])).rows[0].world_id;
    content.playableCharacters[0]!.name = "Renamed in draft";
    const foreignWorld = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Another world')", [foreignWorld, ownerUserId]);
    for (const id of [world, foreignWorld]) {
      await pool.query("INSERT INTO world_drafts(world_id,owner_user_id,revision,content) VALUES($1,$2,1,$3)", [id, ownerUserId, JSON.stringify(content)]);
    }
    expect((await repo.promotionPreview!(f.scope, character.id, foreignWorld)).matches).toEqual([]);
    const preview = await repo.promotionPreview!(f.scope, character.id, world);
    expect(preview.matches).toEqual([{ characterId: "guide", name: "Renamed in draft" }]);
    const replace = { worldId: world, expectedDraftRevision: preview.draftRevision, expectedCastRevision: preview.castRevision,
      expectedCharacterRevision: preview.characterRevision, expectedBoundary: preview.boundary, mode: "replace" as const,
      selections: [{ destinationPath: "name", sourcePath: "name" }], idempotencyKey: randomUUID() };
    await expect(repo.promote!(f.scope, character.id, { ...replace, targetCharacterId: "other" })).rejects.toMatchObject({ code: "cast_world_character_unavailable" });
    const result = await repo.promote!(f.scope, character.id, { ...replace, targetCharacterId: "guide" });
    expect(result).toMatchObject({ characterId: "guide", draftRevision: 2 });
  });

  it("matches retained world origins by roster identity or explicit entity link", async () => {
    const { f, repo, content } = await castFromRoster([{ id: "guide", name: "Sera" }, { id: "collision", name: "Unrelated" }]);
    const entities = [{ id: "linked", name: "Contact", linkedCharacterId: "guide" }, { id: "collision", name: "Different person" }];
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify({ ...content, entities })]);
    const world = (await pool.query("SELECT world_id FROM world_versions WHERE id=$1", [f.worldVersionId])).rows[0].world_id;
    await pool.query("INSERT INTO world_drafts(world_id,owner_user_id,revision,content) VALUES($1,$2,1,$3)", [world, ownerUserId, JSON.stringify(content)]);
    for (const [entityId, sourcePath, match] of [["guide", "/playableCharacters/0", true], ["linked", "/entities/0", true], ["collision", "/entities/1", false]] as const) {
      const created = await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create",
        name: "Campaign " + entityId, aliases: [], origin: { kind: "world", worldVersionId: f.worldVersionId, entityId },
        evidence: { kind: "world", worldVersionId: f.worldVersionId, sourcePath } }] });
      const preview = await repo.promotionPreview!(f.scope, created.characterIds[0]!, world);
      expect(preview.matches).toEqual(match ? [{ characterId: "guide", name: "Sera" }] : []);
    }
  });

  it.each([false, true])("previews the persisted seeded goal after merge (target restored: %s)", async restored => {
    const { f, repo, seed } = await castFromRoster([{ id: "target", name: "Keeper", goals: restored ? "Guard the harbor" : "" },
      { id: "source", name: "Sera", goals: "Find home" }]);
    const target = (await seed("target")).character, source = (await seed("source")).character;
    if (restored) {
      await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: source.id,
        field: "story.goals", value: "Sail away", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: f.evidence }] });
      const detail = await repo.detail(f.scope, target.id);
      await repo.editAuthoredProfile!(f.scope, target.id, { expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision,
        expectedBoundary: detail.boundary, restoreAuthoredGoals: true, idempotencyKey: randomUUID() });
    }
    const preview = await repo.mergePreview!(f.scope, target.id, source.id);
    const goal = preview.fields.find(field => field.path === "story.goals")!;
    const result = await repo.merge!(f.scope, target.id, { expectedCastRevision: preview.target.revision, expectedCharacterRevision: preview.target.character.revision,
      expectedBoundary: preview.target.boundary, sourceCharacterId: source.id, expectedSourceCharacterRevision: preview.source.character.revision,
      choices: {}, reviewedAliases: preview.aliasCandidates, idempotencyKey: randomUUID() });
    const expected = restored ? "Guard the harbor" : null;
    expect(result.character.profile["story.goals"] ?? null).toBe(expected);
    expect(goal).toMatchObject({ automaticValue: expected, defaultChoice: restored ? "target" : null });
  });

  it("coalesces identical authored and current appearance values in promotion", async () => {
    const f = await fixture(), destination = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Promotion target')", [destination, ownerUserId]);
    await pool.query("INSERT INTO world_drafts(world_id,owner_user_id,revision,content) VALUES($1,$2,1,$3)", [destination, ownerUserId, JSON.stringify({ world: { title: "Target" } })]);
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [{ id: "sera", name: "Sera", characterText: "", campaignUse: "supporting", profile: { appearance: { otherVisualDetails: "Blue coat" } } }] })]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const preview = await repo.fromWorldPreview!(f.scope, { characterId: "sera" });
    const seeded = await repo.fromWorld!(f.scope, { characterId: "sera", expectedWorldVersionId: f.worldVersionId, previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: "seed" });
    const edited = await repo.editAuthoredProfile!(f.scope, seeded.character.id, { expectedCastRevision: seeded.revision, expectedCharacterRevision: seeded.character.revision, expectedBoundary: seeded.boundary, idempotencyKey: "appearance", setOverrides: { "appearance.description": "Blue coat" } });
    const promotion = await repo.promotionPreview!(f.scope, edited.character.id, destination);
    expect(promotion.destinations.find(field => field.path === "appearance.otherVisualDetails")).toMatchObject({ tickedByDefault: true, candidates: [{ sourcePath: "authored.appearance.otherVisualDetails", value: "Blue coat" }] });
    const changed = await repo.editAuthoredProfile!(f.scope, edited.character.id, { expectedCastRevision: edited.revision, expectedCharacterRevision: edited.character.revision, expectedBoundary: edited.boundary, idempotencyKey: "appearance-changed", setOverrides: { "appearance.description": "Red coat" } });
    const differing = await repo.promotionPreview!(f.scope, changed.character.id, destination);
    expect(differing.destinations.find(field => field.path === "appearance.otherVisualDetails")).toMatchObject({ tickedByDefault: false, candidates: [
      { sourcePath: "authored.appearance.otherVisualDetails", value: "Blue coat" }, { sourcePath: "current.appearance.description", value: "Red coat" }
    ] });
  });

  it("applies a pinned world profile atomically and replays authored edits", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify({ world: { title: "Fixture" },
      playableCharacters: [{ id: "mara", name: "Mara", characterText: "Legacy note", campaignUse: "supporting", profile: { story: { role: "Keeper", background: "b".repeat(3000), goals: "Original" } } }] })]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const preview = await repo.fromWorldPreview!(f.scope, { characterId: "mara" });
    const request = { characterId: "mara", expectedWorldVersionId: f.worldVersionId, previewFingerprint: preview.previewFingerprint,
      expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: "from-world" };
    const created = await repo.fromWorld!(f.scope, request);
    expect(created.character.profile["story.background"]).toHaveLength(3000);
    expect(created.character.originProfile?.legacyCharacterText).toBe("Legacy note");
    expect(await repo.fromWorld!(f.scope, request)).toEqual(created);
    const candidateId = randomUUID(), source = { scope: f.scope, turnId: f.evidence.turnId, turnNumber: 1, narrationRevision: 0,
      sourceHash: f.evidence.sourceHash, timelineRevision: 0, paragraphs: [{ id: "p1", text: f.evidence.quote }] };
    const observation = (field: string, value: string) => ({ field, value, mode: "claim", speakerCharacterId: null, paragraphId: "p1", quote: f.evidence.quote });
    const proposal = { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: created.character.id,
      identityEvidence: [{ paragraphId: "p1", quote: f.evidence.quote }], observations: [observation("story.role", "Scout"), observation("story.personality", "Kind")] };
    const resolution = { ...created, candidateId, observationIds: [], pendingObservations: [{ index: 0, reason: "claim_not_fact" }, { index: 1, reason: "claim_not_fact" }] };
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
      VALUES($1,$2,$3,NULL,0,'seeded-review',$4,$5,'identity_needs_review',$6)`, [candidateId, f.scope.ownerUserId, f.scope.campaignId, JSON.stringify(source), JSON.stringify(proposal), JSON.stringify({ result: resolution })]);
    const inbox = await repo.candidates(f.scope, { view: "review", limit: 1 });
    expect(inbox.candidates[0]?.details).toMatchObject([{ observationIndex: 1, allowedActions: ["dismiss"] }]);
    expect((await repo.workspaceRead!(f.scope)).status.counts.details).toBe(1);
    const review = { expectedCastRevision: created.revision, expectedCharacterRevision: created.character.revision, expectedBoundary: created.boundary,
      sourceHash: source.sourceHash, observationIndex: 1, idempotencyKey: "illegal-confirm", action: "confirm" as const };
    await expect(repo.resolveDetail!(f.scope, candidateId, review)).rejects.toMatchObject({ code: "cast_fixed_field_override" });
    const { default: Fastify } = await import("fastify");
    const { createCampaignCastApplication } = await import("../../packages/application/src/campaign-cast/use-cases.js");
    const { registerCampaignCastRoutes } = await import("../../services/api/src/campaign-cast-routes.js");
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(repo), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const before = await repo.detail(f.scope, created.character.id);
      const response = await app.inject({ method: "POST", url: `/api/v1/campaigns/${f.scope.campaignId}/cast/candidates/${candidateId}/details/resolve`, payload: review });
      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe("cast_fixed_field_override");
      expect(await repo.detail(f.scope, created.character.id)).toEqual(before);
    } finally { await app.close(); }
    await expect(repo.resolveDetail!(f.scope, candidateId, { ...review, observationIndex: 0, action: "dismiss" })).rejects.toMatchObject({ code: "cast_fixed_field_override" });
    const edit = { expectedCastRevision: created.revision, expectedCharacterRevision: created.character.revision,
      expectedBoundary: created.boundary, idempotencyKey: "authored", set: { "story.role": "Warden" }, setOverrides: { "story.goals": "g".repeat(20000), "appearance.description": "" } };
    const changed = await repo.editAuthoredProfile!(f.scope, created.character.id, edit);
    expect(changed.character.profile["story.role"]).toBe("Warden");
    expect(changed.character.fieldSources?.["story.role"]).toBe("campaign_edit");
    expect(changed.character.profile["story.goals"]).toHaveLength(20000);
    expect(changed.character.profile["appearance.description"]).toBe("");
    expect(await repo.editAuthoredProfile!(f.scope, created.character.id, edit)).toEqual(changed);
    await expect(repo.editAuthoredProfile!(f.scope, created.character.id, { ...edit, idempotencyKey: "stale" })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await expect(repo.editAuthoredProfile!(f.scope, created.character.id, { expectedCastRevision: changed.revision,
      expectedCharacterRevision: changed.character.revision, expectedBoundary: changed.boundary, idempotencyKey: "bad-fiction",
      set: { "story.role": "Roll 1d20" } })).rejects.toMatchObject({ code: "cast_invalid_request", fields: [{ path: "story.role", code: "invalid_value" }] });
    await expect(repo.edit(f.scope, created.character.id, { expectedCastRevision: changed.revision, expectedCharacterRevision: changed.character.revision,
      expectedBoundary: changed.boundary, idempotencyKey: "fixed-override", setOverrides: { "story.role": "Thief" } })).rejects.toMatchObject({ code: "cast_fixed_field_override" });
    expect((await repo.detail(f.scope, created.character.id)).character.profile["story.role"]).toBe("Warden");
  });

  it("previews preserved hand fields and rejects an unreviewed or stale target", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", characterText: "", campaignUse: "supporting", profile: { story: { role: "" } } }
    ] })]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const start = await repo.current(f.scope);
    const manual = await repo.create(f.scope, { name: "Mara", aliases: [], profile: { "story.role": "Scout", "appearance.description": "" },
      expectedCastRevision: start.revision, expectedBoundary: start.boundary, idempotencyKey: "manual" });
    const other = await repo.create(f.scope, { name: "Other", aliases: [], profile: {}, expectedCastRevision: manual.revision,
      expectedBoundary: manual.boundary, idempotencyKey: "other" });
    await expect(repo.fromWorldPreview!(f.scope, { characterId: "mara", targetCastCharacterId: other.character.id })).rejects.toMatchObject({ code: "cast_world_character_unavailable" });
    const preview = await repo.fromWorldPreview!(f.scope, { characterId: "mara", targetCastCharacterId: manual.character.id });
    expect(preview.changes).toContainEqual({ path: "story.role", old: "Scout", proposed: "Scout", effect: "preserve_edit" });
    const request = { characterId: "mara", targetCastCharacterId: manual.character.id, expectedCharacterRevision: manual.character.revision,
      expectedWorldVersionId: f.worldVersionId, previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "apply" };
    await expect(repo.fromWorld!(f.scope, { ...request, previewFingerprint: "0".repeat(64) })).rejects.toMatchObject({ code: "cast_world_preview_changed" });
    const applied = await repo.fromWorld!(f.scope, request);
    expect(applied.character.profile["story.role"]).toBe("Scout");
    expect(applied.character.profile["appearance.description"]).toBe("");
    expect(applied.character.fieldSources?.["story.role"]).toBe("campaign_edit");
  });

  it.each(["accepted", "reindex", "correction"])("preserves cast identities in %s Chronicle projections", async (mode) => {
    const f = await fixture(), repo = createPostgresCampaignCastRepository(pool);
    const receipt = await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "chronicle-cast", commands: [
      { kind: "create", name: "Sera", aliases: ["Silver Watcher"], origin: { kind: "manual" } }
    ] });
    const narration = "The Silver Watcher waits at the harbor.";
    const derived = { continuitySummary: "Sera waits at the harbor.", canonicalFacts: ["The Silver Watcher knows the road."], openThreads: ["Find Sera."] };
    await pool.query("UPDATE turns SET narration=$2,state_snapshot_private=$3 WHERE id=$1", [f.later.turnId, narration, JSON.stringify(derived)]);
    const memory = memoryGeneration(pool), scope = { ...f.scope, worldVersionId: f.worldVersionId };
    await withTransaction(pool, async (client) => {
      if (mode === "reindex") await memory.rebuildCampaignMemories(client, scope);
      else {
        await memory.writeAcceptedTurnFiction(client, { ...scope, turnId: f.later.turnId, ordinal: 2, action: "", narration });
        if (mode === "correction") {
          const stateEditId = randomUUID();
          await client.query(`INSERT INTO campaign_state_edits(id,owner_user_id,campaign_id,effective_turn_number,revision,state_snapshot_private,changed_fields)
            VALUES($1,$2,$3,2,1,$4,$5)`, [stateEditId, ownerUserId, f.scope.campaignId, JSON.stringify({ ...derived,
            canonicalFacts: derived.canonicalFacts.map((content) => ({ id: null, content })), scratchpad: "", trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] }),
          JSON.stringify(["continuitySummary", "canonicalFacts", "openThreads"])]);
          await memory.applyCampaignStateCorrection(client, { ...scope, stateEditId });
        } else await memory.storeDerivedTurnMemories(client, { ...scope, turnId: f.later.turnId, ordinal: 2, derived: { ...derived, entityCatalog: [] } });
      }
    });
    const rows = (await pool.query("SELECT memory_kind,entity_ids FROM chronicle_memories WHERE campaign_id=$1 AND ordinal=2", [f.scope.campaignId])).rows;
    expect(rows.map((row) => row.memory_kind).sort()).toEqual(["campaign_summary", "canonical_fact", "open_thread", "turn_fiction"]);
    for (const row of rows) expect(row.entity_ids).toContain(`campaign:${receipt.characterIds[0]}`);
    expect((await pool.query("SELECT entity_ids FROM campaign_canonical_facts WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].entity_ids).toContain(`campaign:${receipt.characterIds[0]}`);
    await expect(withTransaction(pool, (client) => memory.storeDerivedTurnMemories(client, {
      ...scope, worldVersionId: randomUUID(), turnId: f.later.turnId, ordinal: 2, derived: { ...derived, entityCatalog: [] }
    }))).rejects.toThrow("Campaign not found.");
  });

  it("previews and preserves merge authority for empty overrides, manual goals and latest observations", async () => {
    const f = await fixture(), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const target = await repo.create(f.scope, { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Tara", aliases: [], profile: { "story.goals": "Forest" } });
    const source = await repo.create(f.scope, { expectedCastRevision: target.revision, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: { "story.goals": "Harbor", "appearance.description": "", "state.condition": "blue eyes" } });
    await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [
      { kind: "observe", characterId: target.character.id, field: "state.location", value: "forest", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: f.evidence },
      { kind: "observe", characterId: source.character.id, field: "state.location", value: "harbor", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: f.later },
      { kind: "observe", characterId: target.character.id, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: f.evidence },
      { kind: "observe", characterId: target.character.id, field: "state.condition", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: f.evidence }
    ] });
    const preview = await repo.mergePreview!(f.scope, target.character.id, source.character.id);
    expect(preview.fields.find(item => item.path === "state.location")?.defaultChoice).toBe("source");
    expect(preview.fields.find(item => item.path === "appearance.description")).toMatchObject({ source: "", defaultChoice: "source" });
    expect(preview.fields.find(item => item.path === "story.goals")).toMatchObject({ choiceRequired: true, allowedChoices: ["target", "source"] });
    expect(preview.fields.find(item => item.path === "state.location")?.allowedChoices).toEqual([]);
    expect(preview.fields.find(item => item.path === "appearance.description")?.allowedChoices).toEqual([]);
    await expect(repo.merge!(f.scope, target.character.id, { expectedCastRevision: preview.target.revision, expectedBoundary: f.boundary, expectedCharacterRevision: preview.target.character.revision, expectedSourceCharacterRevision: preview.source.character.revision, sourceCharacterId: source.character.id, reviewedAliases: ["Mara"], choices: { "story.goals": "source", "appearance.description": "target" }, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "cast_merge_invalid" });
    const merged = await repo.merge!(f.scope, target.character.id, { expectedCastRevision: preview.target.revision, expectedBoundary: f.boundary, expectedCharacterRevision: preview.target.character.revision, expectedSourceCharacterRevision: preview.source.character.revision, sourceCharacterId: source.character.id, reviewedAliases: ["Mara"], choices: { "story.goals": "source" }, idempotencyKey: randomUUID() });
    expect(merged.character.profile).toMatchObject({ "state.location": "harbor", "appearance.description": "", "story.goals": "Harbor" });
    expect(merged.character.fieldSources?.["appearance.description"]).toBe("override");
    expect(merged.character.fieldSources?.["state.condition"]).toBe("override");
    const hidden = await repo.detail(f.scope, source.character.id);
    const undone = await repo.unmerge!(f.scope, target.character.id, { expectedCastRevision: merged.revision, expectedBoundary: f.boundary, expectedCharacterRevision: merged.character.revision, expectedSourceCharacterRevision: hidden.character.revision, mergeEventId: merged.character.activeMerges![0]!.mergeEventId, idempotencyKey: randomUUID() });
    expect(undone.character.profile).toMatchObject({ "state.location": "forest", "appearance.description": "blue eyes", "story.goals": "Forest" });
    const restoredSource = await repo.detail(f.scope, source.character.id);
    const chooseTarget = await repo.merge!(f.scope, target.character.id, { expectedCastRevision: undone.revision, expectedBoundary: f.boundary, expectedCharacterRevision: undone.character.revision, expectedSourceCharacterRevision: restoredSource.character.revision, sourceCharacterId: source.character.id, reviewedAliases: ["Mara"], choices: { "story.goals": "target" }, idempotencyKey: randomUUID() });
    expect(chooseTarget.character.profile["story.goals"]).toBe("Forest");
    expect(chooseTarget.character.fieldSources?.["story.goals"]).toBe("override");
  });

  it("refreshes Chronicle catalog and stored IDs across merge, undo, removal, restoration and duplicate names", async () => {
    const f = await fixture(), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const worldContent = { entities: [{ id: "mara", kind: "npc", name: "Mara" }] };
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify(worldContent)]);
    const memoryId = randomUUID(), factId = randomUUID();
    await pool.query(`INSERT INTO chronicle_memories(id,owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance,entities,entity_ids,metadata)
      VALUES($1,$2,$3,$4,$5,'turn_fiction',1,'Mara and Other meet.',8,0.5,'{}',ARRAY['world:mara'],'{}')`, [memoryId, ownerUserId, f.scope.campaignId, f.worldVersionId, f.evidence.turnId]);
    await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn,entity_ids)
      VALUES($1,$2,$3,$4,$5,1,0,'Mara and Other meet.','mara and other meet.',1,ARRAY['world:mara'])`, [factId, ownerUserId, f.scope.campaignId, f.worldVersionId, f.evidence.turnId]);
    const created = await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "world", worldVersionId: f.worldVersionId, entityId: "mara" }, evidence: { kind: "world", worldVersionId: f.worldVersionId, sourcePath: "/entities/0" } }] });
    const target = created.characterIds[0]!, other = await repo.create(f.scope, { expectedCastRevision: created.revision, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Other", aliases: [], profile: {} });
    const ids = async (table: string, id: string) => (await pool.query(`SELECT entity_ids FROM ${table} WHERE id=$1`, [id])).rows[0].entity_ids as string[];
    const before = await repo.detail(f.scope, target);
    const merged = await repo.merge!(f.scope, target, { expectedCastRevision: other.revision, expectedBoundary: f.boundary, expectedCharacterRevision: before.character.revision, expectedSourceCharacterRevision: other.character.revision, sourceCharacterId: other.character.id, reviewedAliases: ["Other"], choices: {}, idempotencyKey: randomUUID() });
    for (const [table, id] of [["chronicle_memories", memoryId], ["campaign_canonical_facts", factId]]) { const values = await ids(table!, id!); expect(values).toContain(`campaign:${target}`); expect(values).not.toContain(`campaign:${other.character.id}`); }
    const hidden = await repo.detail(f.scope, other.character.id);
    const undone = await repo.unmerge!(f.scope, target, { expectedCastRevision: merged.revision, expectedBoundary: f.boundary, expectedCharacterRevision: merged.character.revision, expectedSourceCharacterRevision: hidden.character.revision, mergeEventId: merged.character.activeMerges![0]!.mergeEventId, idempotencyKey: randomUUID() });
    expect(await ids("chronicle_memories", memoryId)).toContain(`campaign:${other.character.id}`);
    const removed = await repo.changeRemoval!(f.scope, target, "remove", { expectedCastRevision: undone.revision, expectedBoundary: f.boundary, expectedCharacterRevision: undone.character.revision, idempotencyKey: randomUUID() });
    const catalog = buildScopedEntityCatalog({ worldContent, worldVersionId: f.worldVersionId, campaignCharacters: (await repo.current(f.scope)).characters });
    expect(catalog.some(item => item.id === "world:mara" || item.id === `campaign:${target}`)).toBe(false);
    for (const [table, id] of [["chronicle_memories", memoryId], ["campaign_canonical_facts", factId]]) { const values = await ids(table!, id!); expect(values).not.toContain("world:mara"); expect(values).not.toContain(`campaign:${target}`); }
    const restored = await repo.changeRemoval!(f.scope, target, "restore", { expectedCastRevision: removed.revision, expectedBoundary: f.boundary, expectedCharacterRevision: removed.character.revision, idempotencyKey: randomUUID() });
    expect(await ids("chronicle_memories", memoryId)).toEqual(expect.arrayContaining(["world:mara", `campaign:${target}`]));
    const duplicate = await repo.create(f.scope, { expectedCastRevision: restored.revision, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    expect(await ids("chronicle_memories", memoryId)).not.toContain(`campaign:${target}`);
    expect(await ids("chronicle_memories", memoryId)).not.toContain(`campaign:${duplicate.character.id}`);
  });

  it("refreshes scoped Chronicle identity metadata without changing content or embedding state", async () => {
    const f = await fixture(), foreign = await fixture(), repo = createPostgresCampaignCastRepository(pool);
    const seed = async (target: typeof f) => {
      const id = randomUUID();
      await pool.query(`INSERT INTO chronicle_memories(id,owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance,entities,entity_ids,metadata)
        VALUES($1,$2,$3,$4,$5,'turn_fiction',1,'Sera meets the Silver Watcher.',8,0.5,'{}','{}','{"unchanged":true}')`,
      [id, ownerUserId, target.scope.campaignId, target.worldVersionId, target.evidence.turnId]);
      return id;
    };
    const id = await seed(f), foreignId = await seed(foreign);
    await pool.query("INSERT INTO turns(owner_user_id,campaign_id,turn_number,narration) SELECT $1,$2,n,'Sera meets the Silver Watcher.' FROM generate_series(3,262) n", [ownerUserId, f.scope.campaignId]);
    await pool.query("UPDATE campaigns SET active_turn_number=262 WHERE id=$1", [f.scope.campaignId]);
    f.boundary.turnNumber = 262;
    await pool.query(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance,entities,entity_ids,metadata)
      SELECT $1,$2,$3,id,'turn_fiction',turn_number,narration,8,0.5,'{}','{}','{}' FROM turns WHERE campaign_id=$2 AND turn_number>=3`,
    [ownerUserId, f.scope.campaignId, f.worldVersionId]);
    const factId = randomUUID();
    await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn)
      VALUES($1,$2,$3,$4,$5,1,0,'Sera knows the road.','sera knows the road.',1)`, [factId, ownerUserId, f.scope.campaignId, f.worldVersionId, f.evidence.turnId]);
    const before = (await pool.query("SELECT content,content_hash,metadata FROM chronicle_memories WHERE id=$1", [id])).rows[0];
    const receipt = await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "metadata-create", commands: [
      { kind: "create", name: "Sera", aliases: ["Silver Watcher"], origin: { kind: "manual" } }
    ] });
    const characterId = receipt.characterIds[0]!;
    expect((await pool.query("SELECT entity_ids FROM chronicle_memories WHERE id=$1", [id])).rows[0].entity_ids).toContain(`campaign:${characterId}`);
    expect((await pool.query("SELECT count(*)::integer n FROM chronicle_memories WHERE campaign_id=$1 AND entity_ids @> $2::text[]", [f.scope.campaignId, [`campaign:${characterId}`]])).rows[0].n).toBe(261);
    expect((await pool.query("SELECT entity_ids FROM campaign_canonical_facts WHERE id=$1", [factId])).rows[0].entity_ids).toContain(`campaign:${characterId}`);
    expect((await pool.query("SELECT entity_ids FROM chronicle_memories WHERE id=$1", [foreignId])).rows[0].entity_ids).toEqual([]);
    expect((await pool.query("SELECT content,content_hash,metadata FROM chronicle_memories WHERE id=$1", [id])).rows[0]).toEqual(before);
    await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "metadata-rename", commands: [
      { kind: "identity", characterId, name: "Vela", aliases: [] }
    ] });
    expect((await pool.query("SELECT entity_ids FROM chronicle_memories WHERE id=$1", [id])).rows[0].entity_ids).not.toContain(`campaign:${characterId}`);
    expect((await pool.query("SELECT count(*)::integer n FROM chronicle_memories WHERE campaign_id=$1 AND entity_ids @> $2::text[]", [f.scope.campaignId, [`campaign:${characterId}`]])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT entity_ids FROM campaign_canonical_facts WHERE id=$1", [factId])).rows[0].entity_ids).not.toContain(`campaign:${characterId}`);
  });

  it("binds cast changes only to explicitly requested v4 generation bases", async () => {
    const f = await fixture(), repo = createPostgresCampaignCastRepository(pool);
    await removeCast(pool, f.scope.campaignId);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [f.scope.campaignId, ownerUserId]);
    const resolve = (version: "legacy" | "generation-base-v3" | "generation-base-v4", operationKind: "append" | "replace_latest" = "append") =>
      withTransaction(pool, (client) => resolveGenerationAuthoritySnapshot(client, { ...f.scope, operationKind,
        expectedTurnNumber: operationKind === "append" ? 3 : 2, baseIdentityVersion: version }));
    const old = await resolve("generation-base-v3"), first = await resolve("generation-base-v4");
    expect(first.baseIdentity).toMatchObject({ version: "generation-base-v4", castRevision: 0, castTimelineRevision: 0,
      castFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), castCoverageStartTurn: null, castTrackedThroughTurn: null });
    expect(first.castSnapshot).toMatchObject({ characters: [], boundary: { turnNumber: 2, timelineRevision: 0 } });
    await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "base-character", commands: [
      { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }
    ] });
    const next = await resolve("generation-base-v4");
    expect(next.baseIdentity).not.toEqual(first.baseIdentity);
    expect((await resolve("generation-base-v3")).baseIdentity).toEqual(old.baseIdentity);
    expect((await resolve("legacy")).castSnapshot).toBeUndefined();
    const replacement = await resolve("generation-base-v4", "replace_latest");
    expect(replacement.castSnapshot?.boundary.turnNumber).toBe(1);
    expect(replacement.castSnapshot?.characters.some((person) => person.name === "Mara")).toBe(false);
  });

  it("captures generation authority without initializing or creating identities", async () => {
    const f = await fixture();
    await removeCast(pool, f.scope.campaignId);
    const capture = () => withTransaction(pool, (client) => captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: true }));
    const first = await capture();
    expect(first.snapshot).toMatchObject({ revision: 0, characters: [], details: [], coverageStartTurn: null,
      trackedThroughTurn: null, discoveryStatus: "pending", boundary: f.boundary });
    expect(await capture()).toEqual(first);
    expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_state WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_characters WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
    await expect(withTransaction(pool, (client) => captureCastGenerationSnapshotWithClient(client,
      { ...f.scope, ownerUserId: randomUUID() }, { discoveryEnabled: true }))).rejects.toThrow();
  });
  it("captures current source evidence and effective overrides with a stable fingerprint", async () => {
    const f = await fixture(), repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "capture-create", commands: [
      { kind: "create", name: "Mara", aliases: ["The Watcher"], origin: { kind: "discovered" }, evidence: f.evidence }
    ] });
    const characterId = created.characterIds[0]!;
    await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "capture-evidence", commands: [
      { kind: "observe", characterId, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null,
        supersedesObservationId: null, evidence: f.evidence },
      { kind: "override", characterId, field: "appearance.description", value: "green eyes" }
    ] });
    const capture = () => withTransaction(pool, (client) => captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: true }));
    const first = await capture();
    expect(first.snapshot.details.find((detail) => detail.characterId === characterId)).toMatchObject({
      observations: [expect.objectContaining({ value: "blue eyes" })], overrides: [expect.objectContaining({ value: "green eyes" })]
    });
    expect(await capture()).toEqual(first);
    await pool.query("UPDATE turns SET narration='The source was corrected.' WHERE id=$1", [f.evidence.turnId]);
    const corrected = await capture();
    expect(corrected.fingerprint).not.toBe(first.fingerprint);
    expect(corrected.snapshot.details.find((detail) => detail.characterId === characterId)).toMatchObject({
      observations: [], overrides: [expect.objectContaining({ value: "green eyes" })]
    });
    const historical = await withTransaction(pool, (client) => captureCastGenerationSnapshotWithClient(client, f.scope,
      { discoveryEnabled: true, boundary: { turnNumber: 0, timelineRevision: 0 } }));
    expect(historical.snapshot.characters.filter((character) => character.origin.kind !== "protagonist")).toEqual([]);
  });

  it("initializes one linked protagonist concurrently without copying its profile", async () => {
    const { scope, boundary } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const snapshots = await Promise.all([repo.initialize(scope), repo.initialize(scope)]);
    expect(snapshots[0]!.characters[0]!.id).toBe(snapshots[1]!.characters[0]!.id);
    expect(snapshots[0]!.characters[0]).toMatchObject({ name: "Iven", origin: { kind: "protagonist", selectedCharacterId: null }, profile: { "story.role": "courier" } });
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_profiles WHERE campaign_id=$1", [scope.campaignId])).rows[0].n).toBe(0);
    await storeStartingProfile(pool, scope.campaignId, { name: "Iven", profile: { story: { role: "sailor" } } });
    expect((await repo.loadSnapshot(scope, boundary)).characters[0]!.profile["story.role"]).toBe("sailor");
  });

  it("keeps identical names distinct and replays a batch without creating duplicates", async () => {
    const { scope, boundary } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const request = { boundary, idempotencyKey: "create-two", commands: [
      { kind: "create" as const, name: "Mara", aliases: [], origin: { kind: "manual" as const } },
      { kind: "create" as const, name: "Mara", aliases: [], origin: { kind: "manual" as const } }
    ] };
    const receipt = await repo.applyBatch(scope, request);
    expect(receipt.characterIds).toHaveLength(2);
    expect(new Set(receipt.characterIds).size).toBe(2);
    expect(await repo.applyBatch(scope, request)).toEqual(receipt);
    expect((await repo.loadSnapshot(scope, boundary)).characters.filter((c) => c.name === "Mara")).toHaveLength(2);
    await expect(repo.applyBatch(scope, { ...request, commands: [request.commands[0]!] })).rejects.toThrow(/idempotency/i);
  });
  it("retains protagonist observations through export without editing its existing profile", async () => {
    const source = await fixture(), destination = await fixture(), narration = "Iven wears a red coat.";
    await removeCast(pool, destination.scope.campaignId);
    for (const f of [source, destination]) await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.evidence.turnId, narration]);
    await storeStartingProfile(pool, source.scope.campaignId, { name: "Iven", profile: { story: { role: "courier", goals: "Find home" } } });
    const repo = createPostgresCampaignCastRepository(pool);
    const before = await repo.initialize(source.scope), protagonist = before.characters[0]!;
    expect(protagonist.profile).toMatchObject({ "story.role": "courier", "story.goals": "Find home" });
    expect(protagonist.fieldSources).toBeUndefined();
    await repo.applyBatch(source.scope, { boundary: source.boundary, idempotencyKey: "protagonist-evidence", commands: [{
      kind: "observe", characterId: protagonist.id, field: "state.clothing", value: "red coat", mode: "fact", speakerCharacterId: null,
      evidence: { ...source.evidence, quote: narration, sourceHash: sha256(narration) }, supersedesObservationId: null
    }] });
    const after = await repo.detail(source.scope, protagonist.id);
    expect(after.character.profile).toEqual({ ...protagonist.profile, "state.clothing": "red coat" });
    expect(after.character.fieldSources).toMatchObject({ "state.clothing": "observation" });
    expect(after.character.lastObservedTurn).toBe(1);
    expect(after.observations[0]?.value).toBe("red coat");
    await expect(repo.applyBatch(source.scope, { boundary: source.boundary, idempotencyKey: "forbidden-protagonist-edit", commands: [{
      kind: "override", characterId: protagonist.id, field: "story.role", value: "captain"
    }] })).rejects.toThrow(/protagonist/i);
    await withTransaction(pool, async (client) => {
      const payload = await exportCampaignCast(client, source.scope);
      await importCampaignCast(client, destination.scope, payload, { turns: new Map([[source.evidence.turnId, destination.evidence.turnId]]), worlds: new Map() });
    });
    // The profile is not part of the cast payload; an import stores it after the cast.
    await storeStartingProfile(pool, destination.scope.campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    const restored = (await repo.current(destination.scope)).characters[0]!;
    expect(restored.id).not.toBe(protagonist.id);
    expect(restored.profile).toMatchObject({ "story.role": "courier", "state.clothing": "red coat" });
    expect((await repo.detail(destination.scope, restored.id)).observations[0]?.value).toBe("red coat");
  });

  it("rebuilds observations and blank overrides and respects the requested historical boundary", async () => {
    const { scope, boundary, evidence, later } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const receipt = await repo.applyBatch(scope, { boundary, idempotencyKey: "discover", commands: [
      { kind: "create", name: "Mara", aliases: [], origin: { kind: "discovered" }, evidence }
    ] });
    const characterId = receipt.characterIds[0]!;
    await repo.applyBatch(scope, { boundary, idempotencyKey: "observe", commands: [
      { kind: "observe", characterId, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null },
      { kind: "observe", characterId, field: "state.location", value: "forest", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null },
      { kind: "observe", characterId, field: "state.location", value: "harbor", mode: "fact", speakerCharacterId: null, evidence: later, supersedesObservationId: null }
    ] });
    await repo.applyBatch(scope, { boundary, idempotencyKey: "blank", commands: [
      { kind: "override", characterId, field: "appearance.description", value: "" }
    ] });
    const before = await repo.loadSnapshot(scope, boundary);
    const person = before.characters.find((c) => c.id === characterId)!;
    expect(person.profile).toEqual({ "appearance.description": "", "state.location": "harbor" });
    await pool.query("DELETE FROM campaign_cast_profiles WHERE campaign_id=$1", [scope.campaignId]);
    expect(await repo.rebuild(scope)).toEqual(before);
    expect((await repo.loadSnapshot(scope, { turnNumber: 1, timelineRevision: 0 })).characters.find((c) => c.id === characterId)!.profile)
      .toEqual({ "appearance.description": "blue eyes", "state.location": "forest" });
  });

  it("invalidates corrected narration and rejects stale evidence on writes", async () => {
    const { scope, boundary, evidence } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(scope, { boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }] });
    const command = { kind: "observe" as const, characterId: created.characterIds[0]!, field: "appearance.description" as const, value: "blue eyes", mode: "fact" as const, speakerCharacterId: null, evidence, supersedesObservationId: null };
    await repo.applyBatch(scope, { boundary, idempotencyKey: "observe", commands: [command] });
    await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
      VALUES($1,$2,$3,1,'Mara has brown eyes.',$4,'user_edit',$1)`, [ownerUserId, scope.campaignId, evidence.turnId, evidence.sourceHash]);
    expect((await repo.rebuild(scope)).characters.find((c) => c.id === command.characterId)!.profile).toEqual({});
    await expect(repo.applyBatch(scope, { boundary, idempotencyKey: "stale-source", commands: [command] })).rejects.toThrow(/evidence/i);
  });

  it("rejects foreign ownership, foreign characters, foreign evidence, and stale boundaries atomically", async () => {
    const a = await fixture(), b = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(a.scope, { boundary: a.boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }] });
    await expect(repo.loadSnapshot({ ...a.scope, ownerUserId: randomUUID() }, a.boundary)).rejects.toThrow(/not found/i);
    await expect(repo.applyBatch(b.scope, { boundary: b.boundary, idempotencyKey: "foreign-character", commands: [{ kind: "override", characterId: created.characterIds[0]!, field: "story.role", value: "queen" }] })).rejects.toThrow();
    await expect(repo.applyBatch(a.scope, { boundary: a.boundary, idempotencyKey: "foreign-source", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "discovered" }, evidence: b.evidence }] })).rejects.toThrow(/evidence/i);
    await expect(repo.applyBatch(a.scope, { boundary: { ...a.boundary, timelineRevision: 1 }, idempotencyKey: "stale", commands: [{ kind: "create", name: "New", aliases: [], origin: { kind: "manual" } }] })).rejects.toThrow(/boundary/i);
    expect((await repo.loadSnapshot(a.scope, a.boundary)).characters).toHaveLength(2);
  });

  it("enforces source and supersession campaign relationships in PostgreSQL", async () => {
    const a = await fixture(), b = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(a.scope, { boundary: a.boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }] });
    const eventId = (await pool.query("SELECT id FROM campaign_cast_events WHERE campaign_id=$1 AND idempotency_key='manual'", [a.scope.campaignId])).rows[0].id;
    await expect(pool.query(`INSERT INTO campaign_cast_observations(id,owner_user_id,campaign_id,character_id,event_id,field,value,mode,evidence)
      VALUES($1,$2,$3,$4,$5,'story.role','courier','fact',$6)`, [randomUUID(), ownerUserId, a.scope.campaignId, created.characterIds[0], eventId, JSON.stringify(b.evidence)])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query(`INSERT INTO campaign_cast_characters(id,owner_user_id,campaign_id,origin,first_observed_turn)
      VALUES($1,$2,$3,$4,0)`, [randomUUID(), randomUUID(), a.scope.campaignId, JSON.stringify({ kind: "manual" })])).rejects.toMatchObject({ code: "23503" });
  });

  it("admits a world occurrence once, and never mutates the world or protagonist through cast events", async () => {
    const { scope, boundary, worldVersionId } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const command = { kind: "create" as const, name: "Mara", aliases: [], origin: { kind: "world" as const, worldVersionId, entityId: "mara" }, evidence: { kind: "world" as const, worldVersionId, sourcePath: "/entities/0" } };
    await repo.applyBatch(scope, { boundary, idempotencyKey: "world", commands: [command] });
    expect((await repo.loadSnapshot(scope, { turnNumber: 1, timelineRevision: 0 })).characters.map((c) => c.name)).toEqual(["Iven"]);
    await expect(repo.applyBatch(scope, { boundary, idempotencyKey: "duplicate-world", commands: [command] })).rejects.toThrow();
    const protagonist = (await repo.loadSnapshot(scope, boundary)).characters.find((c) => c.origin.kind === "protagonist")!;
    await expect(repo.applyBatch(scope, { boundary, idempotencyKey: "hero", commands: [{ kind: "override", characterId: protagonist.id, field: "story.role", value: "queen" }] })).rejects.toThrow(/protagonist/i);
    expect((await pool.query("SELECT content FROM world_versions WHERE id=$1", [worldVersionId])).rows[0].content.entities).toEqual([{ id: "mara", name: "Mara" }]);
  });

  it("requires discovered identities to originate in accepted narration, not an arbitrary world object", async () => {
    const { scope, boundary, worldVersionId } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    await expect(repo.applyBatch(scope, { boundary, idempotencyKey: "false-discovery", commands: [{ kind: "create", name: "Invented", aliases: [], origin: { kind: "discovered" }, evidence: { kind: "world", worldVersionId, sourcePath: "/entities/0" } }] })).rejects.toThrow(/evidence/i);
  });

  it("validates event payload shape and restores identity, pin, ignore, and cleared override events", async () => {
    const { scope, boundary, evidence } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(scope, { boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }] });
    const characterId = created.characterIds[0]!;
    await repo.applyBatch(scope, { boundary, idempotencyKey: "edit", commands: [
      { kind: "observe", characterId, field: "appearance.description", value: "blue eyes", mode: "fact", evidence, speakerCharacterId: null, supersedesObservationId: null },
      { kind: "override", characterId, field: "appearance.description", value: "" },
      { kind: "identity", characterId, name: "Captain Mara", aliases: ["Mara"] },
      { kind: "pin", characterId, value: true }, { kind: "ignore", characterId, value: true },
      { kind: "clear_override", characterId, field: "appearance.description" }
    ] });
    const snapshot = await repo.rebuild(scope);
    expect(snapshot.characters.find((person) => person.id === characterId)).toMatchObject({ name: "Captain Mara", aliases: ["Mara"], pinned: true, ignored: true, profile: { "appearance.description": "blue eyes" } });
    await expect(repo.applyBatch(scope, { boundary, idempotencyKey: "invalid", commands: [{ kind: "override", characterId, field: "story.role", value: "Roll 1d20+4" }] })).rejects.toThrow(/mechanics/i);
    expect(await repo.loadSnapshot(scope, boundary)).toEqual(snapshot);
  });

  it("enforces same-character supersession and rolls back a partially invalid batch", async () => {
    const a = await fixture(), b = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(a.scope, { boundary: a.boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }] });
    const other = await repo.applyBatch(b.scope, { boundary: b.boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }] });
    const source = await repo.applyBatch(b.scope, { boundary: b.boundary, idempotencyKey: "observe", commands: [{ kind: "observe", characterId: other.characterIds[0]!, field: "story.role", value: "courier", mode: "fact", evidence: b.evidence, speakerCharacterId: null, supersedesObservationId: null }] });
    await expect(pool.query(`INSERT INTO campaign_cast_observations(id,owner_user_id,campaign_id,character_id,event_id,field,value,mode,evidence,supersedes_observation_id)
      VALUES($1,$2,$3,$4,$5,'story.role','sailor','fact',$6,$7)`, [randomUUID(), ownerUserId, a.scope.campaignId, created.characterIds[0], created.eventId, JSON.stringify(a.later), source.observationIds[0]])).rejects.toMatchObject({ code: "23503" });
    const before = await repo.loadSnapshot(a.scope, a.boundary);
    await expect(repo.applyBatch(a.scope, { boundary: a.boundary, idempotencyKey: "partial", commands: [
      { kind: "create", name: "New person", aliases: [], origin: { kind: "manual" } },
      { kind: "override", characterId: other.characterIds[0]!, field: "story.role", value: "queen" }
    ] })).rejects.toThrow();
    expect(await repo.loadSnapshot(a.scope, a.boundary)).toEqual(before);
  });

  it("retains user authority and admits fresh evidence when introduction narration is corrected", async () => {
    const { scope, boundary, evidence, later } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(scope, { boundary, idempotencyKey: "discover", commands: [
      { kind: "create", name: "Mara", aliases: [], origin: { kind: "discovered" }, evidence },
      { kind: "create", name: "Other Mara", aliases: [], origin: { kind: "discovered" }, evidence }
    ] });
    const [editedId, observedId] = created.characterIds as [string, string];
    await repo.applyBatch(scope, { boundary, idempotencyKey: "edit", commands: [{ kind: "override", characterId: editedId, field: "story.role", value: "captain" }] });
    await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
      VALUES($1,$2,$3,1,'Mara arrived quietly.',$4,'user_edit',$1)`, [ownerUserId, scope.campaignId, evidence.turnId, evidence.sourceHash]);
    expect((await repo.rebuild(scope)).characters.find((c) => c.id === editedId)?.profile).toEqual({ "story.role": "captain" });
    expect((await repo.loadSnapshot(scope, boundary)).characters.find((c) => c.id === observedId)).toBeUndefined();
    await repo.applyBatch(scope, { boundary, idempotencyKey: "refresh", commands: [{ kind: "observe", characterId: observedId, field: "state.location", value: "harbor", mode: "fact", speakerCharacterId: null, evidence: later, supersedesObservationId: null }] });
    expect((await repo.rebuild(scope)).characters.find((c) => c.id === observedId)?.profile).toEqual({ "state.location": "harbor" });
    expect((await repo.loadSnapshot(scope, { turnNumber: 1, timelineRevision: 0 })).characters.map((c) => c.id)).not.toContain(editedId);
  });
  it("locates attributed facts through a scoped mention while rejecting mention-only and corrected text", async () => {
    for (const narration of ["Mara waits.", "Mara has blue eyes."]) {
      const f = await fixture();
      await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.evidence.turnId, narration]);
      const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
      const id = (await repo.create(f.scope, { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} })).character.id;
      const source = { ...f.evidence, quote: "Mara", sourceHash: sha256(narration) };
      await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "mention", characterId: id, kindOfMention: "lexical", evidence: source, sourceRange: { turnId: source.turnId, narrationRevision: 0, sourceHash: source.sourceHash, paragraphId: "p1", start: 0, end: 4 } }] });
      const detail = await repo.detail(f.scope, id), request = { expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary };
      const context = await repo.draftPreviewContext!(f.scope, id, request);
      expect(context.evidence).toHaveLength(narration.includes("blue") ? 1 : 0);
      if (context.evidence.length) {
        expect(context.evidence[0]?.quote).toBe(narration);
        await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id) VALUES($1,$2,$3,1,'Mara leaves.',$4,'user_edit',$1)`, [ownerUserId, f.scope.campaignId, source.turnId, source.sourceHash]);
        await expect(repo.edit(f.scope, id, { ...request, idempotencyKey: randomUUID(), setOverrides: { "appearance.eyes": "blue eyes" }, draftEvidenceFences: [{ path: "appearance.eyes", value: "blue eyes", evidence: context.evidence }] })).rejects.toMatchObject({ code: "cast_draft_evidence_changed" });
      }
    }
  });
  it("removes detached mention evidence from previews and invalidates an existing fence", async () => {
    const f = await fixture(), narration = "Mara has blue eyes.";
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.evidence.turnId, narration]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const id = (await repo.create(f.scope, { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} })).character.id;
    const source = { ...f.evidence, quote: "Mara", sourceHash: sha256(narration) };
    const range = { turnId: source.turnId, narrationRevision: 0, sourceHash: source.sourceHash, paragraphId: "p1", start: 0, end: 4 };
    const attachment = await withTransaction(pool, client => applyCastBatchWithClient(client, f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "mention", characterId: id, evidence: source }] }, { attachment: { characterId: id, basis: "unique_name", sourceRanges: [range] } }));
    const detail = await repo.detail(f.scope, id), request = { expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary };
    const preview = await repo.draftPreviewContext!(f.scope, id, request);
    expect(preview.evidence).toHaveLength(1);
    await repo.detachAttachment(f.scope, id, attachment.eventId, { ...request, idempotencyKey: randomUUID() });
    await expect(repo.edit(f.scope, id, { ...request, idempotencyKey: randomUUID(), setOverrides: { "appearance.eyes": "blue eyes" }, draftEvidenceFences: [{ path: "appearance.eyes", value: "blue eyes", evidence: preview.evidence }] })).rejects.toMatchObject({ code: "cast_draft_evidence_changed" });
    const current = await repo.detail(f.scope, id);
    const after = await repo.draftPreviewContext!(f.scope, id, { expectedCastRevision: current.revision, expectedCharacterRevision: current.character.revision, expectedBoundary: current.boundary });
    expect(after.evidence).toEqual([]);
  });
  it("rejects stale draft evidence atomically on both save paths", async () => {
    for (const [seeded, stale] of [[false, false], [true, false], [false, true], [true, true]] as const) {
      const f = await fixture(), narration = seeded ? "Mara has blue eyes." : "Mara is kind.";
      await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.evidence.turnId, narration]);
      const evidence = { ...f.evidence, sourceHash: sha256(narration), quote: narration };
      const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
      let id: string;
      if (seeded) {
        await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.worldVersionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [{ id: "mara", name: "Mara", campaignUse: "supporting", characterText: "", profile: {} }] })]);
        const preview = await repo.fromWorldPreview!(f.scope, { characterId: "mara" });
        const result = await repo.fromWorld!(f.scope, { characterId: "mara", expectedWorldVersionId: f.worldVersionId, previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() });
        id = result.character.id;
      } else {
        id = (await repo.create(f.scope, { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} })).character.id;
      }
      await repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: id, field: seeded ? "appearance.description" : "story.role", value: seeded ? "blue eyes" : "kind", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null }] });
      const detail = await repo.detail(f.scope, id);
      const request = { expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary };
      const context = await repo.draftPreviewContext!(f.scope, id, request);
      expect(context.evidence).toHaveLength(1);
      const path = seeded ? "appearance.eyes" : "story.personality", value = seeded ? "blue eyes" : "kind";
      if (stale) await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id) VALUES($1,$2,$3,1,'Mara leaves.',$4,'user_edit',$1)`, [ownerUserId, f.scope.campaignId, evidence.turnId, evidence.sourceHash]);
      const before = await pool.query("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [f.scope.campaignId]);
      const write = { ...request, idempotencyKey: randomUUID(), draftEvidenceFences: [{ path, value, evidence: context.evidence }] };
      const save = seeded ? repo.editAuthoredProfile!(f.scope, id, { ...write, set: { "appearance.eyes": value } }) : repo.edit(f.scope, id, { ...write, setOverrides: { "story.personality": value } });
      if (stale) {
        await expect(save).rejects.toMatchObject({ code: "cast_draft_evidence_changed" });
        expect((await pool.query("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual(before.rows);
      } else {
        await expect(save).resolves.toMatchObject({ character: { id } });
      }
    }
  });
});
