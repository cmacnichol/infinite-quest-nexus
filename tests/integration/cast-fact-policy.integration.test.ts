import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CastTrackedField } from "../../packages/contracts/src/campaign-cast.js";
import type { CastFactPolicy } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { runCastDiscoveryOnce } from "../../packages/application/src/campaign-cast/discovery.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { applyCastBoundaryChange } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Fact = [field: CastTrackedField, value: string, quote?: string | undefined, mode?: "fact" | "claim"];

integration("discovery under the sentence fact rules", () => {
  let pool: DatabasePool, ownerUserId: string;
  const campaignIds: string[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds]); await pool?.end(); });

  async function story(...narrations: string[]) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), scope = { ownerUserId, campaignId }, turnIds: string[] = [];
    campaignIds.push(campaignId);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Facts')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [versionId, worldId, ownerUserId,
      JSON.stringify({ world: { title: "Facts" }, playableCharacters: [{ id: "tom", name: "Tom", campaignUse: "supporting", profile: { identity: { pronouns: "he/him" }, appearance: { distinguishingFeatures: ["a broken nose"] } } }] })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Facts',1)", [campaignId, ownerUserId, versionId]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [campaignId, ownerUserId]);
    for (const [index, narration] of narrations.entries()) {
      turnIds.push(randomUUID());
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [turnIds.at(-1), ownerUserId, campaignId, index + 1, narration]);
    }
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await repo.initialize(scope);
    const fence = async () => { const cast = await repo.current(scope); return { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: randomUUID() }; };
    const preview = await repo.fromWorldPreview!(scope, { characterId: "tom" });
    const tom = (await repo.fromWorld!(scope, { characterId: "tom", expectedWorldVersionId: versionId, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary,
      idempotencyKey: randomUUID(), previewFingerprint: preview.previewFingerprint })).character.id;
    const mara = (await repo.create(scope, { ...await fence(), name: "Mara", aliases: [], profile: { "identity.pronouns": "she/her" } })).character.id;
    // Tom and Mara joined at the first turn. The story went on from there.
    await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [campaignId, narrations.length]);
    const person = async (characterId: string) => (await repo.current(scope)).characters.find(item => item.id === characterId)!;
    const review = async () => (await repo.candidates(scope, { view: "review" })).candidates;

    async function enqueue(turn: number, factPolicy?: CastFactPolicy) {
      const execution: RuntimeTextExecution = { id: randomUUID(), providerRole: "text", providerType: "openrouter", name: "Fixture", model: "fixture", contextWindowTokens: 32768,
        maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000, configuration: {}, executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint",
        textSelection: { kind: "openrouter_preset", slug: "fixture" }, async execute() { throw new Error("No provider call is expected."); } };
      const frozen = await prepareCastDiscoveryExecution({ ownerUserId, execution, identityPolicy: "unique_name", ...(factPolicy ? { factPolicy } : {}), ports: {
        async resolvePreset() { return { slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { model: "fixture" }, systemPrompt: "Frozen preset." }; },
        async discoverModels() { return [{ id: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048 }]; } } });
      return (await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope, turnId: turnIds[turn - 1]!, execution: frozen, enabled: true })))!;
    }
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    /** One provider answer: each name with the facts it reports. */
    const answer = (narration: string, version: 1 | 2, people: Record<string, Fact[]>) => ({ version, characters: Object.entries(people).map(([name, facts]) => ({ localKey: name, name, aliases: [],
      existingCharacterId: name === "Tom" ? tom : name === "Mara" ? mara : null, identityEvidence: [{ paragraphId: "p1", quote: narration.split(/(?<=\.) /u).find(sentence => sentence.includes(name))! }],
      observations: facts.map(([field, value, quote = narration, mode = "fact"]) => ({ paragraphId: "p1", field, value, quote, mode, speakerCharacterId: null })) })) });
    const run = async (turn: number, people: Record<string, Fact[]>, options: { policy?: CastFactPolicy; output?: unknown } = {}) => {
      const jobId = await enqueue(turn, options.policy);
      const result = await runCastDiscoveryOnce({ workerId: "facts", repository: jobs, extractor: { async extract(claim) {
        expect(claim.id).toBe(jobId);
        const output = answer(narrations[turn - 1]!, options.policy === "strict" ? 1 : 2, people), paragraphId = claim.source.paragraphs[0]!.id;
        return options.output ?? JSON.parse(JSON.stringify(output).replaceAll('"paragraphId":"p1"', `"paragraphId":"${paragraphId}"`));
      } } });
      return { jobId, result };
    };
    return { scope, repo, fence, tom, mara, person, review, run, enqueue, jobs, answer, narrations };
  }

  it("replays an old admission under the old rules and judges a new one by sentence", async () => {
    const narration = "Mara sat down. \"I'm fine,\" she said. She was bleeding.";
    const old = await story(narration), next = await story(narration);
    const facts = { Mara: [["state.condition", "bleeding"]] as Fact[] };
    expect((await old.run(1, facts, { policy: "strict" })).result).toBe("complete");
    expect((await old.person(old.mara)).profile["state.condition"]).toBeUndefined();
    expect((await old.review())).toHaveLength(1);

    const { jobId } = await next.run(1, facts);
    expect((await pool.query("SELECT execution_snapshot->'admission'->>'factPolicy' AS policy FROM campaign_cast_discovery_jobs WHERE id=$1", [jobId])).rows[0].policy).toBe("sentence_v2");
    expect((await next.person(next.mara)).profile["state.condition"]).toBe("bleeding");
    expect((await next.repo.detail(next.scope, next.mara)).observations).toMatchObject([{ field: "state.condition", value: "bleeding", evidence: { kind: "turn", turnNumber: 1, quote: narration } }]);
    expect(await next.review()).toEqual([]);
  });

  it("counts what became of each proposed fact, and shows the latest turns in the status", async () => {
    const f = await story("Mara puts on a grey cloak. Mara might leave.", "Mara changes into a raincoat. \"Mara is dead,\" said Tom.");
    expect((await f.repo.discoveryStatus!(f.scope)).recentFacts).toBeUndefined();
    const facts = async (jobId: string) => (await pool.query("SELECT validation_summary->'facts' AS facts FROM campaign_cast_discovery_receipts WHERE job_id=$1", [jobId])).rows[0].facts;
    const first = await f.run(1, { Mara: [["state.clothing", "grey cloak"]] });
    expect(await facts(first.jobId)).toEqual({ "state.clothing": { proposed: 1, recorded: 1, held: {}, dropped: {} } });
    const second = await f.run(2, { Mara: [["state.clothing", "raincoat"], ["state.status", "dead", "\"Mara is dead,\" said Tom.", "claim"]] });
    expect(await facts(second.jobId)).toEqual({ "state.clothing": { proposed: 1, recorded: 0, held: {}, dropped: { unsupported_field: 1 } },
      "state.status": { proposed: 1, recorded: 0, held: { status_claim: 1 }, dropped: {} } });
    expect((await f.repo.discoveryStatus!(f.scope)).recentFacts).toEqual({ fromTurn: 1, throughTurn: 2,
      all: { proposed: 3, recorded: 1, held: 1, dropped: 1 }, clothing: { proposed: 2, recorded: 1, held: 0, dropped: 1 } });
  });

  it("does not count facts as held for review when nobody can review them", async () => {
    const f = await story("Mara sat down. She puts on a grey cloak.", "Mara sat down. She puts on a red cloak.");
    /** Only "she" stands for the person, so somebody has to say who it is. */
    const output = (colour: string) => { const evidence = { paragraphId: "p1", quote: `She puts on a ${colour} cloak.` };
      return { localKey: "she", name: "Mara", aliases: [], existingCharacterId: f.mara, identityEvidence: [evidence], observations: [{ ...evidence, field: "state.clothing", value: `${colour} cloak`, mode: "fact", speakerCharacterId: null }] }; };
    const run = async (turn: number, colour: string) => { const { jobId } = await f.run(turn, {}, { output: { version: 2, characters: [output(colour)] } });
      return (await pool.query("SELECT validation_summary->'facts'->'state.clothing' AS facts FROM campaign_cast_discovery_receipts WHERE job_id=$1", [jobId])).rows[0].facts; };
    expect(await run(1, "grey")).toEqual({ proposed: 1, recorded: 0, held: { identity_not_supported: 1 }, dropped: {} });
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    await editor.changeRemoval!(f.scope, f.mara, "remove", { ...await f.fence(), expectedCharacterRevision: (await f.person(f.mara)).revision });
    expect(await run(2, "red")).toEqual({ proposed: 1, recorded: 0, held: {}, dropped: { not_recorded: 1 } });
  });

  it("updates the status of a world character without review, and a rewind removes it", async () => {
    const f = await story("Mara waits for Tom.", "Tom died at dawn. Mara wept.");
    await f.run(1, { Tom: [] });
    await f.run(2, { Tom: [["state.status", "dead", "Tom died at dawn."]] });
    expect((await f.person(f.tom)).profile["state.status"]).toBe("dead");
    expect(await f.review()).toEqual([]);
    await withTransaction(pool, async client => {
      await client.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [f.scope.campaignId]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "rewind-status" });
    });
    expect((await f.person(f.tom)).profile["state.status"]).toBeUndefined();
  });

  it("sends a speaker's claim of death to review, where only a person settles it", async () => {
    const f = await story("\"Mara is dead,\" said Tom.");
    await f.run(1, { Mara: [["state.status", "dead", undefined, "claim"]] });
    expect((await f.person(f.mara)).profile["state.status"]).toBeUndefined();
    const [item] = await f.review(), detail = item!.details![0]!;
    expect(detail).toMatchObject({ field: "state.status", value: "dead", reason: "status_claim", allowedActions: ["dismiss", "confirm"], canAcceptObservation: false });
    const request = async () => ({ ...await f.fence(), expectedCharacterRevision: (await f.person(f.mara)).revision, sourceHash: detail.sourceHash, observationIndex: 0 });
    await expect(f.repo.resolveDetail!(f.scope, item!.id, { ...await request(), action: "accept" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    await expect(f.repo.resolveDetail!(f.scope, item!.id, { ...await request(), action: "confirm", confirmedValue: "asleep" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect((await f.repo.resolveDetail!(f.scope, item!.id, { ...await request(), action: "confirm" })).character.profile["state.status"]).toBe("dead");
    expect(await f.review()).toEqual([]);
  });

  it("returning from the dead goes to review, and accepting and undoing work", async () => {
    const f = await story("Tom died at dawn.", "Tom came back at noon.", "Tom was missing.", "Tom died in the snow.");
    await f.run(1, { Tom: [["state.status", "dead"]] });
    await f.run(2, { Tom: [["state.status", "alive"]] });
    const status = async () => (await f.person(f.tom)).profile["state.status"];
    expect(await status()).toBe("dead");
    expect((await f.repo.detail(f.scope, f.tom)).observations.filter(item => item.field === "state.status")).toHaveLength(1);
    const [item] = await f.review(), detail = item!.details![0]!;
    expect(detail).toMatchObject({ value: "alive", reason: "status_after_death" });
    await f.repo.resolveDetail!(f.scope, item!.id, { ...await f.fence(), expectedCharacterRevision: (await f.person(f.tom)).revision, sourceHash: detail.sourceHash, observationIndex: 0, action: "confirm" });
    expect(await status()).toBe("alive");
    await f.repo.edit(f.scope, f.tom, { ...await f.fence(), expectedCharacterRevision: (await f.person(f.tom)).revision, clearOverrides: ["state.status"] });
    expect(await status()).toBe("dead");
  });

  it("publishes structured appearance of a discovered character and proposes it for a world character", async () => {
    const f = await story("Elena has red hair. Tom has a scar.");
    await f.run(1, { Elena: [["appearance.hair", "red hair", "Elena has red hair."]], Tom: [["appearance.distinguishingFeatures", "scar", "Tom has a scar."]] });
    const elena = (await f.repo.current(f.scope)).characters.find(person => person.name === "Elena")!;
    expect(elena.profile["appearance.hair"]).toBe("red hair");
    const [item] = await f.review(), detail = item!.details![0]!;
    expect(detail).toMatchObject({ field: "appearance.distinguishingFeatures", reason: "profile_edit_proposal", currentValue: "a broken nose", value: "a broken nose; scar" });
    const saved = await f.repo.resolveDetail!(f.scope, item!.id, { ...await f.fence(), expectedCharacterRevision: (await f.person(f.tom)).revision, sourceHash: detail.sourceHash, observationIndex: 0, action: "confirm" });
    expect(saved.character.campaignProfile).toMatchObject({ appearance: { distinguishingFeatures: ["a broken nose", "scar"] } });
  });

  it("keeps one review row for a proposal and a status of the same character", async () => {
    const f = await story("Tom has a scar. \"Tom is dead,\" said Mara.");
    await f.run(1, { Tom: [["appearance.distinguishingFeatures", "scar", "Tom has a scar."], ["state.status", "dead", "\"Tom is dead,\" said Mara.", "claim"]] });
    const items = await f.review();
    expect(items).toHaveLength(1);
    expect(items[0]!.details!.map(detail => [detail.reason, detail.allowedActions])).toEqual([["profile_edit_proposal", ["dismiss", "confirm"]], ["status_claim", ["dismiss", "confirm"]]]);
  });

  it("judges a held identity by the rules its job froze", async () => {
    const f = await story("Wren sat down. \"Quiet,\" Tom said. Wren was bleeding.", "Nothing happens.");
    for (const name of ["Wren", "Wren"]) await f.repo.create(f.scope, { ...await f.fence(), name, aliases: [], profile: {} });
    await f.run(1, { Wren: [["state.condition", "bleeding"], ["story.goals", "revenge", "Wren sat down."]] });
    const [item] = await f.review(), wren = (await f.repo.current(f.scope)).characters.find(person => person.name === "Wren")!;
    expect(item!.details).toBeUndefined();
    const solo = await story("Wren sat down. \"Quiet,\" Tom said. Wren was bleeding.");
    expect(wren.profile["state.condition"]).toBeUndefined();
    const saved = await f.repo.resolveCandidate!(f.scope, item!.id, { ...await f.fence(), action: "create" });
    // Two people called Wren are known, so the sentence still proves nothing about either. Nothing is left to review.
    expect(saved).toMatchObject({ observationIds: [], pendingObservations: [] });
    await solo.run(1, { Wren: [["state.condition", "bleeding"]] });
    expect((await solo.repo.current(solo.scope)).characters.find(person => person.name === "Wren")!.profile["state.condition"]).toBe("bleeding");
  });

  it("rejected output changes nothing", async () => {
    const f = await story("Tom died at dawn."), before = await f.repo.current(f.scope);
    expect((await f.run(1, {}, { output: { version: 2, characters: [{ name: "Tom" }] } })).result).toBe("failed");
    expect(await f.repo.current(f.scope)).toEqual(before);
    expect(await f.review()).toEqual([]);
  });

  it("two workers cannot publish one job twice", async () => {
    const f = await story("Tom died at dawn.");
    await f.enqueue(1);
    const claims = await Promise.all([f.jobs.claim("one"), f.jobs.claim("two")]);
    const claim = claims.find(item => item !== null)!;
    expect(claims.filter(item => item !== null)).toHaveLength(1);
    const output = JSON.parse(JSON.stringify(f.answer(f.narrations[0]!, 2, { Tom: [["state.status", "dead"]] })).replaceAll('"p1"', JSON.stringify(claim.source.paragraphs[0]!.id)));
    await f.jobs.checkpoint(claim, output);
    await Promise.allSettled([f.jobs.publish(claim), f.jobs.publish(claim)]);
    expect((await f.repo.detail(f.scope, f.tom)).observations.filter(item => item.field === "state.status")).toHaveLength(1);
  });
});
