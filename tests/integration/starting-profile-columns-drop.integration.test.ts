import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { castBatchReceiptSchema, castStoredCommandSchema } from "../../packages/contracts/src/campaign-cast.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { campaignCharacterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { importLegacyStory } from "../helpers/memory-aware-services.js";
import { storeStartingProfile, storedStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0152 drop of the campaign character profile columns", () => {
  let pool: DatabasePool, ownerUserId: string, up: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    [up, down] = (await readFile(resolve("database/migrations/0152_drop_campaign_character_profile_columns.sql"), "utf8")).split("-- Down Migration") as [string, string];
  }, 60_000);
  // Each test starts as release 9b leaves the database, without campaigns of an earlier test.
  beforeEach(async () => {
    await pool.query("DELETE FROM campaigns");
    if (!await hasColumns()) await migrate(down);
  });
  afterAll(async () => { await pool?.end(); });

  const person = (name: string) => campaignCharacterProfileSchema.parse({ name, profile: { story: { role: "courier" } } });
  const migrate = (sql: string) => withTransaction(pool, async client => { await client.query(sql); });
  const hasColumns = async () => (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='campaigns' AND column_name LIKE 'character_profile%'")).rowCount === 2;
  /** A campaign with this profile on its row. `journal` is the profile in its journal, at its own revision. */
  async function campaign(row: unknown, revision: number, journal: { profile: unknown; revision: number } | null = null) {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `0152 ${randomUUID()}`;
    const { campaignId } = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "0152.story", story }));
    await createPostgresCampaignCastRepository(pool).initialize({ ownerUserId, campaignId });
    await storeStartingProfile(pool, campaignId, journal?.profile ?? null, journal?.revision);
    await pool.query("UPDATE campaigns SET character_profile=$2,character_profile_revision=$3 WHERE id=$1", [campaignId, row === null ? null : JSON.stringify(row), revision]);
    return campaignId;
  }
  const events = async (campaignId: string) => (await pool.query("SELECT * FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence", [campaignId])).rows;
  const castRevision = async (campaignId: string) => Number((await pool.query("SELECT revision FROM campaign_cast_state WHERE campaign_id=$1", [campaignId])).rows[0].revision);
  const starting = async (campaignId: string) => (await createPostgresCampaignCastRepository(pool).current({ ownerUserId, campaignId })).characters.find(item => item.origin.kind === "protagonist");

  it("moves the rest and drops the columns", async () => {
    const moved = await campaign(person("Moved earlier"), 4, { profile: person("Moved earlier"), revision: 4 }), waiting = await campaign(person("Waited"), 3),
      newer = await campaign(person("Edited in 9a"), 5, { profile: person("Older"), revision: 4 }), zero = await campaign(person("Revision zero"), 0),
      inherited = await campaign(null, 0), bare = await campaign(person("No cast rows"), 2);
    await pool.query("DELETE FROM campaign_cast_characters WHERE campaign_id=$1", [bare]);
    await pool.query("DELETE FROM campaign_cast_state WHERE campaign_id=$1", [bare]);
    const before = { moved: await events(moved), waiting: await castRevision(waiting), inherited: await castRevision(inherited) };
    await migrate(up);
    expect(await hasColumns()).toBe(false);
    for (const [id, name, revision] of [[moved, "Moved earlier", 4], [waiting, "Waited", 3], [newer, "Edited in 9a", 5], [zero, "Revision zero", 1], [bare, "No cast rows", 2]] as const) {
      expect(await storedStartingProfile(pool, id)).toMatchObject({ character_profile: { name }, character_profile_revision: revision });
      expect(await starting(id)).toMatchObject({ name });
    }
    expect(await storedStartingProfile(pool, inherited)).toEqual({ character_profile: null, character_profile_revision: 0 });
    expect(await events(moved)).toEqual(before.moved);
    expect(await castRevision(inherited)).toBe(before.inherited);
    const [event] = await events(waiting);
    expect(castStoredCommandSchema.parse(event.payload[0]).command).toMatchObject({ kind: "set_starting_profile", profileRevision: 3 });
    expect(castBatchReceiptSchema.parse(event.receipt).revision).toBe(before.waiting + 1);
    expect(await castRevision(waiting)).toBe(before.waiting + 1);
  });

  it.each(["queued", "recoverable"])("refuses with a %s generation and changes nothing", async status => {
    const id = await campaign(person("Waiting"), 3), other = await campaign(person("Other"), 2);
    const provider = (await pool.query(`INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model)
      VALUES($1,$2,'openai_compatible','text','http://provider.invalid','model') RETURNING id`, [ownerUserId, `0152 ${randomUUID()}`])).rows[0].id;
    await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      SELECT $1,id,$3,$4,active_turn_number+1,'Walk on.',$5 FROM campaigns WHERE id=$2`, [ownerUserId, id, provider, randomUUID(), status]);
    await expect(migrate(up)).rejects.toThrow(`these campaigns have an unfinished generation: ${id}`);
    expect(await hasColumns()).toBe(true);
    expect([await events(id), await events(other)]).toEqual([[], []]);
    // A campaign that has its profile in the journal does not need the move, so its generation may wait.
    await storeStartingProfile(pool, id, person("Waiting"), 3);
    await migrate(up);
    expect(await hasColumns()).toBe(false);
  });

  it("refuses a malformed profile and names the campaign", async () => {
    const broken = await campaign({ name: "No profile" }, 2), good = await campaign(person("Good"), 2);
    await expect(migrate(up)).rejects.toThrow(`the stored profile of these campaigns is not valid: ${broken}`);
    expect(await hasColumns()).toBe(true);
    expect(await events(good)).toEqual([]);
    await pool.query("UPDATE campaigns SET character_profile=NULL,character_profile_revision=0 WHERE id=$1", [broken]);
    await migrate(up);
    expect(await starting(good)).toMatchObject({ name: "Good" });
  });

  it("down fills the columns again, and up then gives the same profiles", async () => {
    const ids = [await campaign(person("First"), 4), await campaign(null, 0)], view = async () => Promise.all(ids.map(id => storedStartingProfile(pool, id)));
    await migrate(up);
    const before = await view();
    await migrate(down);
    expect((await pool.query("SELECT character_profile,character_profile_revision FROM campaigns WHERE id=$1", [ids[0]])).rows).toEqual([before[0]]);
    expect(await view()).toEqual(before);
    await migrate(up);
    expect(await view()).toEqual(before);
    expect(await events(ids[0]!)).toHaveLength(1);
  });
});
