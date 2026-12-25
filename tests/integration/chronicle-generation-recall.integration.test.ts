import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CastGenerationSnapshot } from "../../packages/contracts/src/campaign-cast-context.js";
import { defaultStoryMemoryPolicy, storyMemoryPolicyHash, storyMemoryPolicySchema, type StoryMemoryPolicySnapshot } from "../../packages/contracts/src/story-memory-policy.js";
import { HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { loadPostgresChronicleGenerationCandidates } from "../../packages/database/src/chronicle-context-repository.js";
import type { ChronicleGenerationTransactionDependencies } from "../../packages/database/src/chronicle-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { chronicleContentHash } from "../../packages/domain/src/chronicle-memory-helpers.js";

const integration = process.env.TEST_DATABASE_URL ? describe.sequential : describe.skip;

/** Each old event, and a sentence-length direction that refers to it later in other words. */
const EVENTS = [
  ["You press the silver key into the hollow beneath the northern gate.", "I go back to retrieve the silver key I hid near the gate."],
  ["The ferryman accepts your copper ring as payment for the crossing.", "I ask the ferryman whether he still has the copper ring I gave him."],
  ["Beneath the chapel floor you find a ledger bound in green leather.", "I open the green ledger we found under the chapel and read the last page."],
  ["The miller swears to shelter you if the soldiers ever come looking.", "Soldiers are close, so I run to the miller who promised to shelter me."],
  ["You bury the wounded hound's collar under the twisted hawthorn.", "I dig under the hawthorn for the collar I buried."],
  ["The glassblower warns that the violet lantern must never be lit at dusk.", "Night is falling. I light the violet lantern anyway and watch what happens."],
  ["A scar on the tax collector's wrist is shaped like a crescent.", "I grab the stranger's wrist and look for the crescent scar."],
  ["You teach the orphan boy the whistle that calls the river barges.", "I whistle for the barges the way I taught the orphan."],
  ["The astronomer trades you a cracked lens for your winter cloak.", "I hold the cracked lens from the astronomer up to the stars."],
  ["In the quarry you carve your initials beside the rusted winch.", "I look for my initials by the winch to be sure this is the same quarry."],
  ["The innkeeper's daughter hides the forged passport in a flour barrel.", "I search the flour barrel for the forged passport."],
  ["You pour the poisoned wine into the fountain instead of drinking it.", "I tell the captain what I did with the poisoned wine."]
] as const;

// Filler shares the directions' ordinary words, so a match on "gate", "night", or "page" alone proves nothing.
const PEOPLE = ["the captain", "the innkeeper", "a soldier", "the old woman", "a stranger", "the boy", "the merchant", "the priest"];
const PLACES = ["the gate", "the river", "the chapel", "the market", "the road", "the hall", "the quarry", "the bridge"];
const VERBS = ["looks at you", "asks what you want", "turns away", "tells you to wait", "points back toward the road", "hides a smile", "watches the door", "gives a short answer"];
const DETAILS = ["Rain runs down the stones.", "A lantern burns low near the door.", "The night is cold and the stars are out.", "Somebody laughs behind the wall.",
  "You hold your breath and listen.", "The floor is wet under your boots.", "Wine and smoke hang in the air.", "The last page of the day is almost written.",
  "You search the room and find nothing new.", "A key turns in a lock far away.", "The wind goes looking for a way in.", "You promised yourself you would not come back."];

const TURNS = 120;
const DIMENSIONS = 16;
const RECENT_TURNS = 11;
type Semantic = "strong" | "weak" | "off";
/** Equal keyword scores are common, and the chunk ids decide between them. The recall must not depend on one direction. */
const TIE_ORDERS = ["oldest first", "newest first"] as const;

const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "whole_only" });
const shared = { policy, policyHash: storyMemoryPolicyHash(policy), providerConfigurationFingerprint: "a".repeat(64) };
const POLICIES: Readonly<Record<"history" | "standard", StoryMemoryPolicySnapshot>> = {
  history: { ...shared, contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION, castContext: true, promptProtocol: "story-v17-campaign-cast" },
  standard: { ...shared, contextProtocol: "current-continuity-v3", promptProtocol: "story-v14-continuity-context" }
};

function generator(seed: number) {
  let state = seed;
  const random = () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
  const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const sentence = () => `${pick(PEOPLE).replace(/^./u, (letter) => letter.toUpperCase())} near ${pick(PLACES)} ${pick(VERBS)}.`;
  const prose = (count: number) => Array.from({ length: count }, () => (random() < 0.5 ? sentence() : pick(DETAILS))).join(" ");
  const unit = (values: readonly number[]) => { const size = Math.hypot(...values); return values.map((value) => value / size); };
  const noise = () => unit(Array.from({ length: DIMENSIONS }, () => random() - 0.5));
  /** A unit vector with the given cosine similarity to `base`. */
  const toward = (base: readonly number[], similarity: number) => {
    const other = noise();
    const dot = other.reduce((sum, value, index) => sum + value * base[index]!, 0);
    const orthogonal = unit(other.map((value, index) => value - dot * base[index]!));
    return base.map((value, index) => similarity * value + Math.sqrt(1 - similarity ** 2) * orthogonal[index]!);
  };
  return { pick, sentence, prose, noise, toward };
}

integration("Chronicle recall on the generation path", () => {
  let pool: DatabasePool;
  let ownerUserId: string;
  let idGroups = 0;
  /** Ids that rise in the order they are made. Random ids would change the ranks from run to run. */
  const risingIds = () => {
    const group = String(idGroups += 1).padStart(8, "0");
    let next = 0;
    return () => `${group}-0000-4000-8000-${String(next += 1).padStart(12, "0")}`;
  };
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  });
  afterAll(async () => { await pool?.end(); });

  const insert = async (sql: string, values: readonly unknown[]): Promise<string> =>
    (await pool.query<{ id: string }>(sql, [...values])).rows[0]!.id;

  async function campaign(factCount: number, semantic: Semantic, events: ReadonlyArray<readonly [passage: string, direction: string]> = EVENTS,
    companion?: Readonly<{ name: string; aliases: string[] }>) {
    const { pick, sentence, prose, noise, toward } = generator(11 + factCount);
    const id = risingIds();
    const worldId = await insert("INSERT INTO worlds(owner_user_id,title) VALUES($1,'Recall fixture') RETURNING id", [ownerUserId]);
    const worldVersionId = await insert("INSERT INTO world_versions(owner_user_id,world_id,version_number,content) VALUES($1,$2,1,$3) RETURNING id",
      [ownerUserId, worldId, JSON.stringify({ world: { title: "Recall fixture" }, entities: [] })]);
    const campaignId = await insert("INSERT INTO campaigns(owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,'Recall fixture',$3) RETURNING id",
      [ownerUserId, worldVersionId, TURNS]);
    await pool.query("INSERT INTO campaign_state(owner_user_id,campaign_id) VALUES($1,$2)", [ownerUserId, campaignId]);
    const providerId = await insert(`INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model)
      VALUES($1,$2,'openai_compatible','embedding','http://fixture.invalid/v1','recall') RETURNING id`, [ownerUserId, `recall ${randomUUID()}`]);
    await pool.query(`INSERT INTO campaign_memory_configs(campaign_id,owner_user_id,embedding_enabled,embedding_provider_profile_id,embedding_model,
        retrieval_implementation,retrieval_shadow_enabled) VALUES($1,$2,$3,$4,$5,'chunked_hybrid',false)`,
    [campaignId, ownerUserId, semantic !== "off", semantic === "off" ? null : providerId, semantic === "off" ? "" : "recall"]);

    const companionId = randomUUID();
    const queryVectors = events.map(() => noise());
    const spacing = Math.floor((TURNS * 0.65) / events.length);
    const turnIds: string[] = [];
    const targetIds: string[] = [];
    let scene = "";
    for (let ordinal = 1; ordinal <= TURNS; ordinal += 1) {
      const event = (ordinal - 8) % spacing === 0 ? (ordinal - 8) / spacing : -1;
      const passage = events[event]?.[0];
      const action = `I speak to ${pick(PEOPLE)} near ${pick(PLACES)}.`;
      // The companion is in every turn except the events, so the name alone proves nothing.
      const presence = companion && !passage ? ` ${companion.name} walks beside you.` : "";
      const paragraphs = [`${prose(9)}${presence}`, passage ? `${passage} ${prose(7)}` : prose(8)];
      scene = paragraphs.join("\n\n");
      const turnId = await insert("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private) VALUES($1,$2,$3,$4,$5,$6,'{}') RETURNING id",
        [id(), ownerUserId, campaignId, ordinal, action, scene]);
      turnIds.push(turnId);
      const content = `Turn ${ordinal}\nPlayer action: ${action}\nNarration: ${scene}`;
      // The importance formula matches the one that chronicle-repository.ts stores for accepted turns.
      const memoryId = await insert(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance,id)
        VALUES($1,$2,$3,$4,'turn_fiction',$5,$6,CEIL(length($6::text)/4.0),$7,$8) RETURNING id`,
      [ownerUserId, campaignId, worldVersionId, turnId, ordinal, content, Math.min(1, 0.5 + ordinal / 100), id()]);
      if (passage) targetIds[event] = memoryId;
      for (const [index, body] of [action, ...paragraphs].entries()) {
        // Strong: the passage is the clear best semantic match. Weak: several unrelated passages score higher.
        const embedding = passage && index === 2 ? toward(queryVectors[event]!, semantic === "strong" ? 0.9 : 0.45) : noise();
        await pool.query(`INSERT INTO chronicle_memory_chunks(owner_user_id,campaign_id,world_version_id,parent_memory_id,parent_content_hash,
            chunking_protocol_version,chunk_ordinal,chunk_kind,content,source_start_offset,source_end_offset,token_estimate,entities,entity_ids,embedding,
            embedding_status,embedding_provider_profile_id,embedding_model,embedding_dimensions,embedding_protocol_version,embedding_provider_fingerprint,
            embedding_content_hash,embedding_updated_at)
          SELECT $1,$2,$3,id,content_hash,'chronicle-chunk-v1',$5,$6,$7,0,length($7),CEIL(length($7::text)/4.0),'{}','{}',$8::vector,
            'embedded',$9,'recall',$10,'chronicle-embedding-v1','recall-fingerprint',$11,now() FROM chronicle_memories WHERE id=$4`,
        [ownerUserId, campaignId, worldVersionId, memoryId, index, index === 0 ? "turn_action" : "turn_narration", body,
          `[${embedding.map((value) => value.toFixed(6)).join(",")}]`, providerId, DIMENSIONS, chronicleContentHash(body)]);
      }
    }
    for (let index = 0; index < factCount; index += 1) {
      const ordinal = TURNS - RECENT_TURNS - (index % 60);
      await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,
          content,normalized_content,valid_from_turn) VALUES($8,$1,$2,$3,$4,$5,$6,$7,lower($7),$5)`,
      [ownerUserId, campaignId, worldVersionId, turnIds[ordinal - 1], ordinal, index, `Fact ${index}: ${sentence()}`, id()]);
    }
    const orderTies = async (order: typeof TIE_ORDERS[number]) => {
      const direction = order === "oldest first" ? "ASC" : "DESC";
      await pool.query(`UPDATE chronicle_memory_chunks chunk SET id=($2||lpad(numbered.position::text,12,'0'))::uuid
        FROM (SELECT chunks.id,row_number() OVER (ORDER BY parent.ordinal ${direction},chunks.chunk_ordinal ${direction}) AS position
          FROM chronicle_memory_chunks chunks JOIN chronicle_memories parent ON parent.id=chunks.parent_memory_id WHERE chunks.campaign_id=$1) numbered
        WHERE chunk.id=numbered.id`, [campaignId, risingIds()().slice(0, -12)]);
    };
    await orderTies("oldest first");

    const castSnapshot: CastGenerationSnapshot | undefined = companion && {
      version: "cast-context-v1", scope: { ownerUserId, campaignId }, worldVersionId, revision: 1,
      boundary: { turnNumber: TURNS, timelineRevision: 0 }, coverageStartTurn: 1, trackedThroughTurn: TURNS, discoveryStatus: "current",
      characters: [{ id: companionId, name: companion.name, aliases: companion.aliases, origin: { kind: "manual" }, profile: {}, pinned: false,
        ignored: false, revision: 1, firstObservedTurn: 1, lastObservedTurn: TURNS, lastMentionedTurn: null }],
      details: [{ characterId: companionId, observations: [], overrides: [] }]
    };
    const ranks = async (protocol: keyof typeof POLICIES, event: number) => {
      const direction = events[event]![1];
      const dependencies = { embeddings: {
        async resolve() {
          return semantic === "off" ? { status: "unconfigured", resolutionSource: "none", resolvedRole: null }
            : { status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: providerId, providerType: "openai_compatible", model: "recall" };
        },
        async load() { return { id: providerId, model: "recall", providerType: "openai_compatible", configuration: { embeddingDimensions: DIMENSIONS } }; },
        // The direction gets the event's vector. Scene and thread queries get one that is only loosely related.
        async embed(_provider: unknown, documents: readonly string[]) {
          return { embeddings: documents.map((document) => document.endsWith(direction) && document.length < direction.length + 40
            ? queryVectors[event]! : toward(queryVectors[event]!, 0.4)), responseId: "recall", usage: {}, reportedCost: null };
        },
        async fingerprint() { return "recall-fingerprint"; },
        async recordHealth() {}, async recordCost() { return null; }, logDiagnostic() {}
      } } as unknown as ChronicleGenerationTransactionDependencies;
      const client = await pool.connect();
      try {
        const result = await loadPostgresChronicleGenerationCandidates(client, {
          ownerUserId, campaignId, worldVersionId, query: direction, throughTurnNumber: TURNS, retrievalBudgetTokens: 32_000,
          storyMemoryPolicy: POLICIES[protocol], capturedSceneNarration: scene,
          ...(castSnapshot ? { castSnapshot } : {}),
          generationExclusions: { recentTurnIds: turnIds.slice(-RECENT_TURNS), protectedFactIds: [] }
        }, dependencies, { useSavepoints: false });
        return new Map(result.candidates.map((candidate) => [candidate.id, candidate.rank]));
      } finally { client.release(); }
    };
    return { targetIds, ranks, orderTies };
  }

  it.each([
    ["strong", 0], ["strong", 60], ["weak", 0], ["weak", 60], ["off", 0], ["off", 60]
  ] as const)("finds old events from sentence-length directions: %s semantic match, %i overflow facts", async (semantic, factCount) => {
    const fixture = await campaign(factCount, semantic);
    const missed: string[] = [];
    for (const order of TIE_ORDERS) {
      await fixture.orderTies(order);
      for (const protocol of ["history", "standard"] as const) {
        for (const [event, [, direction]] of EVENTS.entries()) {
          const rank = (await fixture.ranks(protocol, event)).get(fixture.targetIds[event]!);
          if (rank === undefined || rank > 16) missed.push(`${protocol}, ${order}: ${direction} (${rank ?? "not selected"})`);
        }
      }
    }
    expect(missed).toEqual([]);
  }, 120_000);

  // Only the lookup without embeddings sends a named character's aliases as extra queries.
  it("finds an event although the direction names a character who is in every other turn", async () => {
    const fixture = await campaign(0, "off", [["You slide the silver key under the stone.", "I ask Alden where he hid the silver key."]],
      { name: "Alden", aliases: ["Alden", "the warden"] });
    expect((await fixture.ranks("history", 0)).get(fixture.targetIds[0]!)).toBeLessThanOrEqual(3);
  }, 120_000);

  it.each(["strong", "off"] as const)("prefers the newer of two equally good matches: %s semantic match", async (semantic) => {
    const twin = ["The bell in the drowned tower rings three times.", "I row out to the drowned tower and listen for the bell."] as const;
    const fixture = await campaign(0, semantic, [twin, twin]);
    const ranks = await fixture.ranks("history", 1);
    expect(ranks.get(fixture.targetIds[1]!)).toBeLessThan(ranks.get(fixture.targetIds[0]!)!);
  }, 120_000);

  it.each(["history", "standard"] as const)("still follows a turn number the player names: %s", async (protocol) => {
    const fixture = await campaign(60, "weak", [["The tide leaves a brass whistle on the sand.", "I think about accepted turn 8 again."]]);
    expect((await fixture.ranks(protocol, 0)).get(fixture.targetIds[0]!)).toBeLessThanOrEqual(16);
  }, 120_000);
});
