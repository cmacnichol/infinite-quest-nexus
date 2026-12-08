import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultStoryMemoryPolicy, storyMemoryPolicyHash, storyMemoryPolicySchema, type StoryMemoryPolicySnapshot } from "../../packages/contracts/src/story-memory-policy.js";
import { campaignCharacterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { captureCastGenerationSnapshotWithClient, createPostgresCampaignCastRepository, ensureStartingCharacterCastRow } from "../../packages/database/src/campaign-cast-repository.js";
import { loadPostgresChronicleGenerationCandidates } from "../../packages/database/src/chronicle-context-repository.js";
import type { ChronicleGenerationTransactionDependencies } from "../../packages/database/src/chronicle-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabaseClient, type DatabasePool } from "../../packages/database/src/pool.js";
import { chronicleContentHash } from "../../packages/domain/src/chronicle-memory-helpers.js";
import { buildScopedEntityCatalog, resolveEntityMetadata } from "../../packages/domain/src/entity-references.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe.sequential : describe.skip;
const PATHS = ["chunks", "legacy"] as const;
type Path = typeof PATHS[number];
const DIMENSIONS = 8;

const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "whole_only" });
const snapshotFor = (contextProtocol: string, promptProtocol: string): StoryMemoryPolicySnapshot => ({ policy, policyHash: storyMemoryPolicyHash(policy),
  providerConfigurationFingerprint: "a".repeat(64), castContext: true, contextProtocol, promptProtocol }) as StoryMemoryPolicySnapshot;
const PROTOCOLS = {
  v8: snapshotFor("current-continuity-v8", "story-v19-state-edit-precedence"),
  v9: snapshotFor("current-continuity-v9", "story-v19-state-edit-precedence"),
  v10: snapshotFor("current-continuity-v10", "story-v20-point-of-view"),
  v11: snapshotFor("current-continuity-v11", "story-v20-point-of-view"),
  v12: snapshotFor("current-continuity-v12", "story-v21-character-status"),
  v13: snapshotFor("current-continuity-v13", "story-v21-character-status")
} as const;

/** The player asks about something that only one old turn describes. The turn calls its leader "you". */
const DIRECTION = "I ask Alden where he hid the silver key in the old mill.";
const LED = "You push the silver key under a loose floorboard and leave.";
/** These name Alden and share the direction's ordinary words, so his name and their newer turns speak for them. */
const decoy = (index: number) => `Alden waits in the old mill and hums, day ${index}.`;
/** For the passage index, where words alone would find LED: the others now share more words than the led turn does. */
const FAINT_LED = "You push the key under a loose floorboard and leave.";
const strongDecoy = (index: number) => `Alden waits in the old mill with a silver cup and hid nothing, day ${index}.`;
const filler = (index: number) => `Rain falls on the harbor wall, hour ${index}, and a bell rings twice.`;

integration("finding the turns a character led", () => {
  let pool: DatabasePool, ownerUserId: string, campaigns = 0;
  const run = randomUUID().slice(0, 8);
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  type Turn = Readonly<{ text: string; leader?: string | null }>;

  async function campaign(path: Path, options: { world?: Record<string, unknown>; selected?: { id: string; worldId?: string }; snapshot?: Record<string, unknown> } = {}) {
    // Ties are broken by id, so the ids rise in the order the rows are made.
    let next = 0;
    const group = String(campaigns += 1).padStart(4, "0");
    const id = () => `${run}-${group}-4000-8000-${String(next += 1).padStart(12, "0")}`;
    const worldId = id(), worldVersionId = id(), campaignId = id(), providerId = id(), scope = { ownerUserId, campaignId };
    // A name without a `profile` is not a stored shape: the cast would show "Unnamed character", and those words would join the query.
    const worldContent = options.world ?? { world: { title: "Led turns" } }, characterProfile = { name: "Alden", profile: {} };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Led turns')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [worldVersionId, worldId, ownerUserId, JSON.stringify(worldContent)]);
    await pool.query(`INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,character_snapshot,selected_character_id,selected_character_world_id)
      VALUES($1,$2,$3,'Led turns',0,$4,$5,$6)`, [campaignId, ownerUserId, worldVersionId,
      options.snapshot ? JSON.stringify(options.snapshot) : null, options.selected?.id ?? null, options.selected ? worldId : null]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [campaignId, ownerUserId]);
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model)
      VALUES($1,$2,$3,'openai_compatible','embedding','http://fixture.invalid/v1','led')`, [providerId, ownerUserId, `led ${providerId}`]);
    await pool.query(`INSERT INTO campaign_memory_configs(campaign_id,owner_user_id,embedding_enabled,embedding_provider_profile_id,embedding_model,retrieval_implementation,retrieval_shadow_enabled)
      VALUES($1,$2,$3,$4,$5,$6,false)`, [campaignId, ownerUserId, path === "chunks", path === "chunks" ? providerId : null, path === "chunks" ? "led" : "", path === "chunks" ? "chunked_hybrid" : "legacy_hybrid"]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const alden = await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope));
    await storeStartingProfile(pool, campaignId, characterProfile);
    const fences = async () => { const current = await repo.current(scope); return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID() }; };
    const revision = async (characterId: string) => (await repo.detail(scope, characterId)).character.revision;
    // Accepted turns store the Starting Character under the `character:` id, whoever leads them.
    const storedCatalog = buildScopedEntityCatalog({ worldContent, ...(options.snapshot ? { characterSnapshot: options.snapshot } : {}), characterProfile });
    const turnIds: string[] = [], memoryIds: string[] = [];
    const vector = (seed: number) => `[${Array.from({ length: DIMENSIONS }, (_, index) => Math.sin(seed * 31 + index * 7).toFixed(6)).join(",")}]`;

    return {
      scope, alden, memoryIds, turnIds,
      create: async (name: string) => (await repo.create(scope, { ...await fences(), name, aliases: [], profile: {} })).character.id,
      merge: async (sourceCharacterId: string, targetId: string) => { await repo.merge!(scope, targetId, { ...await fences(), expectedCharacterRevision: await revision(targetId),
        expectedSourceCharacterRevision: await revision(sourceCharacterId), sourceCharacterId, reviewedAliases: [], choices: {} }); },
      /** Adds accepted turns and their stored memories, and returns the first one's memory id. */
      async turns(...turns: readonly Turn[]) {
        const first = memoryIds.length;
        for (const turn of turns) {
          const number = turnIds.length + 1, turnId = id(), memoryId = id(), content = `Turn ${number}\nNarration: ${turn.text}`, stored = resolveEntityMetadata(turn.text, storedCatalog);
          await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,action,narration,pov_character_id) VALUES($1,$2,$3,$4,'Go on.',$5,$6)",
            [turnId, ownerUserId, campaignId, number, turn.text, turn.leader === undefined ? alden : turn.leader]);
          await pool.query(`INSERT INTO chronicle_memories(id,owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance,entities,entity_ids)
            VALUES($1,$2,$3,$4,$5,'turn_fiction',$6,$7,CEIL(length($7::text)/4.0),0.5,$8,$9)`,
          [memoryId, ownerUserId, campaignId, worldVersionId, turnId, number, content, stored.entities, stored.entityIds]);
          await pool.query(`INSERT INTO chronicle_memory_chunks(id,owner_user_id,campaign_id,world_version_id,parent_memory_id,parent_content_hash,
              chunking_protocol_version,chunk_ordinal,chunk_kind,content,source_start_offset,source_end_offset,token_estimate,entities,entity_ids,embedding,
              embedding_status,embedding_provider_profile_id,embedding_model,embedding_dimensions,embedding_protocol_version,embedding_provider_fingerprint,embedding_content_hash,embedding_updated_at)
            SELECT $1,$2,$3,$4,id,content_hash,'chronicle-chunk-v1',0,'turn_narration',$6,0,length($6),CEIL(length($6::text)/4.0),$7,$8,$9::vector,
              'embedded',$10,'led',$11,'chronicle-embedding-v1','led-fingerprint',$12,now() FROM chronicle_memories WHERE id=$5`,
          [id(), ownerUserId, campaignId, worldVersionId, memoryId, turn.text, stored.entities, stored.entityIds, vector(number), providerId, DIMENSIONS, chronicleContentHash(turn.text)]);
          turnIds.push(turnId); memoryIds.push(memoryId);
        }
        await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [campaignId, turnIds.length]);
        return memoryIds[first]!;
      },
      async search(chosen: string | null, request: { direction?: string; protocol?: keyof typeof PROTOCOLS; through?: number } = {}) {
        const { direction = DIRECTION, protocol = "v11", through = turnIds.length } = request;
        const dependencies = { embeddings: {
          async resolve() { return { status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: providerId, providerType: "openai_compatible", model: "led" }; },
          async load() { return { id: providerId, model: "led", providerType: "openai_compatible", configuration: { embeddingDimensions: DIMENSIONS } }; },
          // The vectors say nothing useful, so only words, names and leaders can find a turn.
          // They still add noise to the order, and it changes with the length of the query text. The rank limits below were set for this noise.
          async embed(_provider: unknown, documents: readonly string[]) { return { embeddings: documents.map((document) => JSON.parse(vector(document.length)) as number[]), responseId: "led", usage: {}, reportedCost: null }; },
          async fingerprint() { return "led-fingerprint"; }, async recordHealth() {}, async recordCost() { return null; }, logDiagnostic() {}
        } } as unknown as ChronicleGenerationTransactionDependencies;
        const { snapshot: castSnapshot } = await withTransaction(pool, async (client) => captureCastGenerationSnapshotWithClient(client, scope,
          { boundary: { turnNumber: through, timelineRevision: (await repo.current(scope)).boundary.timelineRevision }, discoveryEnabled: false, version: "cast-context-v2" }));
        const client = await pool.connect(), queries: { text: string; values: unknown[]; rows: Record<string, any>[] }[] = [];
        const recorded = new Proxy(client, { get: (target, key) => key !== "query" ? Reflect.get(target, key)
          : async (text: string, values: unknown[] = []) => { const result = await target.query(text, values); queries.push({ text, values, rows: result.rows }); return result; } }) as DatabaseClient;
        try {
          const result = await loadPostgresChronicleGenerationCandidates(recorded, { ...scope, worldVersionId, query: direction, throughTurnNumber: through, retrievalBudgetTokens: 4_000,
            storyMemoryPolicy: PROTOCOLS[protocol], castSnapshot, capturedSceneNarration: "", ...(chosen ? { pointOfViewCharacterId: chosen } : {}) }, dependencies, { useSavepoints: false });
          const rows = (family: string) => queries.filter((query) => query.text.includes(`chronicle_rank_batch:${family} `)).flatMap((query) => query.rows);
          return { queries, ids: result.candidates.map((candidate) => candidate.id), rank: (memoryId: string) => result.candidates.find((candidate) => candidate.id === memoryId)?.rank,
            led: rows("led").map((row) => row.parent_memory_id as string), entity: rows("entity").map((row) => row.parent_memory_id as string) };
        } finally { client.release(); }
      }
    };
  }
  const many = (count: number, text: (index: number) => string, leader?: string | null): Turn[] => Array.from({ length: count }, (_, index) => ({ text: text(index), ...(leader === undefined ? {} : { leader }) }));

  describe.each(PATHS)("%s", (path) => {
    const text = path === "chunks" ? FAINT_LED : LED, toward = path === "chunks" ? strongDecoy : decoy;
    const mention = (index: number) => toward(index).replace("Alden", "Mara");

    it("finds a led turn on the first turn after a switch, past more than 16 passages that name the character", async () => {
      const f = await campaign(path), mara = await f.create("Mara");
      const led = await f.turns({ text: LED }, ...many(40, decoy), ...many(60, filler));
      // Alden led every accepted turn, and the player has just chosen Mara.
      const found = await f.search(mara), without = await f.search(null);
      expect(found.rank(led)).toBeLessThanOrEqual(3);
      expect(without.rank(led)).toBeGreaterThan(5);
      if (path === "chunks") expect(found.led[0]).toBe(led);
      // New jobs use v12 and v13. They find the same turns as v10 and v11.
      for (const [now, before] of [["v12", "v10"], ["v13", "v11"]] as const) {
        expect((await f.search(mara, { protocol: now })).ids).toEqual((await f.search(mara, { protocol: before })).ids);
      }
    });

    it("finds a turn by the character who led it when the text never names them", async () => {
      const f = await campaign(path), mara = await f.create("Mara"), direction = DIRECTION.replace("Alden", "Mara").replace("he ", "she ");
      const led = await f.turns({ text, leader: mara }, ...many(40, mention), ...many(60, filler));
      const found = await f.search(f.alden, { direction }), without = await f.search(null, { direction });
      expect(found.rank(led)).toBeLessThanOrEqual(10);
      expect(without.rank(led) ?? Infinity).toBeGreaterThan(found.rank(led)! + 5);
      // The turns that only name Mara were led by Alden.
      if (path === "chunks") expect(found.led).toEqual([led]);
    });

    it("a character who led 100 turns does not push out the one the direction describes", async () => {
      const f = await campaign(path), mara = await f.create("Mara");
      await f.turns(...many(50, (index) => `You ask for an old cup in the market, day ${index}.`));
      const led = await f.turns({ text: LED }, ...many(50, (index) => `You ask for an old cup in the market, evening ${index}.`), ...many(40, decoy, mara));
      const found = await f.search(mara), without = await f.search(null);
      expect(found.rank(led)).toBeLessThanOrEqual(10);
      expect(without.rank(led)).toBeGreaterThan(found.rank(led)!);
      if (path === "chunks") { expect(found.led[0]).toBe(led); expect(found.led).toHaveLength(16); }
    });

    it("follows a merge when matching a turn's leader", async () => {
      const f = await campaign(path), mara = await f.create("Mara"), marin = await f.create("Marin");
      const led = await f.turns({ text, leader: marin }, ...many(40, mention), ...many(60, filler));
      const direction = DIRECTION.replace("Alden", "Mara"), before = await f.search(f.alden, { direction });
      await f.merge(marin, mara);
      const found = await f.search(f.alden, { direction });
      expect(found.rank(led)).toBeLessThan(before.rank(led) ?? Infinity);
      if (path === "chunks") { expect(before.led).toEqual([]); expect(found.led).toEqual([led]); }
    });

    it("does not match a led turn after the cutoff or from another campaign", async () => {
      const f = await campaign(path), other = await campaign(path), mara = await f.create("Mara");
      const foreign = await other.turns({ text: LED });
      await f.turns(...many(20, filler));
      const later = await f.turns({ text: LED }), found = await f.search(mara, { through: 20 });
      expect(found.ids).not.toContain(later);
      expect(found.ids).not.toContain(foreign);
      expect(found.led).toEqual([]);
    });

    it("a point-of-view job whose only leader is the chosen character returns the same candidates as the protocol before it", async () => {
      const f = await campaign(path);
      await f.turns({ text: LED }, ...many(20, decoy), ...many(20, filler));
      for (const [now, before] of [["v10", "v8"], ["v11", "v9"], ["v12", "v8"], ["v13", "v9"]] as const) {
        expect((await f.search(f.alden, { protocol: now })).ids).toEqual((await f.search(null, { protocol: before })).ids);
      }
    });
  });

  it("still finds passages stored under the Starting Character's old id", async () => {
    const f = await campaign("chunks"), mara = await f.create("Mara");
    await f.turns(...many(30, filler));
    const named = await f.turns({ text: "Alden sleeps beside the well.", leader: mara });
    await f.turns(...many(10, filler));
    expect([...new Set((await f.search(mara)).entity)]).toEqual([named]);
  });

  it("a world entry linked to the Starting Character does not make their name ambiguous", async () => {
    const world = { world: { title: "Led turns" }, playableCharacters: [{ id: "alden-roster", name: "Alden" }], entities: [{ id: "alden-npc", kind: "npc", name: "Alden", linkedCharacterId: "alden-roster" }] };
    const f = await campaign("chunks", { world, selected: { id: "alden-roster" }, snapshot: { id: "alden-roster", name: "Alden" } }), mara = await f.create("Mara");
    const led = await f.turns({ text: LED }, ...many(40, decoy), ...many(20, filler));
    expect((await f.search(mara)).led[0]).toBe(led);
  });

  it.each(PATHS)("%s: a direction with the name the journal holds finds a turn the Starting Character led", async (path) => {
    const f = await campaign(path), mara = await f.create("Mara"), eventId = randomUUID();
    const led = await f.turns({ text: LED }, ...many(40, (index) => decoy(index).replace("Alden", "Corin")), ...many(60, filler));
    const direction = DIRECTION.replace("Alden", "Corin"), before = await f.search(mara, { direction });
    const command = { kind: "set_starting_profile", characterId: f.alden, profileRevision: 1, editSource: "manual", campaignProfile: campaignCharacterProfileSchema.parse({ name: "Corin", profile: {} }) };
    const revision = (await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [f.scope.campaignId])).rows[0].revision;
    await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
      VALUES($1,$2,$3,0,0,$4,$5,$6,$7)`, [eventId, ownerUserId, f.scope.campaignId, `fixture:${eventId}`, "c".repeat(64),
      JSON.stringify([{ command }]), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
    const found = await f.search(mara, { direction });
    expect(found.rank(led)).toBeLessThanOrEqual(3);
    expect(before.rank(led) ?? Infinity).toBeGreaterThan(found.rank(led)!);
    if (path === "chunks") { expect(before.led).toEqual([]); expect(found.led[0]).toBe(led); }
  });

  it("a job from before point-of-view switching issues the same retrieval queries", async () => {
    const recorded: unknown[] = [];
    for (const path of PATHS) {
      const f = await campaign(path);
      await f.turns({ text: LED }, ...many(6, decoy), ...many(6, filler));
      const { queries } = await f.search(null, { protocol: "v9" }), names = new Map<string, string>();
      const label = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, (value) => names.get(value) ?? names.set(value, `id-${names.size + 1}`).get(value)!);
      recorded.push({ path, queries: queries.map(({ text, values }) => ({ sql: text.split("\n").map((line) => line.trim()), values: JSON.parse(label(JSON.stringify(values))) })) });
    }
    // Recorded by running this test on the release before point-of-view switching. Since then only the first query changed:
    // it reads the Starting Character's profile through the campaign_starting_profiles view.
    await expect(`${JSON.stringify(recorded, null, 1)}\n`).toMatchFileSnapshot("../fixtures/point-of-view/unswitched-retrieval.json");
  });
});
