import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { castBatchReceiptSchema, castStoredCommandSchema } from "../../packages/contracts/src/campaign-cast.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { campaignCharacterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { exportCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { adoptStartingProfile, readStartingProfile } from "../../packages/database/src/starting-profile-repository.js";
import { importLegacyStory, updateCampaignCharacterProfile } from "../helpers/memory-aware-services.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0146 Starting Character profile journal migration", () => {
  let pool: DatabasePool, ownerUserId: string, up: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    // 0154 drops the columns that this migration reads.
    await pool.query((await readFile(resolve("database/migrations/0154_drop_campaign_character_profile_columns.sql"), "utf8")).split("-- Down Migration")[1]!);
    [up, down] = (await readFile(resolve("database/migrations/0146_starting_profile_journal.sql"), "utf8")).split("-- Down Migration") as [string, string];
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  const person = (name: string, role = "courier") => campaignCharacterProfileSchema.parse({ name, profile: { story: { role } } });
  /** A campaign as release 9a leaves it: its profile is on the campaign row only. */
  async function campaign(profile: unknown, revision: number, source: string | null = "manual") {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `0146 ${randomUUID()}`;
    const { campaignId } = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "0146.story", story }));
    await pool.query("DELETE FROM campaign_character_profile_edits WHERE campaign_id=$1", [campaignId]);
    await pool.query("DELETE FROM campaign_cast_events WHERE campaign_id=$1", [campaignId]);
    const scope = { ownerUserId, campaignId };
    await createPostgresCampaignCastRepository(pool).initialize(scope);
    const stored = profile === null ? null : JSON.stringify(profile);
    await pool.query("UPDATE campaigns SET character_profile=$2,character_profile_revision=$3 WHERE id=$1", [campaignId, stored, revision]);
    if (source) await pool.query("INSERT INTO campaign_character_profile_edits(owner_user_id,campaign_id,revision,next_profile,edit_source) VALUES($1,$2,$3,$4,$5)", [ownerUserId, campaignId, revision, stored, source]);
    return scope;
  }
  type Scope = Awaited<ReturnType<typeof campaign>>;
  /** A save as release 9b makes it: it also writes the campaign row. */
  async function save(scope: Scope, name: string, expectedRevision: number) {
    const saved = await updateCampaignCharacterProfile(pool, scope.campaignId, { ...person(name), expectedRevision, editSource: "manual" });
    await pool.query(`UPDATE campaigns c SET character_profile=s.character_profile,character_profile_revision=s.character_profile_revision
      FROM campaign_starting_profiles s WHERE c.id=$1 AND s.campaign_id=c.id`, [scope.campaignId]);
    return saved;
  }
  const migrate = (sql: string) => withTransaction(pool, async client => { await client.query(sql); });
  const events = async (scope: Scope) => (await pool.query("SELECT * FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence", [scope.campaignId])).rows;
  const castRevision = async (scope: Scope) => Number((await pool.query("SELECT revision FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0].revision);
  const read = (scope: Scope) => withTransaction(pool, client => readStartingProfile(client, scope));
  const view = async (scopes: Scope[]) => (await pool.query("SELECT * FROM campaign_starting_profiles WHERE campaign_id=ANY($1::uuid[]) ORDER BY campaign_id", [scopes.map(scope => scope.campaignId)])).rows;
  const starting = async (scope: Scope) => (await createPostgresCampaignCastRepository(pool).current(scope)).characters.find(item => item.origin.kind === "protagonist");
  const nextTurn = async (scope: Scope) => (await pool.query("SELECT active_turn_number+1 AS n FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0].n as number;
  async function queue(scope: Scope, status: string) {
    const provider = (await pool.query(`INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model)
      VALUES($1,$2,'openai_compatible','text','http://provider.invalid','model') RETURNING id`, [ownerUserId, `0146 ${randomUUID()}`])).rows[0].id;
    await pool.query("INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status) VALUES($1,$2,$3,$4,$5,'Walk on.',$6)",
      [ownerUserId, scope.campaignId, provider, randomUUID(), await nextTurn(scope), status]);
  }
  const base = async (scope: Scope) => {
    const expectedTurnNumber = await nextTurn(scope);
    return (await withTransaction(pool, client => resolveGenerationAuthoritySnapshot(client,
      { ...scope, operationKind: "append", expectedTurnNumber, baseIdentityVersion: "generation-base-v4", castContextVersion: "cast-context-v2" }))).baseIdentity as Record<string, unknown>;
  };

  it("moves an edited profile with its revision", async () => {
    const scope = await campaign(person("Edited"), 7, "ai_organized"), unrecorded = await campaign(person("No record"), 2, null), before = await castRevision(scope);
    await migrate(up);
    const [event, ...more] = await events(scope);
    expect(more).toEqual([]);
    expect(event).toMatchObject({ effective_turn_number: 0, idempotency_key: "starting-profile:7", request_hash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(event.payload[0].command).toMatchObject({ kind: "set_starting_profile", profileRevision: 7, campaignProfile: { name: "Edited" }, editSource: "ai_organized" });
    expect([await castRevision(scope), event.receipt.revision]).toEqual([before + 1, before + 1]);
    expect((await events(unrecorded))[0].payload[0].command.editSource).toBe("imported");
    expect(await read(scope)).toMatchObject({ revision: 7, stored: { name: "Edited" } });
  });

  it("leaves inherited and legacy-text campaigns alone", async () => {
    const inherited = await campaign(null, 0, null), before = await castRevision(inherited);
    await migrate(up);
    expect(await events(inherited)).toEqual([]);
    expect(await castRevision(inherited)).toBe(before);
  });

  it.each(["queued", "recoverable"])("skips a %s generation, whose base stays the same, and the next save moves the profile", async status => {
    const scope = await campaign(person("Waiting"), 3), identity = await base(scope);
    await queue(scope, status);
    await migrate(up);
    expect(await events(scope)).toEqual([]);
    // A job commits only while its base identity is unchanged, cast revision included.
    expect(await base(scope)).toEqual(identity);
    await pool.query("DELETE FROM generation_jobs WHERE campaign_id=$1", [scope.campaignId]);
    await save(scope, "Saved later", 3);
    expect((await events(scope)).map(event => event.idempotency_key)).toEqual(["starting-profile:4"]);
  });

  it("running it twice adds nothing, and it leaves a profile the application moved alone", async () => {
    const scope = await campaign(person("Once"), 2), adopted = await campaign(person("Adopted"), 2);
    await withTransaction(pool, client => adoptStartingProfile(client, adopted, person("Adopted"), 2));
    const state = async () => [await events(scope), await events(adopted), await castRevision(scope), await castRevision(adopted)];
    await migrate(up);
    const first = await state();
    await migrate(up);
    expect(await state()).toEqual(first);
    expect([first[0], first[1]].map(rows => (rows as unknown[]).length)).toEqual([1, 1]);
  });

  it("a malformed profile is skipped and the migration succeeds", async () => {
    const malformed = [{ name: "No profile" }, { name: "", profile: {} }, { name: 4, profile: {} }, { name: "Extra", profile: {}, other: 1 }, { name: "Aliases", profile: { identity: { aliases: "one" } } },
      { name: "Sections", profile: { story: [] } }, { name: "Long", profile: { story: { role: "x".repeat(20_001) } } }, { name: "Blank feature", profile: { appearance: { distinguishingFeatures: [" "] } } }];
    const broken: Scope[] = [];
    for (const profile of malformed) {
      expect(campaignCharacterProfileSchema.safeParse(profile).success, JSON.stringify(profile).slice(0, 80)).toBe(false);
      broken.push(await campaign(profile, 2, null));
    }
    const good = await campaign(person("Good"), 2);
    await migrate(up);
    for (const scope of broken) expect(await events(scope)).toEqual([]);
    expect(await events(good)).toHaveLength(1);
    expect(await read(broken[4]!)).toMatchObject({ stored: { name: "Aliases" }, revision: 2 });
  });

  it("the migrated journal passes the TypeScript parser and exports", async () => {
    // Old rows can lack sections and can hold values that the schema converts.
    for (const [name, profile] of [["Whole", person("Whole")], ["Sparse", { name: "Sparse", profile: {} }],
      ["Odd", { name: "Odd", profile: { story: { role: null, background: 12 }, identity: { aliases: ["Sparrow"] } } }]] as const) {
      const scope = await campaign(profile, 1);
      await migrate(up);
      const [event] = await events(scope);
      expect(castStoredCommandSchema.parse(event.payload[0]).command.kind).toBe("set_starting_profile");
      expect(castBatchReceiptSchema.parse(event.receipt)).not.toHaveProperty("result");
      expect(await starting(scope)).toMatchObject({ name });
      expect((await withTransaction(pool, client => exportCampaignCast(client, scope)))?.events ?? []).toEqual([]);
      expect(await save(scope, "Next", 1)).toMatchObject({ name: "Next", revision: 2 });
    }
  });

  it("down then up gives the same view rows", async () => {
    const scopes = [await campaign(person("First"), 4), await campaign(null, 0, null)], before = await view(scopes);
    expect(before).toHaveLength(2);
    await migrate(up);
    expect(await view(scopes)).toEqual(before);
    await migrate(down);
    expect(await view(scopes)).toEqual(before);
    expect(await events(scopes[0]!)).toEqual([]);
    expect(await starting(scopes[0]!)).toMatchObject({ name: "First" });
    await migrate(up);
    expect(await view(scopes)).toEqual(before);
    expect(await events(scopes[0]!)).toHaveLength(1);
  });

  it("down refuses when a campaign row is older than its journal", async () => {
    const scope = await campaign(person("Newer"), 4);
    await migrate(up);
    await pool.query("UPDATE campaigns SET character_profile_revision=3 WHERE id=$1", [scope.campaignId]);
    await expect(migrate(down)).rejects.toThrow("older profile than its journal");
    expect(await events(scope)).toHaveLength(1);
    await pool.query("UPDATE campaigns SET character_profile_revision=4 WHERE id=$1", [scope.campaignId]);
  });

  it("the profile revision and fingerprint in the base identity are equal before and after", async () => {
    const scope = await campaign(person("Fingerprint", "harbor pilot"), 5), before = await base(scope);
    await migrate(up);
    expect(before.characterProfileRevision).toBe(5);
    expect(await base(scope)).toMatchObject({ characterProfileRevision: 5, characterProfileFingerprint: before.characterProfileFingerprint });
  });

  it("roll back, edit, upgrade again: the latest edit wins", async () => {
    const scope = await campaign(person("Before"), 1);
    await migrate(up);
    await save(scope, "Edited in 9b", 1);
    // Release 9a writes the campaign row and the edit record, not the journal.
    const older = JSON.stringify(person("Edited in 9a"));
    await pool.query("UPDATE campaigns SET character_profile=$2,character_profile_revision=3 WHERE id=$1", [scope.campaignId, older]);
    await pool.query("INSERT INTO campaign_character_profile_edits(owner_user_id,campaign_id,revision,next_profile,edit_source) VALUES($1,$2,3,$3,'manual')", [ownerUserId, scope.campaignId, older]);
    expect(await read(scope)).toMatchObject({ revision: 3, stored: { name: "Edited in 9a" } });
    expect(await starting(scope)).toMatchObject({ name: "Edited in 9a" });
    // Back on 9b the migration does not run again. The next save continues from 9a's revision.
    await save(scope, "Edited in 9b again", 3);
    expect(await read(scope)).toMatchObject({ revision: 4, stored: { name: "Edited in 9b again" } });
    expect((await events(scope)).map(event => event.idempotency_key)).toEqual(["starting-profile:1", "starting-profile:2", "starting-profile:4"]);
    expect((await pool.query("SELECT revision FROM campaign_character_profile_edits WHERE campaign_id=$1 ORDER BY revision", [scope.campaignId])).rows.map(row => row.revision)).toEqual([1, 2, 3, 4]);
  });
});
