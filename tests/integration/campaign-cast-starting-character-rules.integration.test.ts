import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createCampaignCastApplication } from "../../packages/application/src/campaign-cast/use-cases.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { campaignCharacterProfileUpdateSchema } from "../../packages/contracts/src/world-library.js";
import type { EditStartingProfile } from "../../packages/contracts/src/campaign-cast.js";
import { createPostgresCharacterProfileRepository } from "../../packages/database/src/campaign-transfer-character-repository.js";
import { createPostgresWorldCampaignTransactionPort } from "../../packages/database/src/world-campaign-transaction.js";
import { sha256 } from "../../packages/domain/src/text.js";

type Origin = "Added" | "Discovered" | "Starting Cast";
const origins: Origin[] = ["Added", "Discovered", "Starting Cast"];

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Starting Character lifecycle and identity refusals", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  async function fixture() {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID(), destinationWorldId = randomUUID();
    const content = { world: { title: "Starting Character rules" }, playableCharacters: [
      { id: "guide", name: "Tamsin", campaignUse: "supporting", characterText: "", profile: { story: { goals: "Guard the gate" } } }] };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Starting Character rules')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify(content)]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,character_profile) VALUES($1,$2,$3,'Starting Character rules',1,$4)",
      [campaignId, ownerUserId, worldVersionId, JSON.stringify({ name: "Iven", profile: { story: { role: "courier" } } })]);
    const turnId = randomUUID(), narration = "Corin waits at the harbor.";
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Destination')", [destinationWorldId, ownerUserId]);
    await pool.query("INSERT INTO world_drafts(world_id,owner_user_id,revision,content) VALUES($1,$2,1,$3)", [destinationWorldId, ownerUserId, JSON.stringify({ world: { title: "Destination" } })]);
    const scope = { ownerUserId, campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const latest = () => repo.current(scope);
    const find = async (id: string) => (await latest()).characters.find(item => item.id === id)!;
    const protagonist = async () => (await latest()).characters.find(item => item.origin.kind === "protagonist")!;
    const added = async (name = `Added ${randomUUID().replace(/\d/gu, digit => "ghijklmnop"[Number(digit)]!).slice(0, 8)}`) => {
      const current = await latest();
      return (await repo.create(scope, { expectedCastRevision: current.revision, expectedBoundary: boundary, idempotencyKey: randomUUID(), name, aliases: [], profile: {} })).character.id;
    };
    const discovered = async () => (await repo.applyBatch(scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create", name: "Corin", aliases: [], origin: { kind: "discovered" },
      evidence: { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }] })).characterIds[0]!;
    const startingCast = async () => {
      const preview = await repo.fromWorldPreview!(scope, { characterId: "guide" });
      return (await repo.fromWorld!(scope, { characterId: "guide", expectedWorldVersionId: worldVersionId, previewFingerprint: preview.previewFingerprint,
        expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() })).character.id;
    };
    const make = (origin: Origin) => origin === "Added" ? added() : origin === "Discovered" ? discovered() : startingCast();
    const lifecycle = async (id: string) => {
      const current = await latest();
      return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, expectedCharacterRevision: current.characters.find(item => item.id === id)!.revision, idempotencyKey: randomUUID() };
    };
    const mergeRequest = async (targetId: string, sourceId: string) => {
      const current = await latest(), target = current.characters.find(item => item.id === targetId)!, source = current.characters.find(item => item.id === sourceId)!;
      return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, expectedCharacterRevision: target.revision,
        expectedSourceCharacterRevision: source.revision, sourceCharacterId: sourceId, reviewedAliases: [source.name], choices: {}, idempotencyKey: randomUUID() };
    };
    const promoteRequest = async (id: string) => {
      const preview = await repo.promotionPreview!(scope, id, destinationWorldId);
      return { worldId: destinationWorldId, expectedDraftRevision: preview.draftRevision, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary,
        expectedCharacterRevision: preview.characterRevision, mode: "add" as const, selections: [{ destinationPath: "name", sourcePath: "name" }], idempotencyKey: randomUUID() };
    };
    const patch = async (id: string, change: Record<string, unknown>) => {
      const current = await latest();
      return repo.edit(scope, id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
        expectedCharacterRevision: current.characters.find(item => item.id === id)!.revision, idempotencyKey: randomUUID(), ...change });
    };
    const authored = async (id: string, change: Record<string, unknown>) => {
      const current = await latest();
      return repo.editAuthoredProfile!(scope, id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
        expectedCharacterRevision: current.characters.find(item => item.id === id)!.revision, idempotencyKey: randomUUID(), ...change });
    };
    return { scope, repo, campaignId, destinationWorldId, latest, find, protagonist, added, make, startingCast, lifecycle, mergeRequest, promoteRequest, patch, authored };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  // Each action names how to try it on a character and how to check the allowed result today.
  const actions: { action: string; attempt: (f: Fixture, id: string, partner: string) => Promise<unknown>; allowed: (f: Fixture, id: string, origin: Origin) => Promise<void> }[] = [
    { action: "remove",
      attempt: async (f, id) => f.repo.changeRemoval!(f.scope, id, "remove", await f.lifecycle(id)),
      allowed: async (f, id) => { expect((await f.repo.changeRemoval!(f.scope, id, "remove", await f.lifecycle(id))).character.removed).toBe(true); } },
    { action: "restore",
      attempt: async (f, id) => f.repo.changeRemoval!(f.scope, id, "restore", await f.lifecycle(id)),
      allowed: async (f, id) => {
        await f.repo.changeRemoval!(f.scope, id, "remove", await f.lifecycle(id));
        expect((await f.repo.changeRemoval!(f.scope, id, "restore", await f.lifecycle(id))).character.removed).toBe(false);
      } },
    { action: "merge as source",
      attempt: async (f, id, partner) => f.repo.merge!(f.scope, partner, await f.mergeRequest(partner, id)),
      allowed: async (f, id, origin) => {
        const target = await f.added(), request = f.repo.merge!(f.scope, target, await f.mergeRequest(target, id));
        // A seeded source cannot fold into an unseeded target; that refusal is unchanged.
        if (origin === "Starting Cast") return void await expect(request).rejects.toMatchObject({ code: "cast_merge_invalid" });
        await request;
        expect((await f.find(id)).mergedIntoCharacterId).toBe(target);
      } },
    { action: "merge as target",
      attempt: async (f, id, partner) => f.repo.merge!(f.scope, id, await f.mergeRequest(id, partner)),
      allowed: async (f, id) => {
        const source = await f.added();
        await f.repo.merge!(f.scope, id, await f.mergeRequest(id, source));
        expect((await f.find(source)).mergedIntoCharacterId).toBe(id);
      } },
    { action: "merge preview as source",
      attempt: async (f, id, partner) => f.repo.mergePreview!(f.scope, partner, id),
      allowed: async (f, id) => {
        const other = await f.added(), preview = await f.repo.mergePreview!(f.scope, other, id);
        expect([preview.target.character.id, preview.source.character.id].sort()).toEqual([other, id].sort());
      } },
    { action: "merge preview as target",
      attempt: async (f, id, partner) => f.repo.mergePreview!(f.scope, id, partner),
      allowed: async (f, id) => {
        const other = await f.added(), preview = await f.repo.mergePreview!(f.scope, id, other);
        expect(preview.target.character.id).toBe(id);
        expect(preview.source.character.id).toBe(other);
      } },
    { action: "promotion preview",
      attempt: async (f, id) => f.repo.promotionPreview!(f.scope, id, f.destinationWorldId),
      allowed: async (f, id) => { expect((await f.repo.promotionPreview!(f.scope, id, f.destinationWorldId)).destinations.some(item => item.path === "name")).toBe(true); } },
    { action: "promote",
      attempt: async (f, id) => f.repo.promote!(f.scope, id, {
        worldId: f.destinationWorldId, expectedDraftRevision: 1, ...await f.lifecycle(id), mode: "add", selections: [{ destinationPath: "name", sourcePath: "name" }] }),
      allowed: async (f, id) => {
        const result = await f.repo.promote!(f.scope, id, await f.promoteRequest(id));
        const draft = (await pool.query("SELECT content FROM world_drafts WHERE world_id=$1", [f.destinationWorldId])).rows[0]!.content;
        expect(draft.playableCharacters.map((entry: { id: string }) => entry.id)).toContain(result.characterId);
      } },
    { action: "PATCH ignored: true",
      attempt: async (f, id) => f.patch(id, { ignored: true }),
      allowed: async (f, id) => { expect((await f.patch(id, { ignored: true })).character.ignored).toBe(true); } },
    { action: "PATCH name",
      attempt: async (f, id) => f.patch(id, { name: "Renamed" }),
      allowed: async (f, id) => { expect((await f.patch(id, { name: "Renamed" })).character.name).toBe("Renamed"); } },
    { action: "PATCH aliases",
      attempt: async (f, id) => f.patch(id, { aliases: ["Nickname"] }),
      allowed: async (f, id) => { expect((await f.patch(id, { aliases: ["Nickname"] })).character.aliases).toEqual(["Nickname"]); } }
  ];

  it.each(actions)("refuses $action on the Starting Character with cast_starting_character_fixed and allows it for Added, Discovered and Starting Cast", async ({ attempt, allowed }) => {
    const f = await fixture();
    for (const origin of origins) {
      const id = await f.make(origin);
      await allowed(f, id, origin);
    }
    const partner = await f.added(), hero = await f.protagonist(), before = await f.latest();
    await expect(attempt(f, hero.id, partner)).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    // Refused before any journal write.
    expect(await f.latest()).toEqual(before);
  });

  it("refuses a Starting Character PATCH that mixes an identity field with other fields, and keeps cast_protagonist_read_only otherwise", async () => {
    const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
    await expect(f.patch(hero.id, { ignored: true, pinned: true })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    await expect(f.patch(hero.id, { name: "Renamed", setOverrides: { "appearance.description": "Tall" } })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    await expect(f.patch(hero.id, { pinned: true })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
    await expect(f.patch(hero.id, { setOverrides: { "appearance.description": "Tall" } })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
    expect((await f.latest()).revision).toBe(before.revision);
  });

  it("refuses PATCH ignored: false on the Starting Character with cast_starting_character_fixed", async () => {
    const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
    await expect(f.patch(hero.id, { ignored: false })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    expect(await f.latest()).toEqual(before);
  });

  it("refuses merging the Starting Character with itself with cast_starting_character_fixed, for preview and merge", async () => {
    const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
    await expect(f.repo.mergePreview!(f.scope, hero.id, hero.id)).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    await expect(f.repo.merge!(f.scope, hero.id, await f.mergeRequest(hero.id, hero.id))).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    expect(await f.latest()).toEqual(before);
  });

  describe("State Edits", () => {
    const situation = { "state.location": "the harbor", "state.condition": "winded", "state.clothing": "a grey cloak", "story.goals": "Find the ferryman", "state.status": "missing" } as const;
    it("the Starting Character accepts State Edits on state.location, state.condition, state.clothing, story.goals and state.status", async () => {
      const f = await fixture(), hero = await f.protagonist();
      const edited = await f.patch(hero.id, { setOverrides: situation });
      expect(edited.character.profile).toMatchObject(situation);
      for (const field of (Object.keys(situation) as (keyof typeof situation)[])) expect(edited.character.fieldSources?.[field]).toBe("override");
      const cleared = await f.patch(hero.id, { clearOverrides: ["state.clothing", "state.status"] });
      expect(cleared.character.fieldSources?.["state.clothing"]).not.toBe("override");
      expect(cleared.character.fieldSources?.["state.status"]).not.toBe("override");
      expect(cleared.character.profile["state.location"]).toBe("the harbor");
    });
    it("a later story Observation replaces a Starting Character State Edit", async () => {
      const f = await fixture(), hero = await f.protagonist();
      await f.patch(hero.id, { setOverrides: { "state.location": "the harbor" } });
      const turnId = randomUUID(), narration = "Iven crosses the square.";
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,2,$4)", [turnId, ownerUserId, f.campaignId, narration]);
      await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [f.campaignId]);
      const current = await f.latest();
      await f.repo.applyBatch(f.scope, { boundary: current.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: hero.id, field: "state.location", value: "the square",
        mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
        evidence: { kind: "turn", turnId, turnNumber: 2, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }] });
      const after = await f.find(hero.id);
      expect(after.profile["state.location"]).toBe("the square");
      expect(after.fieldSources?.["state.location"]).toBe("observation");
    });
    it("undoes a Starting Character State Edit with clearOverrides when there was no earlier edit, and with the prior value otherwise", async () => {
      const f = await fixture(), hero = await f.protagonist();
      const before = (await f.find(hero.id)).fieldSources?.["state.location"];
      await f.patch(hero.id, { setOverrides: { "state.location": "the harbor" } });
      const undone = await f.patch(hero.id, { clearOverrides: ["state.location"] });
      expect(undone.character.fieldSources?.["state.location"]).toBe(before);
      expect(undone.character.fieldSources?.["state.location"]).not.toBe("override");
      // An edit over a story Observation: clearing it brings back the Observation's value and source.
      const narration = "Corin waits at the harbor.";
      await f.repo.applyBatch(f.scope, { boundary: (await f.latest()).boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: hero.id, field: "state.condition", value: "tired",
        mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
        evidence: { kind: "turn", turnId: (await pool.query("SELECT id FROM turns WHERE campaign_id=$1 AND turn_number=1", [f.campaignId])).rows[0].id, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }] });
      const observed = await f.find(hero.id);
      expect([observed.profile["state.condition"], observed.fieldSources?.["state.condition"]]).toEqual(["tired", "observation"]);
      await f.patch(hero.id, { setOverrides: { "state.condition": "winded" } });
      const cleared = await f.patch(hero.id, { clearOverrides: ["state.condition"] });
      expect([cleared.character.profile["state.condition"], cleared.character.fieldSources?.["state.condition"]]).toEqual(["tired", "observation"]);
      // An edit over an earlier edit: undo writes the earlier value back, and the field shows that value again.
      await f.patch(hero.id, { setOverrides: { "state.condition": "winded" } });
      const prior = await f.find(hero.id);
      const changed = await f.patch(hero.id, { setOverrides: { "state.condition": "rested" } });
      expect(changed.character.profile["state.condition"]).toBe("rested");
      const restored = await f.patch(hero.id, { setOverrides: { "state.condition": prior.profile["state.condition"] } });
      expect(restored.character.profile["state.condition"]).toBe("winded");
      expect([restored.character.profile["state.condition"], restored.character.fieldSources?.["state.condition"]])
        .toEqual([prior.profile["state.condition"], prior.fieldSources?.["state.condition"]]);
    });
    it("a Starting Character State Edit on story.background is refused with cast_protagonist_read_only and stores nothing", async () => {
      const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
      await expect(f.patch(hero.id, { setOverrides: { "story.background": "Orphan" } })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      await expect(f.patch(hero.id, { setOverrides: { "state.location": "harbor", "story.background": "Orphan" } })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      await expect(f.patch(hero.id, { clearOverrides: ["story.background"] })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      await expect(f.patch(hero.id, { setOverrides: { "state.location": "harbor" }, pinned: true })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      await expect(f.patch(hero.id, { setOverrides: { "appearance.hair": "red" } })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      expect(await f.latest()).toEqual(before);
    });
    it("name, aliases and ignored on the Starting Character still answer cast_starting_character_fixed", async () => {
      const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
      for (const change of [{ name: "Renamed" }, { aliases: ["Nickname"] }, { ignored: true }, { ignored: false }])
        await expect(f.patch(hero.id, { ...change, setOverrides: { "state.location": "harbor" } })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
      expect(await f.latest()).toEqual(before);
    });
    it("status can be set on every origin and reverted from dead by the user", async () => {
      const f = await fixture(), ids = [(await f.protagonist()).id];
      for (const origin of origins) ids.push(await f.make(origin));
      for (const id of ids) {
        expect((await f.patch(id, { setOverrides: { "state.status": "dead" } })).character.profile["state.status"]).toBe("dead");
        const revived = await f.patch(id, { setOverrides: { "state.status": "alive" } });
        expect(revived.character.profile["state.status"]).toBe("alive");
        expect(revived.character.fieldSources?.["state.status"]).toBe("override");
      }
    });
    it("Discovered and Added Characters accept structured appearance overrides (appearance.hair, appearance.eyes)", async () => {
      const f = await fixture();
      for (const origin of ["Added", "Discovered"] as const) {
        const id = await f.make(origin);
        const edited = await f.patch(id, { setOverrides: { "appearance.hair": "red", "appearance.eyes": "grey" } });
        expect(edited.character.profile).toMatchObject({ "appearance.hair": "red", "appearance.eyes": "grey" });
        expect(edited.character.fieldSources?.["appearance.hair"]).toBe("override");
        const cleared = await f.patch(id, { clearOverrides: ["appearance.hair"] });
        expect(cleared.character.profile["appearance.hair"]).toBeUndefined();
        expect(cleared.character.profile["appearance.eyes"]).toBe("grey");
      }
    });
    it("a Starting Cast Character's structured appearance still saves through the authored-profile path", async () => {
      const f = await fixture(), id = await f.startingCast();
      await expect(f.patch(id, { setOverrides: { "appearance.hair": "red" } })).rejects.toMatchObject({ code: "cast_fixed_field_override" });
      const saved = await f.authored(id, { set: { "appearance.hair": "red" } });
      expect(saved.character.fieldSources?.["appearance.hair"]).toBe("campaign_edit");
      expect((await f.patch(id, { setOverrides: { "state.status": "missing" } })).character.profile["state.status"]).toBe("missing");
    });
    it("an invalid status value is rejected by the request schema over HTTP (the routes answer schema errors 422 cast_invalid_request)", async () => {
      const f = await fixture(), app = Fastify(), hero = await f.protagonist();
      await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(f.repo), enabled: true, lifecycleEnabled: true, resolveOwner: async () => ({ ownerUserId }) });
      try {
        const current = await f.latest();
        const response = await app.inject({ method: "PATCH", url: `/api/v1/campaigns/${f.campaignId}/cast/${hero.id}`, payload: { expectedCastRevision: current.revision,
          expectedBoundary: current.boundary, expectedCharacterRevision: hero.revision, idempotencyKey: randomUUID(), setOverrides: { "state.status": "asleep" } } });
        expect(response.statusCode).toBe(422);
        expect(response.json().code).toBe("cast_invalid_request");
      } finally { await app.close(); }
    });
  });

  describe("authored-profile", () => {
    const fixedRequests: { field: string; change: Record<string, unknown> }[] = [
      { field: "ignored", change: { ignored: true } },
      { field: "name", change: { name: "Renamed" } },
      { field: "aliases", change: { aliases: ["Nickname"] } },
      { field: "resetIdentity", change: { resetIdentity: true } }
    ];
    it.each(fixedRequests)("refuses $field on the Starting Character with cast_starting_character_fixed, alone or with other fields", async ({ change }) => {
      const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
      await expect(f.authored(hero.id, change)).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
      await expect(f.authored(hero.id, { ...change, set: { "story.role": "Captain" }, pinned: true })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
      expect(await f.latest()).toEqual(before);
    });
    it("keeps cast_protagonist_read_only for a stable-field-only request on the Starting Character", async () => {
      const f = await fixture(), hero = await f.protagonist(), before = await f.latest();
      await expect(f.authored(hero.id, { set: { "story.role": "Captain" } })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      await expect(f.authored(hero.id, { pinned: true })).rejects.toMatchObject({ code: "cast_protagonist_read_only" });
      expect(await f.latest()).toEqual(before);
    });
    it("applies the same requests to a Starting Cast character as before", async () => {
      const f = await fixture(), id = await f.startingCast();
      expect((await f.authored(id, { set: { "story.role": "Captain" } })).character.revision).toBeGreaterThan(0);
      expect((await f.authored(id, { name: "Renamed" })).character.name).toBe("Renamed");
      expect((await f.authored(id, { aliases: ["Nickname"] })).character.aliases).toEqual(["Nickname"]);
      expect((await f.authored(id, { resetIdentity: true })).character.name).toBe("Tamsin");
      expect((await f.authored(id, { ignored: true })).character.ignored).toBe(true);
    });
  });

  describe("API", () => {
    async function api() {
      const f = await fixture(), app = Fastify();
      await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(f.repo), enabled: true, lifecycleEnabled: true, resolveOwner: async () => ({ ownerUserId }) });
      return { ...f, app, base: `/api/v1/campaigns/${f.campaignId}/cast` };
    }
    it.each([
      { action: "remove", method: "POST" as const, suffix: "/remove", body: {} },
      { action: "PATCH ignored", method: "PATCH" as const, suffix: "", body: { ignored: true } }
    ])("returns 422 cast_starting_character_fixed without editorDestination for $action", async ({ method, suffix, body }) => {
      const t = await api();
      try {
        const hero = await t.protagonist();
        const response = await t.app.inject({ method, url: `${t.base}/${hero.id}${suffix}`, payload: { ...await t.lifecycle(hero.id), ...body } });
        expect(response.statusCode).toBe(422);
        expect(response.json().code).toBe("cast_starting_character_fixed");
        expect(response.json()).not.toHaveProperty("editorDestination");
      } finally { await t.app.close(); }
    });
    it("keeps cast_protagonist_read_only with editorDestination for a PATCH of a stable field on the Starting Character", async () => {
      const t = await api();
      try {
        const hero = await t.protagonist();
        const response = await t.app.inject({ method: "PATCH", url: `${t.base}/${hero.id}`, payload: { ...await t.lifecycle(hero.id), setOverrides: { "appearance.description": "Tall" } } });
        expect(response.statusCode).toBe(422);
        expect(response.json()).toMatchObject({ code: "cast_protagonist_read_only", editorDestination: `/api/v1/campaigns/${t.campaignId}/character-profile` });
      } finally { await t.app.close(); }
    });
    it("answers authored-profile on the Starting Character with the fixed code for identity fields and read_only with editorDestination otherwise", async () => {
      const t = await api();
      try {
        const hero = await t.protagonist(), url = `${t.base}/${hero.id}/authored-profile`;
        const fixed = await t.app.inject({ method: "POST", url, payload: { ...await t.lifecycle(hero.id), resetIdentity: true } });
        expect(fixed.statusCode).toBe(422);
        expect(fixed.json().code).toBe("cast_starting_character_fixed");
        expect(fixed.json()).not.toHaveProperty("editorDestination");
        const readOnly = await t.app.inject({ method: "POST", url, payload: { ...await t.lifecycle(hero.id), set: { "story.role": "Captain" } } });
        expect(readOnly.statusCode).toBe(422);
        expect(readOnly.json()).toMatchObject({ code: "cast_protagonist_read_only", editorDestination: `/api/v1/campaigns/${t.campaignId}/character-profile` });
      } finally { await t.app.close(); }
    });
  });

  describe("the combined save", () => {
    /** Opens the Starting Character as its page does, and returns a request that changes nothing yet. */
    async function opened() {
      const f = await fixture();
      await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2)", [f.campaignId, ownerUserId]);
      await pool.query("UPDATE campaigns SET character_profile_revision=1 WHERE id=$1", [f.campaignId]);
      const hero = await f.protagonist();
      const request = async (change: Partial<EditStartingProfile> & { background?: string } = {}): Promise<EditStartingProfile> => {
        const { background, ...rest } = change, detail = await f.repo.detail(f.scope, hero.id), shown = detail.startingProfile!;
        return { expectedCastRevision: detail.revision, expectedBoundary: detail.boundary, idempotencyKey: randomUUID(), expectedProfileRevision: shown.revision,
          name: shown.name, profile: { ...shown.profile, story: { ...shown.profile.story, ...(background === undefined ? {} : { background }) } }, editSource: "manual", ...rest };
      };
      const save = (value: unknown, id = hero.id) => f.repo.editStartingProfile!(f.scope, id, value as EditStartingProfile);
      const stored = async () => (await pool.query(`SELECT c.character_profile,c.character_profile_revision,s.revision,
          (SELECT count(*)::int FROM campaign_cast_events WHERE campaign_id=c.id) AS events, (SELECT count(*)::int FROM campaign_character_profile_edits WHERE campaign_id=c.id) AS edits
        FROM campaigns c JOIN campaign_cast_state s ON s.campaign_id=c.id WHERE c.id=$1`, [f.campaignId])).rows[0];
      return { ...f, hero, request, save, stored };
    }

    it("saves profile and situation together and returns one new revision", async () => {
      const f = await opened(), before = await f.stored();
      const request = await f.request({ background: "A sailor.", situation: [{ action: "set", field: "state.clothing", value: "A wet cloak" }] });
      const result = await f.save(request);
      expect(result).toMatchObject({ revision: before.revision + 2, startingProfile: { revision: 2, name: "Iven", inheritedFromSnapshot: false, profile: { story: { background: "A sailor." } } },
        character: { profile: { "state.clothing": "A wet cloak", "story.background": "A sailor." } } });
      expect(await f.stored()).toMatchObject({ events: before.events + 2, edits: before.edits + 1, revision: result.revision, character_profile_revision: 2 });
      const detail = await f.repo.detail(f.scope, f.hero.id);
      expect(detail).toMatchObject({ revision: result.revision, character: result.character, startingProfile: result.startingProfile });
      // Sending the same request again returns the stored result and writes nothing.
      const after = await f.stored();
      expect(await f.save(request)).toEqual(result);
      expect(await f.stored()).toEqual(after);
      await expect(f.save({ ...request, name: "Other" })).rejects.toMatchObject({ code: "cast_idempotency_conflict" });
    });

    it("writes only the part that changed, and a retry of a profile-only save finds it", async () => {
      const f = await opened(), before = await f.stored();
      const same = await f.save(await f.request());
      expect(same).toMatchObject({ revision: before.revision, startingProfile: { revision: 1 } });
      expect(await f.stored()).toEqual(before);
      const profileOnly = await f.request({ background: "A pilot." }), saved = await f.save(profileOnly);
      expect(await f.stored()).toMatchObject({ events: before.events + 1 });
      expect(await f.save(profileOnly)).toEqual(saved);
      const situation = [{ action: "set" as const, field: "state.location" as const, value: "The harbor" }];
      const placed = await f.save(await f.request({ situation }));
      expect(placed).toMatchObject({ revision: saved.revision + 1, startingProfile: { revision: 2 } });
      expect(await f.save(await f.request({ situation }))).toMatchObject({ revision: placed.revision });
      expect(await f.stored()).toMatchObject({ events: before.events + 2, edits: before.edits + 1 });
    });

    it.each(["edited", "inherited"])("a retry of a situation-only save returns its own result after a later edit of the %s profile", async (kind) => {
      const f = await opened();
      if (kind === "inherited") await pool.query("UPDATE campaigns SET character_profile=NULL,character_profile_revision=0,character_snapshot=$2 WHERE id=$1",
        [f.campaignId, JSON.stringify({ id: "iven", name: "Iven", profile: { story: { background: "From the world." } } })]);
      const placed = await f.request({ situation: [{ action: "set", field: "state.location", value: "The harbor" }] }), saved = await f.save(placed);
      expect(saved.startingProfile).toMatchObject({ revision: kind === "inherited" ? 0 : 1, inheritedFromSnapshot: kind === "inherited" });
      await f.save(await f.request({ background: "Written later." }));
      const after = await f.stored();
      expect(await f.save(placed)).toEqual(saved);
      expect(await f.stored()).toEqual(after);
    });

    it("a stale cast revision, boundary or profile revision saves nothing", async () => {
      const f = await opened(), before = await f.stored();
      const request = await f.request({ background: "Lost.", situation: [{ action: "set", field: "state.clothing", value: "Lost" }] });
      for (const stale of [{ expectedCastRevision: request.expectedCastRevision + 1 }, { expectedProfileRevision: 0 }, { expectedProfileRevision: 9 },
        { expectedBoundary: { turnNumber: 0, timelineRevision: 0 } }, { expectedBoundary: { turnNumber: 1, timelineRevision: 4 } }]) {
        await expect(f.save({ ...request, ...stale }), JSON.stringify(stale)).rejects.toMatchObject({ code: "cast_revision_conflict" });
      }
      // A refused situation value takes the profile part with it.
      await expect(f.save({ ...request, situation: [{ action: "set", field: "state.status", value: "asleep" }] })).rejects.toMatchObject({ code: "cast_invalid_request" });
      await expect(f.save({ ...request, situation: [{ action: "set", field: "story.goals", value: "x".repeat(601) }] })).rejects.toMatchObject({ code: "cast_invalid_request" });
      expect(await f.stored()).toEqual(before);
    });

    it("clears a State Edit and changes the background in one request", async () => {
      const f = await opened();
      await f.save(await f.request({ situation: [{ action: "set", field: "state.clothing", value: "A wet cloak" }] }));
      const result = await f.save(await f.request({ background: "Dry again.", situation: [{ action: "clear", field: "state.clothing" }] }));
      expect(result.character.profile).not.toHaveProperty("state.clothing");
      expect(result.startingProfile.profile.story.background).toBe("Dry again.");
      expect((await f.repo.detail(f.scope, f.hero.id)).overrides).toEqual([]);
    });

    it("refuses a Supporting Character, another owner, a held generation and disabled editing", async () => {
      const f = await opened(), request = await f.request({ background: "No." });
      const other = await f.added(), current = await f.request({ background: "No." }), before = await f.stored();
      await expect(f.save(current, other)).rejects.toMatchObject({ code: "cast_not_starting_character" });
      await expect(f.save(current, randomUUID())).rejects.toMatchObject({ code: "cast_not_found" });
      await expect(f.repo.editStartingProfile!({ ownerUserId: randomUUID(), campaignId: f.campaignId }, f.hero.id, current)).rejects.toMatchObject({ code: "cast_not_found" });
      await expect(createPostgresCampaignCastRepository(pool, {}).editStartingProfile!(f.scope, f.hero.id, current)).rejects.toMatchObject({ code: "cast_editing_disabled" });
      await expect(f.save(request)).rejects.toMatchObject({ code: "cast_revision_conflict" });
      const provider = (await pool.query("INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES($1,$2,'lmstudio','text','http://provider.invalid','m') RETURNING id", [ownerUserId, randomUUID()])).rows[0].id;
      await pool.query("INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status) VALUES($1,$2,$3,$4,2,'Go.','recoverable')", [ownerUserId, f.campaignId, provider, randomUUID()]);
      await expect(f.save(current)).rejects.toMatchObject({ code: "cast_generation_active" });
      expect(await f.stored()).toEqual(before);
    });

    it("the old route and the new route see each other's saves", async () => {
      const f = await opened(), old = createPostgresCharacterProfileRepository(), transactions = createPostgresWorldCampaignTransactionPort(pool);
      await f.save(await f.request({ background: "From the new route." }));
      const read = await transactions.read((transaction) => old.getCampaignCharacterProfile(transaction, f.scope));
      expect(read).toMatchObject({ revision: 2, profile: { story: { background: "From the new route." } } });
      // The body an older client sends.
      const body = campaignCharacterProfileUpdateSchema.parse({ expectedRevision: 2, name: "Iven", profile: { ...read.profile, story: { ...read.profile.story, background: "From the old route." } }, editSource: "manual" });
      const stale = await f.request({ background: "Too late." });
      expect(await transactions.command((transaction) => old.updateCampaignCharacterProfile(transaction, f.scope, body))).toMatchObject({ ok: true, value: { revision: 3 } });
      expect((await f.repo.detail(f.scope, f.hero.id)).startingProfile).toMatchObject({ revision: 3, profile: { story: { background: "From the old route." } } });
      await expect(f.save(stale)).rejects.toMatchObject({ code: "cast_revision_conflict" });
    });

    it("answers over HTTP, with 422 for another character and 404 for another owner", async () => {
      const f = await opened(), app = Fastify(); let owner = ownerUserId;
      await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(f.repo), enabled: true, resolveOwner: async () => ({ ownerUserId: owner }) });
      try {
        const url = (id: string) => `/api/v1/campaigns/${f.campaignId}/cast/${id}/starting-profile`;
        const saved = await app.inject({ method: "PUT", url: url(f.hero.id), payload: await f.request({ background: "Over HTTP." }) });
        expect(saved.statusCode).toBe(200);
        expect(saved.json()).toMatchObject({ startingProfile: { revision: 2, profile: { story: { background: "Over HTTP." } } } });
        const other = await f.added(), request = await f.request({ background: "No." });
        const refused = await app.inject({ method: "PUT", url: url(other), payload: request });
        expect([refused.statusCode, refused.json().code]).toEqual([422, "cast_not_starting_character"]);
        expect((await app.inject({ method: "PUT", url: url(f.hero.id), payload: { ...request, editSource: "ai_organized" } })).statusCode).toBe(422);
        owner = randomUUID();
        expect((await app.inject({ method: "PUT", url: url(f.hero.id), payload: request })).statusCode).toBe(404);
      } finally { await app.close(); }
    });
  });
});
