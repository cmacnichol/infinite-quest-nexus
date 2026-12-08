import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CastCommand } from "../../packages/contracts/src/campaign-cast.js";
import { campaignTransferCommitRequestSchema, campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { campaignCharacterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { readEffectiveStartingProfileAt } from "../../packages/database/src/campaign-cast-profile-proposal-split.js";
import { createPostgresCampaignCastRepository, readPointOfViewCastWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { createPostgresCampaignAuthorityAdapters } from "../../packages/database/src/campaign-state-repository.js";
import { loadChronicleEntityCatalog } from "../../packages/database/src/chronicle-entity-catalog.js";
import { loadPostgresChronicleGenerationAuthorityContext } from "../../packages/database/src/chronicle-generation-context.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { readStartingProfile } from "../../packages/database/src/starting-profile-repository.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { readTurnVisualReference } from "../../packages/database/src/turn-visual-reference.js";
import { organizeCampaignCharacterProfileForOwner } from "../../services/runtime/src/provider-character-organization-adapter.js";
import { branchCampaign, getCampaignCharacterProfile, importLegacyStory, listCampaigns, previewCampaignWorldTransfer, rewindCampaign, transferCampaignWorld, updateCampaignCharacterProfile } from "../helpers/memory-aware-services.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Starting Character profile view", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  const person = (name: string, role = "courier") => campaignCharacterProfileSchema.parse({ name, profile: { story: { role } } });
  async function fixture() {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Starting profile ${randomUUID()}`;
    const { campaignId } = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "starting-profile.story", story }));
    const scope = { ownerUserId, campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const characterId = (await repo.initialize(scope)).characters.find(item => item.origin.kind === "protagonist")!.id;
    return { scope, repo, characterId };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const setColumn = (f: Fixture, profile: unknown, revision: number) => pool.query(
    "UPDATE campaigns SET character_profile=$2,character_profile_revision=$3 WHERE id=$1", [f.scope.campaignId, profile === null ? null : JSON.stringify(profile), revision]);
  /** No writer emits this command in release 9a, so the journal row is fixture data, as release 9b will store it. */
  async function setJournal(f: Fixture, profile: ReturnType<typeof person>, profileRevision: number, characterId = f.characterId, more: CastCommand[] = [], client: Pick<DatabasePool, "query"> = pool) {
    const eventId = randomUUID();
    const revision = Number((await client.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [f.scope.campaignId])).rows[0]!.revision);
    const commands: CastCommand[] = [{ kind: "set_starting_profile", characterId, profileRevision, campaignProfile: profile, editSource: "manual" }, ...more];
    await client.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
      VALUES($1,$2,$3,0,0,$4,$5,$6,$7)`, [eventId, f.scope.ownerUserId, f.scope.campaignId, `fixture:${eventId}`, "c".repeat(64),
      JSON.stringify(commands.map(command => ({ command }))), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
  }
  const read = (scope: Fixture["scope"]) => withTransaction(pool, client => readStartingProfile(client, scope));
  const starting = async (f: Fixture) => (await f.repo.current(f.scope)).characters.find(item => item.id === f.characterId)!;

  it("the view returns the column without an event, the journal when equal, and whichever has the higher revision", async () => {
    const f = await fixture();
    await setColumn(f, person("Column"), 3);
    expect(await read(f.scope)).toMatchObject({ stored: { name: "Column" }, revision: 3 });
    await setJournal(f, person("Older"), 2);
    expect(await read(f.scope)).toMatchObject({ stored: { name: "Column" }, revision: 3 });
    await setJournal(f, person("Equal"), 3);
    expect(await read(f.scope)).toMatchObject({ stored: { name: "Equal" }, revision: 3, effective: { name: "Equal" } });
    await setJournal(f, person("Newer"), 4);
    expect(await read(f.scope)).toMatchObject({ stored: { name: "Newer" }, revision: 4 });
    await setColumn(f, person("Column again"), 5);
    expect(await read(f.scope)).toMatchObject({ stored: { name: "Column again" }, revision: 5 });
  });

  it("null profile and revision 0 stay so, and the world snapshot is read", async () => {
    const f = await fixture();
    await setColumn(f, null, 0);
    await pool.query("UPDATE campaigns SET character_snapshot=jsonb_build_object('id',selected_character_id,'name','Snapshot Mara','characterText','A courier.') WHERE id=$1", [f.scope.campaignId]);
    const row = (await pool.query("SELECT character_profile,character_profile_revision FROM campaign_starting_profiles WHERE campaign_id=$1", [f.scope.campaignId])).rows[0];
    expect(row).toEqual({ character_profile: null, character_profile_revision: 0 });
    expect(await read(f.scope)).toMatchObject({ stored: null, revision: 0, effective: { name: "Snapshot Mara", profile: null } });
  });

  it("two owners never see each other's rows", async () => {
    const f = await fixture(), otherOwner = randomUUID();
    await pool.query("INSERT INTO users(id,display_name) VALUES($1,'Other owner')", [otherOwner]);
    await setColumn(f, person("Mine"), 1);
    await expect(read({ ownerUserId: otherOwner, campaignId: f.scope.campaignId })).rejects.toThrow();
    const rows = (await pool.query("SELECT 1 FROM campaign_starting_profiles WHERE owner_user_id=$1", [otherOwner])).rows;
    expect(rows).toEqual([]);
  });

  it("counts a profile edit as a change of the Starting Character, and refuses the command for another character", async () => {
    const f = await fixture(), before = await starting(f);
    await setJournal(f, person("Mara"), 50);
    expect(await starting(f)).toMatchObject({ revision: before.revision + 1 });
    const cast = await f.repo.current(f.scope);
    const other = await f.repo.create(f.scope, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: randomUUID(), name: "Iven", aliases: [], profile: {} });
    await setJournal(f, person("Wrong"), 51, other.character.id);
    await expect(f.repo.current(f.scope)).rejects.toThrow("Invalid persisted cast identity.");
  });

  it("no generic batch can write the command", async () => {
    const f = await fixture(), cast = await f.repo.current(f.scope);
    await expect(f.repo.applyBatch(f.scope, { boundary: cast.boundary, idempotencyKey: randomUUID(),
      commands: [{ kind: "set_starting_profile", characterId: f.characterId, profileRevision: 9, campaignProfile: person("Forged"), editSource: "manual" }] })).rejects.toThrow("dedicated workflow");
    expect((await read(f.scope)).stored).not.toMatchObject({ name: "Forged" });
  });

  it("an export of a campaign with the command leaves it out and imports cleanly", async () => {
    const f = await fixture(), destination = await fixture();
    await setJournal(f, person("Alone"), 7);
    await setJournal(f, person("Beside a pin"), 8, f.characterId, [{ kind: "pin", characterId: f.characterId, value: true }]);
    const archive = await withTransaction(pool, client => exportCampaignCast(client, f.scope));
    expect(archive!.events.flatMap(event => event.commands).map(item => item.command.kind)).toEqual(["pin"]);
    await pool.query("DELETE FROM campaign_cast_characters WHERE campaign_id=$1", [destination.scope.campaignId]);
    await pool.query("DELETE FROM campaign_cast_state WHERE campaign_id=$1", [destination.scope.campaignId]);
    await withTransaction(pool, client => importCampaignCast(client, destination.scope, archive, { turns: new Map(), worlds: new Map() }));
    expect((await destination.repo.current(destination.scope)).characters.find(item => item.origin.kind === "protagonist")).toMatchObject({ pinned: true });
  });

  it.each(["branch", "transfer"] as const)("a %s of a campaign with the command at revision 7 shows an edit made afterwards on the column", async operation => {
    const f = await fixture();
    await setColumn(f, person("Before"), 6);
    await setJournal(f, person("Journal"), 7);
    let campaignId: string;
    if (operation === "branch") {
      const active = (await f.repo.current(f.scope)).boundary.turnNumber;
      campaignId = (await branchCampaign(pool, f.scope.campaignId, { targetTurnNumber: active, title: "Starting profile branch" })).id;
    } else {
      const target = await fixture();
      const targetWorldVersionId = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [target.scope.campaignId])).rows[0].world_version_id;
      const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId });
      const preview = await previewCampaignWorldTransfer(pool, f.scope.campaignId, request);
      campaignId = (await transferCampaignWorld(pool, f.scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
        expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }))).targetCampaignId;
    }
    const copy = { ...f, scope: { ownerUserId, campaignId } };
    // The copy starts again at revision 1. A copied revision 7 would hide the column's next edits.
    expect((await pool.query("SELECT idempotency_key FROM campaign_cast_events WHERE campaign_id=$1 AND payload::text LIKE '%set_starting_profile%'", [campaignId])).rows).toEqual([{ idempotency_key: "starting-profile:1" }]);
    await setColumn(copy, person("Edited copy"), 2);
    expect(await read(copy.scope)).toMatchObject({ stored: { name: "Edited copy" }, revision: 2 });
  });

  it("a Starting Character whose name is not fiction reads as Unnamed character", async () => {
    const f = await fixture();
    await setJournal(f, { ...person("Iven"), name: "<think>secret</think>" }, 60);
    expect(await starting(f)).toMatchObject({ name: "Unnamed character" });
  });

  it("a rewind keeps the profile the journal holds", async () => {
    const f = await fixture();
    await setJournal(f, person("Kept"), 60);
    await rewindCampaign(pool, f.scope.campaignId, { targetTurnNumber: 0 });
    expect(await read(f.scope)).toMatchObject({ stored: { name: "Kept" }, revision: 60 });
  });

  it("the query plan uses the index on a campaign with 5,000 events", async () => {
    const f = await fixture();
    await setJournal(f, person("Indexed"), 70);
    await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
      SELECT gen_random_uuid(),$1,$2,0,0,'bulk:'||n,repeat('d',64),jsonb_build_array(jsonb_build_object('command',jsonb_build_object('kind','pin','characterId',$3::text,'value',true))),'{}'::jsonb
        FROM generate_series(1,5000) n`, [f.scope.ownerUserId, f.scope.campaignId, f.characterId]);
    await pool.query("ANALYZE campaign_cast_events");
    const plan = await withTransaction(pool, async client => {
      await client.query("SET LOCAL enable_seqscan=off");
      return (await client.query("EXPLAIN (FORMAT JSON) SELECT * FROM campaign_starting_profiles WHERE campaign_id=$1 AND owner_user_id=$2", [f.scope.campaignId, f.scope.ownerUserId])).rows[0];
    });
    expect(JSON.stringify(plan)).toContain("campaign_cast_events_starting_profile_idx");
    await pool.query("DELETE FROM campaigns WHERE id=$1", [f.scope.campaignId]);
  });

  describe("readers", () => {
    /** The campaign row holds an older profile than the journal, as a release 9b campaign does when 9a reads it. */
    async function newerInJournal() {
      const f = await fixture();
      await setColumn(f, person("Stale Name", "stale role"), 3);
      await setJournal(f, campaignCharacterProfileSchema.parse({ name: "Journal Name", profile: { story: { role: "harbor pilot" },
        identity: { aliases: ["The Pilot"] }, appearance: { hair: "copper braid" } } }), 4);
      const row = (await pool.query("SELECT world_version_id,active_turn_number FROM campaigns WHERE id=$1", [f.scope.campaignId])).rows[0];
      return { ...f, worldVersionId: row.world_version_id as string, activeTurn: row.active_turn_number as number };
    }
    type Version = "generation-base-v3" | "generation-base-v4" | "generation-base-v5";
    const base = (f: Fixture, activeTurn: number, baseIdentityVersion: Version) => withTransaction(pool, client => resolveGenerationAuthoritySnapshot(client,
      { ...f.scope, operationKind: "append", expectedTurnNumber: activeTurn + 1, baseIdentityVersion, castContextVersion: "cast-context-v2",
        ...(baseIdentityVersion === "generation-base-v5" ? { pointOfViewCharacterId: f.characterId } : {}) }));

    it.each(["generation-base-v3", "generation-base-v4", "generation-base-v5"] as const)("%s names the same profile from the journal as from the campaign row", async version => {
      const f = await fixture(), active = (await f.repo.current(f.scope)).boundary.turnNumber;
      const pick = async () => { const { characterProfileRevision, characterProfileFingerprint, pointOfViewProfileFingerprint } = (await base(f, active, version)).baseIdentity as Record<string, unknown>;
        return { characterProfileRevision, characterProfileFingerprint, pointOfViewProfileFingerprint }; };
      await setColumn(f, person("Same", "same role"), 3);
      const column = await pick();
      expect(column).toMatchObject({ characterProfileRevision: 3, characterProfileFingerprint: expect.any(String) });
      await setColumn(f, person("Older", "older role"), 2);
      expect(await pick()).not.toEqual(column);
      await setJournal(f, person("Same", "same role"), 3);
      expect(await pick()).toEqual(column);
    });

    it("the prompt's character authority", async () => {
      const f = await newerInJournal(), { baseIdentity } = await base(f, f.activeTurn, "generation-base-v3");
      const context = await withTransaction(pool, client => loadPostgresChronicleGenerationAuthorityContext(client,
        { ...f.scope, worldVersionId: f.worldVersionId, operationKind: "append", expectedTurnNumber: f.activeTurn + 1, query: "", expectedBaseIdentity: baseIdentity }));
      expect(JSON.stringify(context.authority.characterAuthority)).toContain("harbor pilot");
      expect(JSON.stringify(context.authority.characterAuthority)).not.toContain("stale role");
    });

    it("the cast projection, with and without a lock", async () => {
      const f = await newerInJournal(), expected = { name: "Journal Name", aliases: ["The Pilot"], profile: { "story.role": "harbor pilot" } };
      expect(await starting(f)).toMatchObject(expected);
      expect((await f.repo.rebuild(f.scope)).characters.find(item => item.id === f.characterId)).toMatchObject(expected);
      expect(await withTransaction(pool, client => readPointOfViewCastWithClient(client, f.scope))).toMatchObject({ startingAuthority: { name: "Journal Name" } });
      const v5 = await base(f, f.activeTurn, "generation-base-v5");
      const captured = JSON.stringify(v5.castSnapshot!.fiction);
      expect(captured).toContain("starting-profile:4");
      expect(captured).not.toContain("starting-profile:3");
    });

    it("the entity catalog", async () => {
      const f = await newerInJournal();
      const catalog = await withTransaction(pool, client => loadChronicleEntityCatalog(client, { ...f.scope, worldVersionId: f.worldVersionId }));
      // The displayed name is the snapshot's. The profile adds its aliases.
      expect(JSON.stringify(catalog)).toContain("The Pilot");
    });

    it("the campaign and system archives", async () => {
      const f = await newerInJournal();
      expect((await loadCampaignArchiveExportSnapshot(pool, ownerUserId, f.scope.campaignId)).campaign).toMatchObject({ character_profile: { name: "Journal Name" }, character_profile_revision: 4 });
      const records: unknown[] = [];
      await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
        for await (const item of snapshot.streamDomain("campaigns")) records.push(item);
      });
      const record = JSON.stringify(records.find(item => JSON.stringify(item).includes(`"sourceId":"${f.scope.campaignId}"`)));
      expect(record).toContain('"name":"Journal Name"');
      expect(record).toContain('"characterProfileRevision":4');
      expect(record).not.toContain("Stale Name");
    });

    it("the illustration reference", async () => {
      const f = await newerInJournal();
      expect(await withTransaction(pool, client => readTurnVisualReference(client, f.scope, { characterId: null, throughTurn: f.activeTurn }))).toContain("copper braid");
    });

    it("Profile Edit Proposals", async () => {
      const f = await newerInJournal();
      expect(await withTransaction(pool, client => readEffectiveStartingProfileAt(client, f.scope))).toMatchObject({ profile: { story: { role: "harbor pilot" } }, revision: 4 });
    });

    it("the transfer preview, the branch and the transfer", async () => {
      const f = await newerInJournal(), target = await fixture();
      const targetWorldVersionId = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [target.scope.campaignId])).rows[0].world_version_id;
      const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId });
      const preview = await previewCampaignWorldTransfer(pool, f.scope.campaignId, request);
      expect(preview.character.name).toBe("Journal Name");
      const transferred = await transferCampaignWorld(pool, f.scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
        expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
      const branched = await branchCampaign(pool, f.scope.campaignId, { targetTurnNumber: f.activeTurn, title: "Journal branch" });
      for (const campaignId of [transferred.targetCampaignId, branched.id]) {
        expect(await read({ ownerUserId, campaignId })).toMatchObject({ stored: { name: "Journal Name", profile: { story: { role: "harbor pilot" } } } });
      }
    });

    it("the campaign list and the Starting Character editor, whose next save follows the journal's revision", async () => {
      const f = await newerInJournal();
      expect((await listCampaigns(pool)).find(item => item.id === f.scope.campaignId)).toMatchObject({ selectedCharacterName: "Journal Name" });
      expect(await getCampaignCharacterProfile(pool, f.scope.campaignId)).toMatchObject({ name: "Journal Name", revision: 4 });
      const next = { ...person("Saved Name", "captain"), editSource: "manual" as const };
      await expect(updateCampaignCharacterProfile(pool, f.scope.campaignId, { ...next, expectedRevision: 3 })).rejects.toMatchObject({ statusCode: 409 });
      expect(await updateCampaignCharacterProfile(pool, f.scope.campaignId, { ...next, expectedRevision: 4 })).toMatchObject({ revision: 5 });
      expect(await read(f.scope)).toMatchObject({ stored: { name: "Saved Name" }, revision: 5 });
      expect((await pool.query("SELECT previous_profile->>'name' AS name FROM campaign_character_profile_edits WHERE campaign_id=$1 AND revision=5", [f.scope.campaignId])).rows).toEqual([{ name: "Journal Name" }]);
    });

    it("the story page's campaign snapshot", async () => {
      const f = await newerInJournal(), adapters = createPostgresCampaignAuthorityAdapters(pool, { turnPages: {} as never, memory: {} as never });
      const snapshot = JSON.stringify(await adapters.transaction.read(transaction => adapters.sync.readCampaignSyncSnapshot(transaction, f.scope)));
      expect(snapshot).toContain("Journal Name");
      expect(snapshot).not.toContain("Stale Name");
    });

    it("the Characters workspace notices a newer profile in the journal", async () => {
      const f = await fixture();
      await setColumn(f, person("Stale Name"), 3);
      expect(JSON.stringify(await f.repo.workspaceRead!(f.scope))).toContain("Stale Name");
      await setJournal(f, person("Journal Name"), 4);
      expect(JSON.stringify(await f.repo.workspaceRead!(f.scope))).toContain("Journal Name");
    });

    it("Organize fences on the journal's revision", async () => {
      const f = await newerInJournal();
      const organize = (expectedRevision: number) => organizeCampaignCharacterProfileForOwner(pool, ownerUserId, f.scope.campaignId,
        { expectedRevision, character: { name: "Journal Name", characterText: "A pilot." } } as never, {} as never).catch((error: unknown) => error);
      expect(await organize(3)).toMatchObject({ statusCode: 409, details: { code: "character_profile_revision_conflict" } });
      expect(await organize(4)).not.toMatchObject({ statusCode: 409 });
    });

    it("a save that waited for another save's lock gets the revision conflict, not a server error", async () => {
      const f = await fixture();
      await setColumn(f, person("Before"), 3);
      const first = await pool.connect();
      try {
        // The other save as release 9b does it: it locks the campaign, then writes the journal only.
        await first.query("BEGIN");
        await first.query("SELECT 1 FROM campaigns WHERE id=$1 FOR UPDATE", [f.scope.campaignId]);
        const second = updateCampaignCharacterProfile(pool, f.scope.campaignId, { ...person("Second"), expectedRevision: 3, editSource: "manual" }).catch((error: unknown) => error);
        await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n, { timeout: 10_000 }).toBeGreaterThan(0);
        await first.query("UPDATE campaigns SET updated_at=now() WHERE id=$1", [f.scope.campaignId]);
        await setJournal(f, person("First"), 4, f.characterId, [], first);
        await first.query("COMMIT");
        expect(await second).toMatchObject({ statusCode: 409 });
      } finally {
        await first.query("ROLLBACK");
        first.release();
      }
      expect(await read(f.scope)).toMatchObject({ stored: { name: "First" }, revision: 4 });
    });
  });
});
