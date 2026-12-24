import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresCampaignCastRepository, seedCampaignCastWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createCampaignCastApplication } from "../../packages/application/src/campaign-cast/use-cases.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { castPointOfViewEligible } from "../../packages/contracts/src/campaign-cast.js";
import { playableCharacterSchema } from "../../packages/contracts/src/world-library.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { applyValidatedCastDiscovery } from "../../packages/database/src/campaign-cast-discovery-publication.js";
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT } from "../../packages/contracts/src/prompt-library.js";
import { removeCast, storeStartingProfile } from "../helpers/starting-profile.js";

// "Available as point of view" is the cast journal value `pointOfViewEligible`, written as `set_point_of_view_eligible`.
const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Available as point of view: PATCH writer and Starting Cast seeding", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  const roster = [
    { id: "playable-entry", name: "Perrin", campaignUse: "playable", characterText: "" },
    { id: "both-entry", name: "Brannoc", campaignUse: "both", characterText: "" },
    { id: "supporting-entry", name: "Sela", campaignUse: "supporting", characterText: "" },
    { id: "supporting-stored", name: "Odile", campaignUse: "supporting", characterText: "", pointOfViewEligible: true },
    { id: "playable-stored", name: "Wendel", campaignUse: "playable", characterText: "", pointOfViewEligible: false }
  ];

  async function campaign(initialize = true, narration = "Corin waits at the harbor.") {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Point of view')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Point of view" }, playableCharacters: roster })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Point of view',1)",
      [campaignId, ownerUserId, worldVersionId]);
    await storeStartingProfile(pool, campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
    const scope = { ownerUserId, campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    if (initialize) await repo.initialize(scope);
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const latest = () => repo.current(scope);
    const protagonist = async () => (await latest()).characters.find(item => item.origin.kind === "protagonist")!;
    const discovered = async () => (await repo.applyBatch(scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create", name: "Corin", aliases: [], origin: { kind: "discovered" },
      evidence: { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }] })).characterIds[0]!;
    const patch = async (id: string, change: Record<string, unknown>) => {
      const current = await latest();
      return repo.edit(scope, id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
        expectedCharacterRevision: current.characters.find(item => item.id === id)!.revision, idempotencyKey: randomUUID(), ...change });
    };
    // Campaign creation passes copyPointOfViewEligible; the review and discovery callers do not.
    const seed = (entryId: string, copyPointOfViewEligible = true) => {
      const index = roster.findIndex(entry => entry.id === entryId), characterId = randomUUID();
      return withTransaction(pool, client => seedCampaignCastWithClient(client, scope, { characterId, worldVersionId, index, boundary,
        idempotencyKey: `campaign-seed:${campaignId}:${entryId}`, entry: playableCharacterSchema.parse(roster[index]),
        ...(copyPointOfViewEligible ? { copyPointOfViewEligible } : {}) })).then(() => characterId);
    };
    const events = async () => Number((await pool.query("SELECT count(*)::integer n FROM campaign_cast_events WHERE campaign_id=$1", [campaignId])).rows[0].n);
    return { scope, repo, campaignId, worldVersionId, turnId, boundary, latest, protagonist, discovered, patch, seed, events };
  }

  it("sets and clears Available as point of view on a Discovered character", async () => {
    const f = await campaign(), id = await f.discovered(), app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(f.repo), enabled: true, lifecycleEnabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const untouched = await f.repo.detail(f.scope, id);
      expect(untouched.character).not.toHaveProperty("pointOfViewEligible");
      expect(castPointOfViewEligible(untouched.character)).toBe(false);
      const send = async (value: boolean) => {
        const current = await f.latest(), person = current.characters.find(item => item.id === id)!;
        const response = await app.inject({ method: "PATCH", url: `/api/v1/campaigns/${f.campaignId}/cast/${id}`, payload: { expectedCastRevision: current.revision,
          expectedBoundary: current.boundary, expectedCharacterRevision: person.revision, idempotencyKey: randomUUID(), pointOfViewEligible: value } });
        expect(response.statusCode).toBe(200);
        return { before: { cast: current.revision, character: person.revision }, body: response.json() };
      };
      const set = await send(true);
      expect(set.body.revision).toBe(set.before.cast + 1);
      expect(set.body.character.revision).toBe(set.before.character + 1);
      expect(set.body.character.pointOfViewEligible).toBe(true);
      expect((await f.repo.detail(f.scope, id)).character.pointOfViewEligible).toBe(true);
      const cleared = await send(false);
      expect(cleared.body.revision).toBe(cleared.before.cast + 1);
      expect(cleared.body.character.revision).toBe(cleared.before.character + 1);
      const detail = await f.repo.detail(f.scope, id);
      expect(detail.character.pointOfViewEligible).toBe(false);
      expect(castPointOfViewEligible(detail.character)).toBe(false);
      const stored = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence", [f.campaignId])).rows.map(row => row.payload);
      expect(stored.slice(-2)).toEqual([[{ command: { kind: "set_point_of_view_eligible", characterId: id, value: true } }],
        [{ command: { kind: "set_point_of_view_eligible", characterId: id, value: false } }]]);
    } finally { await app.close(); }
  });

  it("refuses false on the Starting Character with cast_starting_character_fixed", async () => {
    const f = await campaign(), hero = await f.protagonist(), before = await f.latest();
    await expect(f.patch(hero.id, { pointOfViewEligible: false })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    // The rule comes before the Phase 3 refusals, so a situation State Edit does not change the answer.
    await expect(f.patch(hero.id, { pointOfViewEligible: false, setOverrides: { "state.location": "harbor" } })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    await expect(f.patch(hero.id, { pointOfViewEligible: false, pinned: true })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    expect(await f.latest()).toEqual(before);
  });

  it("true on the Starting Character is a no-op", async () => {
    const f = await campaign(), hero = await f.protagonist(), before = await f.latest(), events = await f.events();
    const result = await f.patch(hero.id, { pointOfViewEligible: true });
    expect(result.revision).toBe(before.revision);
    expect(result.character).toEqual(hero);
    expect(result.boundary).toEqual(before.boundary);
    expect(await f.events()).toBe(events);
    expect(await f.latest()).toEqual(before);
    expect(castPointOfViewEligible((await f.repo.detail(f.scope, hero.id)).character)).toBe(true);
    // With a situation State Edit, only the State Edit is stored.
    const edited = await f.patch(hero.id, { pointOfViewEligible: true, setOverrides: { "state.location": "harbor" } });
    expect(edited.revision).toBe(before.revision + 1);
    expect(edited.character.profile["state.location"]).toBe("harbor");
    expect(edited.character).not.toHaveProperty("pointOfViewEligible");
    const last = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence DESC LIMIT 1", [f.campaignId])).rows[0].payload;
    expect(last.map((item: { command: { kind: string } }) => item.command.kind)).toEqual(["override"]);
    // Other Phase 3 refusals still apply alongside it.
    await expect(f.patch(hero.id, { pointOfViewEligible: true, pinned: true })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    await expect(f.patch(hero.id, { pointOfViewEligible: true, name: "Renamed" })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
  });

  it("a Starting Cast Character seeded from a playable or both entry starts eligible; from a supporting entry it does not; a stored world value wins", async () => {
    const f = await campaign();
    const expected: Record<string, boolean> = { "playable-entry": true, "both-entry": true, "supporting-entry": false, "supporting-stored": true, "playable-stored": false };
    for (const [entryId, eligible] of Object.entries(expected)) {
      const id = await f.seed(entryId), detail = await f.repo.detail(f.scope, id);
      expect([entryId, castPointOfViewEligible(detail.character)]).toEqual([entryId, eligible]);
      // The command is written only when the value is true; absent reads as false.
      const payload = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence DESC LIMIT 1", [f.campaignId])).rows[0].payload;
      const written = payload.filter((item: { command: { kind: string } }) => item.command.kind === "set_point_of_view_eligible").map((item: { command: unknown }) => item.command);
      expect([entryId, written]).toEqual([entryId, eligible ? [{ kind: "set_point_of_view_eligible", characterId: id, value: true }] : []]);
      if (!eligible) expect(detail.character).not.toHaveProperty("pointOfViewEligible");
    }
  });

  it("a seed without copyPointOfViewEligible, as review and discovery publish, stores no value", async () => {
    const f = await campaign();
    for (const entryId of ["playable-entry", "both-entry", "supporting-stored"]) {
      const id = await f.seed(entryId, false), detail = await f.repo.detail(f.scope, id);
      expect([entryId, detail.character.pointOfViewEligible, castPointOfViewEligible(detail.character)]).toEqual([entryId, undefined, false]);
      const payload = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence DESC LIMIT 1", [f.campaignId])).rows[0].payload;
      expect(payload.map((item: { command: { kind: string } }) => item.command.kind)).toEqual(["create", "seed_profile", "set_automation"]);
    }
  });

  // Ruling 13: Add from world is a user-initiated seed from the world entry, so it copies the value as Starting Cast seeding does.
  // Add from world offers only supporting and both entries.
  it("Add from world copies the world entry's value: a both entry starts checked, a supporting entry stays unset, a stored value wins", async () => {
    const f = await campaign();
    const expected: Record<string, boolean> = { "both-entry": true, "supporting-entry": false, "supporting-stored": true };
    for (const [entryId, eligible] of Object.entries(expected)) {
      const preview = await f.repo.fromWorldPreview!(f.scope, { characterId: entryId });
      const added = await f.repo.fromWorld!(f.scope, { characterId: entryId, expectedWorldVersionId: f.worldVersionId, previewFingerprint: preview.previewFingerprint,
        expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() });
      expect(added.character.originProfile?.entityId).toBe(entryId);
      const detail = await f.repo.detail(f.scope, added.character.id);
      expect([entryId, detail.character.pointOfViewEligible, castPointOfViewEligible(detail.character)]).toEqual([entryId, eligible ? true : undefined, eligible]);
      // The command is written only when the value is true; absent reads as false.
      const payload = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence DESC LIMIT 1", [f.campaignId])).rows[0].payload;
      const written = payload.filter((item: { command: { kind: string } }) => item.command.kind === "set_point_of_view_eligible").map((item: { command: unknown }) => item.command);
      expect([entryId, written]).toEqual([entryId, eligible ? [{ kind: "set_point_of_view_eligible", characterId: added.character.id, value: true }] : []]);
    }
  });

  it("Add from world from a supporting entry leaves an existing character's stored value as it is", async () => {
    const f = await campaign(true, "Sela waits at the harbor.");
    const sela = (await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create", name: "Sela", aliases: [], origin: { kind: "manual" } }] })).characterIds[0]!;
    await f.patch(sela, { pointOfViewEligible: true });
    const preview = await f.repo.fromWorldPreview!(f.scope, { characterId: "supporting-entry", targetCastCharacterId: sela });
    const person = (await f.latest()).characters.find(item => item.id === sela)!;
    const added = await f.repo.fromWorld!(f.scope, { characterId: "supporting-entry", targetCastCharacterId: sela, expectedCharacterRevision: person.revision, expectedWorldVersionId: f.worldVersionId,
      previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() });
    expect(added.character.id).toBe(sela);
    expect(added.character.originProfile?.entityId).toBe("supporting-entry");
    expect((await f.repo.detail(f.scope, sela)).character.pointOfViewEligible).toBe(true);
  });

  it("Add from world keeps a stored untick, and still checks a character with no stored value", async () => {
    for (const stored of [false, undefined]) {
      const f = await campaign(true, "Brannoc waits at the harbor.");
      const target = (await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create", name: "Brannoc", aliases: [], origin: { kind: "manual" } }] })).characterIds[0]!;
      if (stored !== undefined) await f.patch(target, { pointOfViewEligible: stored });
      const preview = await f.repo.fromWorldPreview!(f.scope, { characterId: "both-entry", targetCastCharacterId: target });
      const person = (await f.latest()).characters.find(item => item.id === target)!;
      await f.repo.fromWorld!(f.scope, { characterId: "both-entry", targetCastCharacterId: target, expectedCharacterRevision: person.revision, expectedWorldVersionId: f.worldVersionId,
        previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() });
      expect([stored, (await f.repo.detail(f.scope, target)).character.pointOfViewEligible]).toEqual([stored, stored === false ? false : true]);
    }
  });

  it("a Discovered character published from a playable or both world entry reads pointOfViewEligible false", async () => {
    for (const [entryId, name] of [["both-entry", "Brannoc"], ["playable-entry", "Perrin"]] as const) {
      const quote = `${name} waits at the harbor.`, f = await campaign(true, quote), providerProfileId = randomUUID();
      await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.campaignId]);
      const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "fixture" }, preset: null,
        candidates: [{ modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
        presetSystemPrompt: "", parameters: {}, endpointReference: "fixture-endpoint", credentialReference: providerProfileId,
        profileRevision: "fixture", authorityRevision: "fixture", requestTimeoutMs: 30000, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
      const execution = { providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) };
      await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnId, execution, enabled: true }));
      const job = (await createCastDiscoveryJobRepository(pool, () => true).claim(`point-of-view-${randomUUID()}`))!;
      job.output = { version: 1, characters: [{ localKey: entryId, name, aliases: [], existingCharacterId: null,
        identityEvidence: [{ paragraphId: "p1", quote }], observations: [] }] };
      job.execution.admission = { castPresetsEnabled: true, identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
      expect((await withTransaction(pool, client => applyValidatedCastDiscovery(client, job, true))).validationSummary.accepted).toBe(1);
      const person = (await f.latest()).characters.find(item => item.name === name)!;
      // A both entry is seeded through the discovery publication caller; a playable entry is never seeded there (first-appearance "plain").
      expect([entryId, person.origin.kind, person.originProfile?.entityId]).toEqual([entryId, "world", entryId === "both-entry" ? entryId : undefined]);
      expect([entryId, person.pointOfViewEligible, castPointOfViewEligible(person)]).toEqual([entryId, undefined, false]);
    }
  });

  it("export after a write is cast archive v7 and re-imports to the same projection", async () => {
    const f = await campaign(), id = await f.discovered();
    // A supporting Starting Cast Character stores nothing new, and the Starting Character's true is a no-op.
    await f.seed("supporting-entry");
    await f.patch((await f.protagonist()).id, { pointOfViewEligible: true });
    const plain = await withTransaction(pool, client => exportCampaignCast(client, f.scope));
    const again = await withTransaction(pool, client => exportCampaignCast(client, f.scope));
    expect(plain!.formatVersion).toBeLessThan(7);
    expect(JSON.stringify(again)).toBe(JSON.stringify(plain));

    await f.patch(id, { pointOfViewEligible: true });
    const payload = (await withTransaction(pool, client => exportCampaignCast(client, f.scope)))!;
    expect(payload.formatVersion).toBe(7);
    expect(payload.events.flatMap(event => event.commands).filter(item => item.command.kind === "set_point_of_view_eligible")).toEqual([
      { command: { kind: "set_point_of_view_eligible", characterId: id, value: true } }]);

    const destination = await campaign(false);
    await removeCast(pool, destination.scope.campaignId);
    const { characterIds } = await withTransaction(pool, client => importCampaignCast(client, destination.scope, payload,
      { turns: new Map([[f.turnId, destination.turnId]]), worlds: new Map([[f.worldVersionId, destination.worldVersionId]]) }));
    // The profile is not part of the cast payload; an import stores it after the cast.
    await storeStartingProfile(pool, destination.scope.campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    await destination.repo.rebuild(destination.scope);
    const projection = (characters: Awaited<ReturnType<typeof f.latest>>["characters"]) => characters
      .map(person => ({ name: person.name, origin: person.origin.kind, revision: person.revision, pointOfViewEligible: person.pointOfViewEligible, candidate: castPointOfViewEligible(person) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const source = await f.latest(), restored = await destination.latest();
    expect(projection(restored.characters)).toEqual(projection(source.characters));
    expect(restored.revision).toBe(source.revision);
    expect((await destination.repo.detail(destination.scope, characterIds.get(id)!)).character.pointOfViewEligible).toBe(true);
  });

  it("refused while a generation is active, like other edits", async () => {
    const f = await campaign(), id = await f.discovered(), hero = await f.protagonist();
    const provider = randomUUID();
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,provider_role,name,base_url,default_model,provider_type)
      VALUES($1,$2,'text','Point of view','http://localhost:1234','test','lmstudio')`, [provider, ownerUserId]);
    await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$3,$4,1,'Continue','generating')`, [ownerUserId, f.campaignId, provider, randomUUID()]);
    const before = await f.latest();
    await expect(f.patch(id, { pinned: true })).rejects.toMatchObject({ code: "cast_generation_active" });
    await expect(f.patch(id, { pointOfViewEligible: true })).rejects.toMatchObject({ code: "cast_generation_active" });
    await expect(f.patch(hero.id, { pointOfViewEligible: true })).rejects.toMatchObject({ code: "cast_generation_active" });
    expect(await f.latest()).toEqual(before);
  });
});
