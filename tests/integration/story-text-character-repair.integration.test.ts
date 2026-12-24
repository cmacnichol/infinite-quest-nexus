import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalizeWorldContent } from "../../packages/contracts/src/world-library.js";
import { startStartingCharacterPortrait } from "../../packages/database/src/campaign-cast-auto-photo-repository.js";
import { applyCastBatchWithClient, ensureStartingCharacterCastRow } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { writeStartingCharacterProfile } from "../../packages/database/src/starting-profile-repository.js";
import { repairStoryTextCharacters } from "../../packages/database/src/story-text-character-repair.js";
import { supportsSecureGeneratedArchiveStaging } from "../../services/api/src/archive-io.js";
import { createPortableImportExportComposition } from "../../services/runtime/src/portable-import-export-composition.js";
import { branchCampaign, migrateCampaignWorld } from "../helpers/memory-aware-services.js";
import { createProvider } from "../helpers/provider-application-fixtures.js";
import { removeCast } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL && supportsSecureGeneratedArchiveStaging() ? describe : describe.skip;

integration("story TXT character repair", () => {
  let pool: DatabasePool, ownerUserId: string, root: string;
  let imports: Awaited<ReturnType<typeof createPortableImportExportComposition>>;
  const worlds = new Map<string, { ownerUserId: string; worldId: string; worldVersionId: string; content: ReturnType<typeof canonicalizeWorldContent> }>();
  const characters = [
    { id: "ilsa", name: "Ilsa Fenn", characterText: "Keeps the harbor ledgers." },
    { id: "oren", name: "Oren Hale", characterText: "Reads the tides.", profile: { story: { personality: "Patient and exact." }, appearance: { hair: "Copper" } } },
    { id: "nia", name: "Nia Vale", characterText: "Steers the ferry.", rpgStats: [{ id: "stat-navigation", name: "Navigation", value: 40 }] },
    // A turn reads only a stat that has an id.
    { id: "piet", name: "Piet Moor", characterText: "Mends the nets.", rpgStats: [{ name: "Patience", value: 60 }] },
  ];

  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    root = await mkdtemp(join(tmpdir(), "story-text-repair-"));
    const unused = async (): Promise<never> => { throw new Error("Not used by a story TXT import."); };
    imports = await createPortableImportExportComposition({
      pool, roots: { archiveRoot: root, assetRoot: root }, worlds: {} as never, leaseOwner: "story-text-repair",
      provider: { convertTemplate: unused },
      targets: { readTargetWorldVersion: async ({ worldVersionId }: { worldVersionId: string }) => worlds.get(worldVersionId)! },
      exports: { buildCampaignArchive: unused, buildWorldJson: unused },
    } as never);
  });
  afterAll(async () => {
    await imports?.close();
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function createVersion(playableCharacters: readonly Record<string, unknown>[] = characters, previous?: { worldId: string }) {
    const content = canonicalizeWorldContent({ world: { title: "Fog Harbor" }, playableCharacters });
    const worldId = previous?.worldId ?? (await pool.query("INSERT INTO worlds (owner_user_id,title) VALUES ($1,'Fog Harbor') RETURNING id", [ownerUserId])).rows[0].id as string;
    const worldVersionId = (await pool.query(`INSERT INTO world_versions (world_id,owner_user_id,version_number,content)
      VALUES ($1,$2,(SELECT count(*)+1 FROM world_versions WHERE world_id=$1),$3::jsonb) RETURNING id`, [worldId, ownerUserId, JSON.stringify(content)])).rows[0].id as string;
    worlds.set(worldVersionId, { ownerUserId, worldId, worldVersionId, content });
    return { worldId, worldVersionId };
  }

  async function importStory(selectedCharacterId = "oren", world?: { worldId: string; worldVersionId: string }) {
    const { worldId, worldVersionId } = world ?? await createVersion();
    const bytes = new TextEncoder().encode(["The harbor bell rings twice.", "Oren Hale lifts the lantern."]
      .map((outcome, index) => `-- Turn ${index + 1} --\nAction\n------\nWait ${randomUUID()}.\nOutcome\n-------\n${outcome}\n`).join(""));
    const destination = { kind: "existing_world_version" as const, worldId, worldVersionId };
    const staged = await imports.stageInput({ owner: { ownerUserId }, operationScopeId: randomUUID(), leaseOwner: "story-text-repair",
      expiresAt: new Date(Date.now() + 600_000).toISOString(), byteLength: bytes.byteLength, source: [bytes] } as never);
    const preview = await imports.previewStoryText({ ownerUserId, stagedInput: staged.stagedInput, kind: "story_text", destination, selectedCharacterId });
    const committed = await imports.commit({ ownerUserId, kind: "story_text", destination: preview.destination,
      previewHandle: { token: preview.previewHandle.token }, idempotencyKey: `repair-${randomUUID()}` } as never);
    return { campaignId: (committed.result as unknown as { campaignId: string }).campaignId, worldId, worldVersionId };
  }

  /** Leaves the campaign as builds before the import fix stored it: no character, no profile and no cast. */
  async function loseCharacter(campaignId: string) {
    await removeCast(pool, campaignId);
    await pool.query("DELETE FROM campaign_character_profile_edits WHERE campaign_id=$1", [campaignId]);
    await pool.query("UPDATE campaigns SET selected_character_id=NULL,character_snapshot=NULL,legacy_settings='{}' WHERE id=$1", [campaignId]);
    await pool.query(`UPDATE campaign_state SET import_provenance=jsonb_build_object('sourceType','portable_story_text','importId',import_provenance->>'importId')
      WHERE campaign_id=$1`, [campaignId]);
  }

  async function lostStory(selectedCharacterId?: string) {
    const story = await importStory(selectedCharacterId);
    await loseCharacter(story.campaignId);
    return story;
  }

  async function character(campaignId: string) {
    return (await pool.query(`SELECT c.selected_character_id,c.character_snapshot,starting.character_profile,starting.character_profile_revision,
        (SELECT jsonb_agg(jsonb_build_object('revision',e.revision,'previous',e.previous_profile,'next',e.next_profile,'source',e.edit_source) ORDER BY e.revision)
           FROM campaign_character_profile_edits e WHERE e.campaign_id=c.id) AS edits
      FROM campaigns c JOIN campaign_starting_profiles starting ON starting.campaign_id=c.id WHERE c.id=$1`, [campaignId])).rows[0];
  }

  /** The whole story and its state, which no repair may change. */
  async function story(campaignId: string) {
    return (await pool.query(`SELECT to_jsonb(state) AS state,c.legacy_settings,c.world_version_id,c.active_turn_number,
        (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.turn_number) FROM turns t WHERE t.campaign_id=c.id) AS turns,
        (SELECT jsonb_agg(m.content ORDER BY m.ordinal) FROM chronicle_memories m WHERE m.campaign_id=c.id) AS memories
      FROM campaigns c JOIN campaign_state state ON state.campaign_id=c.id WHERE c.id=$1`, [campaignId])).rows[0];
  }

  const origin = async (campaignId: string) => (await pool.query("SELECT origin FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist'", [campaignId])).rows[0]?.origin;
  const repair = (campaignId: string, apply = true) => repairStoryTextCharacters(pool, { ownerUserId, campaignId, apply });
  const repairWithStats = (campaignId: string, apply = true) => repairStoryTextCharacters(pool, { ownerUserId, campaignId, apply, turnStatsOn: true });
  const settings = async (campaignId: string) => (await pool.query("SELECT legacy_settings FROM campaigns WHERE id=$1", [campaignId])).rows[0].legacy_settings;
  const statsEvents = async (campaignId: string) => (await pool.query("SELECT count(*)::int AS count FROM activity_events WHERE campaign_id=$1 AND event_type='story_text_stats_turned_on'", [campaignId])).rows[0].count;
  async function queueGeneration(campaignId: string) {
    const provider = await createProvider(pool, { name: `Text ${randomUUID()}`, providerType: "openai_compatible", providerRole: "text", baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "fixture", contextWindow: 32_000, maxOutputTokens: 1_000 } as never, "story-text-repair-secret");
    return (await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES ($1,$2,$3,$4,3,'Wait.','queued') RETURNING id`, [ownerUserId, campaignId, provider.id, randomUUID()])).rows[0].id as string;
  }

  it.each([["with a profile", "oren", "Oren Hale"], ["without a profile", "ilsa", "Ilsa Fenn"]])("gives back a character %s as a fixed import stores it", async (_label, id, name) => {
    const { campaignId } = await importStory(id);
    const imported = await character(campaignId);
    expect(imported).toMatchObject({ selected_character_id: id, character_snapshot: { name } });
    await loseCharacter(campaignId);
    const lost = await character(campaignId), before = await story(campaignId);
    expect(lost).toMatchObject({ selected_character_id: null, character_snapshot: null, character_profile: null });

    const expected = { campaignId, characterId: id, characterName: name, keptEditedProfile: false, startsPortrait: false, sameNameCastCharacterIds: [] };
    expect(await repair(campaignId, false)).toEqual([expect.objectContaining({ ...expected, outcome: "would_repair" })]);
    expect(await character(campaignId)).toEqual(lost);
    expect(await origin(campaignId)).toBeUndefined();

    expect(await repair(campaignId)).toEqual([expect.objectContaining({ ...expected, outcome: "repaired" })]);
    expect(await character(campaignId)).toEqual(imported);
    expect(await origin(campaignId)).toEqual({ kind: "protagonist", selectedCharacterId: id });
    expect(await story(campaignId)).toEqual(before);
    expect((await pool.query("SELECT details FROM activity_events WHERE campaign_id=$1 AND event_type='story_text_character_repaired'", [campaignId])).rows)
      .toEqual([{ details: { characterId: id, keptEditedProfile: false } }]);

    expect(await repair(campaignId)).toEqual([]);
    expect(await character(campaignId)).toEqual(imported);
  });

  it("keeps a profile that the player wrote since the import", async () => {
    const { campaignId } = await lostStory();
    const written = { name: "Oren the Bold", profile: { story: { personality: "Loud." } } };
    await withTransaction(pool, client => writeStartingCharacterProfile(client, { ownerUserId, campaignId }, written as never, "manual"));
    expect(await origin(campaignId)).toEqual({ kind: "protagonist", selectedCharacterId: null });
    const before = await character(campaignId);

    expect(await repair(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", characterId: "oren", keptEditedProfile: true })]);
    const after = await character(campaignId);
    expect(after).toMatchObject({ selected_character_id: "oren", character_snapshot: { name: "Oren Hale" }, character_profile: { name: "Oren the Bold" } });
    expect(after).toMatchObject({ character_profile: before.character_profile, character_profile_revision: before.character_profile_revision, edits: before.edits });
    expect(await origin(campaignId)).toEqual({ kind: "protagonist", selectedCharacterId: "oren" });
  });

  it("uses the world version of the import after a world update, and the campaign can branch again", async () => {
    const { campaignId, worldId } = await lostStory();
    const later = await createVersion([{ id: "oren", name: "Oren Hale", characterText: "Left the harbor." }], { worldId });
    await migrateCampaignWorld(pool, campaignId, { worldVersionId: later.worldVersionId, note: "" });
    const branch = () => branchCampaign(pool, campaignId, { targetTurnNumber: 1, title: "Harbor branch" });
    await expect(branch()).rejects.toThrow("campaigns_character_snapshot_object_check");

    expect(await repair(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", characterId: "oren" })]);
    const repaired = { selected_character_id: "oren", character_snapshot: { characterText: "Reads the tides." }, character_profile: { name: "Oren Hale" } };
    expect(await character(campaignId)).toMatchObject(repaired);
    expect(await character((await branch()).id)).toMatchObject(repaired);
  });

  it("skips a campaign with an unfinished generation and repairs it afterwards", async () => {
    const { campaignId } = await lostStory();
    const jobId = await queueGeneration(campaignId);
    for (const apply of [false, true]) expect(await repair(campaignId, apply)).toEqual([{ campaignId, title: expect.any(String), outcome: "skipped", reason: "generation_unfinished" }]);
    expect((await character(campaignId)).selected_character_id).toBeNull();
    await pool.query("DELETE FROM generation_jobs WHERE id=$1", [jobId]);
    expect(await repair(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired" })]);
  });

  it("skips a campaign whose import record is not in this database", async () => {
    const { campaignId } = await lostStory();
    await pool.query("UPDATE campaign_state SET import_provenance=jsonb_set(import_provenance,'{importId}',to_jsonb($2::text)) WHERE campaign_id=$1", [campaignId, randomUUID()]);
    expect(await repair(campaignId)).toEqual([{ campaignId, title: expect.any(String), outcome: "skipped", reason: "import_record_missing" }]);
    expect((await character(campaignId)).selected_character_id).toBeNull();
  });

  it("skips a character that is not in the world version, and goes on after a campaign that fails", async () => {
    const [missing, broken, good] = [await lostStory(), await lostStory(), await lostStory()];
    const setContent = (story: { worldVersionId: string }, content: unknown) => pool.query("UPDATE world_versions SET content=$2::jsonb WHERE id=$1", [story.worldVersionId, JSON.stringify(content)]);
    await setContent(missing, { ...worlds.get(missing.worldVersionId)!.content, playableCharacters: [characters[0]] });
    await setContent(broken, { playableCharacters: "unreadable" });
    const lost = [await character(missing.campaignId), await character(broken.campaignId)];

    const results = await repairStoryTextCharacters(pool, { ownerUserId, apply: true });
    const result = (story: { campaignId: string }) => results.find(item => item.campaignId === story.campaignId);
    expect(result(missing)).toMatchObject({ outcome: "skipped", reason: "character_unavailable" });
    expect(result(broken)).toMatchObject({ outcome: "failed", error: expect.stringContaining("playableCharacters") });
    expect(result(good)).toMatchObject({ outcome: "repaired", characterId: "oren" });
    expect([await character(missing.campaignId), await character(broken.campaignId)]).toEqual(lost);
  });

  it("names a cast character that the story already has under the same name, and leaves it", async () => {
    const { campaignId } = await lostStory();
    const scope = { ownerUserId, campaignId };
    const castId = await withTransaction(pool, async client => {
      await ensureStartingCharacterCastRow(client, scope);
      return (await applyCastBatchWithClient(client, scope, { boundary: { turnNumber: 2, timelineRevision: 0 }, idempotencyKey: randomUUID(),
        commands: [{ kind: "create", name: "oren hale", aliases: [], origin: { kind: "manual" } }] } as never)).characterIds[0];
    });
    for (const apply of [false, true]) expect(await repair(campaignId, apply)).toEqual([expect.objectContaining({ sameNameCastCharacterIds: [castId] })]);
    expect((await pool.query("SELECT count(*)::int AS count FROM campaign_cast_characters WHERE campaign_id=$1", [campaignId])).rows[0].count).toBe(2);
  });

  it("says when the campaign's own setting starts a portrait, without starting it in the preview", async () => {
    const { campaignId } = await lostStory(), off = (await lostStory()).campaignId;
    // An earlier choice about this character counts, and also ends the campaign's own setting for them.
    const scope = { ownerUserId, campaignId: off };
    await createProvider(pool, { name: `Image ${randomUUID()}`, providerType: "openai_compatible", providerRole: "image", baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "fixture-image", isDefault: true } as never, "story-text-repair-secret");
    await withTransaction(pool, async client => {
      const characterId = await ensureStartingCharacterCastRow(client, scope);
      await applyCastBatchWithClient(client, scope, { boundary: { turnNumber: 2, timelineRevision: 0 }, idempotencyKey: randomUUID(),
        commands: [{ kind: "set_automation", characterId, autoPhoto: false }] } as never);
    });
    const jobs = async (id = campaignId) => (await pool.query("SELECT count(*)::int AS count FROM image_jobs WHERE campaign_id=$1", [id])).rows[0].count;
    await withTransaction(pool, client => startStartingCharacterPortrait(client, { ownerUserId, campaignId }));
    expect(await jobs()).toBe(0);
    expect(await repair(campaignId, false)).toEqual([expect.objectContaining({ outcome: "would_repair", startsPortrait: true })]);
    expect(await jobs()).toBe(0);
    expect(await repair(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", startsPortrait: true })]);
    expect(await jobs()).toBe(1);
    expect(await repair(off)).toEqual([expect.objectContaining({ outcome: "repaired", startsPortrait: false })]);
    expect(await jobs(off)).toBe(0);
  });

  it("leaves stats off and says so, unless they are asked for", async () => {
    const { campaignId } = await importStory("nia");
    const imported = await settings(campaignId);
    expect(imported).toMatchObject({ useRpgStats: true });
    await loseCharacter(campaignId);
    const state = async () => (await story(campaignId)).state, before = await state();
    expect(before.rpg_stats).toMatchObject([{ name: "Navigation", value: 40 }]);

    expect(await repair(campaignId, false)).toEqual([expect.objectContaining({ outcome: "would_repair", stats: "off" })]);
    expect(await repairWithStats(campaignId, false)).toEqual([expect.objectContaining({ outcome: "would_repair", stats: "on" })]);
    expect(await settings(campaignId)).toEqual({});

    expect(await repairWithStats(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", characterId: "nia", stats: "on" })]);
    expect(await settings(campaignId)).toEqual({ useRpgStats: imported.useRpgStats });
    expect(await state()).toEqual(before);
    expect(await statsEvents(campaignId)).toBe(1);
    expect(await repairWithStats(campaignId)).toEqual([]);
  });

  it("turns stats on in a campaign that was repaired before, and changes nothing else", async () => {
    const { campaignId } = await lostStory("nia");
    expect(await repair(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", stats: "off" })]);
    expect(await settings(campaignId)).toEqual({});
    const repaired = await character(campaignId), before = await story(campaignId), title = expect.any(String);
    expect(await repair(campaignId)).toEqual([]);

    const jobId = await queueGeneration(campaignId);
    expect(await repairWithStats(campaignId)).toEqual([{ campaignId, title, outcome: "skipped", reason: "generation_unfinished" }]);
    await pool.query("DELETE FROM generation_jobs WHERE id=$1", [jobId]);
    expect(await repairWithStats(campaignId, false)).toEqual([{ campaignId, title, outcome: "would_turn_stats_on" }]);
    expect(await story(campaignId)).toEqual(before);

    expect(await repairWithStats(campaignId)).toEqual([{ campaignId, title, outcome: "stats_turned_on" }]);
    expect(await character(campaignId)).toEqual(repaired);
    expect(await story(campaignId)).toEqual({ ...before, legacy_settings: { useRpgStats: true } });
    expect(await statsEvents(campaignId)).toBe(1);
    expect(await repairWithStats(campaignId)).toEqual([]);
  });

  it("turns no stats on without a stat that a turn can read, or where the setting was chosen", async () => {
    for (const id of ["oren", "piet"]) {
      const { campaignId } = await lostStory(id);
      expect(await repairWithStats(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", characterId: id, stats: "none" })]);
      expect(await settings(campaignId)).toEqual({});
      expect(await repairWithStats(campaignId)).toEqual([]);
    }
    const { campaignId } = await lostStory("nia");
    await pool.query("UPDATE campaigns SET legacy_settings='{\"useRpgStats\":false}' WHERE id=$1", [campaignId]);
    expect(await repairWithStats(campaignId)).toEqual([expect.objectContaining({ outcome: "repaired", stats: "off" })]);
    expect(await repairWithStats(campaignId)).toEqual([]);
    expect(await settings(campaignId)).toEqual({ useRpgStats: false });

    // Not a story TXT import.
    const other = (await lostStory("nia")).campaignId;
    await pool.query("UPDATE campaign_state SET import_provenance='{}' WHERE campaign_id=$1", [other]);
    expect(await repairWithStats(other)).toEqual([]);
    expect(await settings(other)).toEqual({});
  });

  it("repairs every affected campaign of the owner and nothing else", async () => {
    const lost = [await lostStory(), await lostStory("ilsa")].map(item => item.campaignId);
    const intact = (await importStory()).campaignId;
    // A campaign without a character that did not come from a story TXT.
    const other = (await lostStory()).campaignId;
    await pool.query("UPDATE campaign_state SET import_provenance='{}' WHERE campaign_id=$1", [other]);
    const before = [await character(intact), await character(other)];

    expect(await repairStoryTextCharacters(pool, { ownerUserId: randomUUID(), apply: true })).toEqual([]);
    expect((await character(lost[0]!)).selected_character_id).toBeNull();

    const results = await repairStoryTextCharacters(pool, { ownerUserId, apply: true });
    expect(results.filter(item => item.outcome === "repaired").map(item => item.campaignId).sort()).toEqual([...lost].sort());
    expect([await character(intact), await character(other)]).toEqual(before);
  });
});
