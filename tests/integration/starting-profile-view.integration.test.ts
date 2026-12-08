import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CastCommand } from "../../packages/contracts/src/campaign-cast.js";
import { campaignTransferCommitRequestSchema, campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { campaignCharacterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { readStartingProfile } from "../../packages/database/src/starting-profile-repository.js";
import { branchCampaign, importLegacyStory, previewCampaignWorldTransfer, rewindCampaign, transferCampaignWorld } from "../helpers/memory-aware-services.js";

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
  async function setJournal(f: Fixture, profile: ReturnType<typeof person>, profileRevision: number, characterId = f.characterId, more: CastCommand[] = []) {
    const eventId = randomUUID();
    const revision = Number((await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [f.scope.campaignId])).rows[0]!.revision);
    const commands: CastCommand[] = [{ kind: "set_starting_profile", characterId, profileRevision, campaignProfile: profile, editSource: "manual" }, ...more];
    await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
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
    await pool.query("UPDATE campaigns SET character_snapshot=$2 WHERE id=$1", [f.scope.campaignId, JSON.stringify({ id: "mara", name: "Snapshot Mara", characterText: "A courier." })]);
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
    expect((await pool.query("SELECT 1 FROM campaign_cast_events WHERE campaign_id=$1 AND payload::text LIKE '%set_starting_profile%'", [campaignId])).rows).toEqual([]);
    await setColumn(copy, person("Edited copy"), 2);
    expect(await read(copy.scope)).toMatchObject({ stored: { name: "Edited copy" }, revision: 2 });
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
      await pool.query("SET LOCAL enable_seqscan=off");
      return (await pool.query("EXPLAIN (FORMAT JSON) SELECT * FROM campaign_starting_profiles WHERE campaign_id=$1 AND owner_user_id=$2", [f.scope.campaignId, f.scope.ownerUserId])).rows[0];
    });
    expect(JSON.stringify(plan)).toContain("campaign_cast_events_starting_profile_idx");
    await pool.query("DELETE FROM campaigns WHERE id=$1", [f.scope.campaignId]);
  });
});
