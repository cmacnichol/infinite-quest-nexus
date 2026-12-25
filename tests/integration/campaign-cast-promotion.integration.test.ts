import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCampaignCastApplication } from "../../packages/application/src/campaign-cast/use-cases.js";
import type { CastPromotionPreview } from "../../packages/contracts/src/campaign-cast-promotion.js";
import { castOverrideProfileSchema, castTrackedFieldSchema } from "../../packages/contracts/src/campaign-cast.js";
import { worldContentSchema } from "../../packages/contracts/src/world-library.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { completeProfile } from "../helpers/complete-profile.js";
import { publishWorld, updateWorldDraft } from "../helpers/memory-aware-services.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Add to world draft", () => {
  let pool: DatabasePool, ownerUserId: string, api: FastifyInstance, repository: ReturnType<typeof createPostgresCampaignCastRepository>;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    api = Fastify();
    repository = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    await api.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(repository), enabled: true, lifecycleEnabled: true, presetsEnabled: true, resolveOwner: async () => ({ ownerUserId }) });
  }, 60_000);
  afterAll(async () => { await api?.close(); await pool?.end(); });

  /** A campaign, and the draft of its world. Every request goes through the API, as from the character screen. */
  async function fixture(roster: Record<string, unknown>[] = [], draftRoster: Record<string, unknown>[] = roster) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), content = { world: { title: "Harbor" } };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Harbor')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [versionId, worldId, ownerUserId, JSON.stringify({ ...content, playableCharacters: roster })]);
    await pool.query("INSERT INTO world_drafts(world_id,owner_user_id,revision,content) VALUES($1,$2,1,$3)", [worldId, ownerUserId, JSON.stringify({ ...content, playableCharacters: draftRoster })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Harbor nights',1)", [campaignId, ownerUserId, versionId]);
    await storeStartingProfile(pool, campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    const turnId = randomUUID(), narration = "Corin waits at the harbor.";
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
    const base = `/api/v1/campaigns/${campaignId}/cast`;
    async function send(method: "GET" | "POST" | "PATCH", path: string, payload?: Record<string, unknown>) {
      const response = await api.inject({ method, url: base + path, ...(payload ? { payload } : {}) });
      return { status: response.statusCode, body: response.json() };
    }
    async function ok(method: "GET" | "POST" | "PATCH", path: string, payload?: Record<string, unknown>) {
      const { status, body } = await send(method, path, payload);
      expect(body).not.toHaveProperty("error"); expect(status).toBeLessThan(300);
      return body;
    }
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const create = async (name: string, profile: Record<string, string> = {}, aliases: string[] = []): Promise<string> => {
      const { revision } = await ok("GET", "");
      return (await ok("POST", "", { expectedCastRevision: revision, expectedBoundary: boundary, idempotencyKey: randomUUID(), name, aliases, profile })).character.id;
    };
    /** A character that the story brought in, with one fact for each value. */
    const discover = async (name: string, facts: readonly (readonly [string, string])[]): Promise<string> => {
      const scope = { ownerUserId, campaignId }, evidence = { kind: "turn" as const, turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration };
      const id = (await repository.applyBatch(scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "create", name, aliases: [], origin: { kind: "discovered" }, evidence }] })).characterIds[0]!;
      await repository.applyBatch(scope, { boundary, idempotencyKey: randomUUID(), commands: facts.map(([field, value]) => ({ kind: "observe" as const, characterId: id, field: field as never, value, mode: "fact" as const, speakerCharacterId: null, supersedesObservationId: null, evidence })) });
      return id;
    };
    /** A character of the world's roster, taken into the campaign. */
    const join = async (characterId: string): Promise<string> => {
      const shown = await ok("GET", `/from-world-preview?characterId=${characterId}`);
      return (await ok("POST", "/from-world", { characterId, expectedWorldVersionId: versionId, previewFingerprint: shown.previewFingerprint, expectedCastRevision: shown.castRevision, expectedBoundary: shown.boundary, idempotencyKey: randomUUID() })).character.id;
    };
    const preview = async (id: string): Promise<CastPromotionPreview> => ok("GET", `/${id}/promotion-preview?worldId=${worldId}`);
    const promote = (id: string, shown: CastPromotionPreview, selections: { destinationPath: string; sourcePath: string }[], targetCharacterId?: string) => send("POST", `/${id}/promote`, {
      worldId, expectedDraftRevision: shown.draftRevision, expectedCastRevision: shown.castRevision, expectedCharacterRevision: shown.characterRevision, expectedBoundary: shown.boundary,
      mode: targetCharacterId ? "replace" : "add", ...(targetCharacterId ? { targetCharacterId } : {}), selections, idempotencyKey: randomUUID() });
    const draft = async () => worldContentSchema.parse((await pool.query("SELECT content FROM world_drafts WHERE world_id=$1", [worldId])).rows[0]!.content);
    return { worldId, campaignId, create, discover, join, preview, promote, draft };
  }
  /** What the dialog sends when the player changes nothing in it. */
  const defaults = (shown: CastPromotionPreview, replace = false) => shown.destinations.filter(item => !replace && item.requiredOnAdd || item.tickedByDefault && !(replace && item.path === "name"))
    .map(item => ({ destinationPath: item.path, sourcePath: item.candidates.find(candidate => !candidate.unselectableReason)!.sourcePath }));
  const valueAt = (character: { profile?: unknown } & Record<string, unknown>, path: string) => path === "name" ? character.name
    : path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], character.profile);

  /** A value in every field that a campaign character without a world profile can hold. */
  const filled = castOverrideProfileSchema.parse(Object.fromEntries(castTrackedFieldSchema.options.filter(path => path !== "appearance.description")
    .map(path => [path, path === "state.status" ? "alive" : path === "appearance.distinguishingFeatures" ? "A scar on the chin; An anchor tattoo" : `Text for ${path}`])));

  const facts = Object.entries(filled) as [string, string][];
  const supporting = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, campaignUse: "supporting", characterText: "", profile: completeProfile({ identity: { aliases: ["The Lamplighter"] }, unclassifiedNotes: "Keeps a lantern." }), ...extra });
  const chosenValue = (shown: CastPromotionPreview, { destinationPath, sourcePath }: { destinationPath: string; sourcePath: string }) =>
    shown.destinations.find(item => item.path === destinationPath)!.candidates.find(item => item.sourcePath === sourcePath)!.value;

  it("adds a completely filled campaign character with the default choices", async () => {
    const f = await fixture(), id = await f.create("Sera", filled as Record<string, string>, ["The Lamplighter"]);
    const shown = await f.preview(id), selections = defaults(shown);
    // Goals change during a campaign, so they are offered but not ticked.
    expect(shown.destinations.filter(item => !item.tickedByDefault).map(item => item.path)).toEqual(["story.goals"]);
    const saved = await f.promote(id, shown, selections);
    expect(saved).toMatchObject({ status: 200, body: { draftRevision: 2 } });
    const [character] = (await f.draft()).playableCharacters;
    expect(character).toMatchObject({ id: saved.body.characterId, name: "Sera", campaignUse: "supporting", source: { type: "campaign-promotion" } });
    expect(character!.profile!.appearance.distinguishingFeatures).toEqual(["A scar on the chin", "An anchor tattoo"]);
    for (const selection of selections) expect(valueAt(character!, selection.destinationPath), selection.destinationPath).toEqual(chosenValue(shown, selection));
  });

  it("replaces a matching world character with the default choices, and keeps its name and mechanics", async () => {
    const f = await fixture([], [{ id: "hero", name: "Hero", characterText: "" }, supporting("sera", "sera", { campaignUse: "both", rpgStats: [{ name: "Grit", value: 3 }] })]);
    const id = await f.create("Sera", filled as Record<string, string>), shown = await f.preview(id), selections = defaults(shown, true);
    expect(shown.matches).toEqual([{ characterId: "sera", name: "sera" }]);
    expect(await f.promote(id, shown, selections, "sera")).toMatchObject({ status: 200, body: { characterId: "sera" } });
    const [hero, character] = (await f.draft()).playableCharacters;
    expect(hero).toMatchObject({ id: "hero", name: "Hero" });
    expect(character).toMatchObject({ id: "sera", name: "sera", campaignUse: "both", rpgStats: [{ name: "Grit", value: 3 }], profile: { identity: { aliases: ["The Lamplighter"] }, unclassifiedNotes: "Keeps a lantern." } });
    for (const selection of selections) expect(valueAt(character!, selection.destinationPath), selection.destinationPath).toEqual(chosenValue(shown, selection));
  });

  // Whatever the preview offers, the save has to take, as it was shown. A field with two sources needs a second save.
  it.each(["added", "discovered", "from the world", "from the world and corrected"] as const)("saves every value that it offers for a character that was %s", async kind => {
    const f = await fixture([supporting("sera", "Sera")]);
    const id = kind === "added" ? await f.create("Sera", { ...filled, "appearance.description": "A blue coat" } as Record<string, string>, ["The Lamplighter"])
      : kind === "discovered" ? await f.discover("Sera", facts) : await f.join("sera");
    if (kind === "from the world and corrected") {
      const scope = { ownerUserId, campaignId: f.campaignId }, { character, revision, boundary } = await repository.detail(scope, id);
      await repository.editAuthoredProfile!(scope, id, { expectedCastRevision: revision, expectedCharacterRevision: character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID(),
        set: { "appearance.distinguishingFeatures": ["A burn on the left hand"], "appearance.otherVisualDetails": "Always carries keys", "story.role": "Harbor master" },
        setOverrides: { "appearance.description": "A blue coat", "story.goals": "Keep the light burning" } });
    }
    const { destinations } = await f.preview(id), most = Math.max(...destinations.map(item => item.candidates.length));
    expect(destinations.map(item => item.path)).toEqual(expect.arrayContaining(["name", "story.role", "story.goals", "appearance.distinguishingFeatures"]));
    expect(destinations.flatMap(item => item.candidates).filter(item => item.unselectableReason)).toEqual([]);
    expect(most).toBe(kind === "added" || kind === "from the world and corrected" ? 2 : 1);
    for (let source = 0; source < most; source++) {
      const shown = await f.preview(id), selections = shown.destinations.flatMap(item => item.candidates.slice(source, source + 1).map(candidate => ({ destinationPath: item.path, sourcePath: candidate.sourcePath })));
      const saved = await f.promote(id, shown, selections, "sera");
      expect(saved, JSON.stringify(saved.body)).toMatchObject({ status: 200 });
      const [character] = (await f.draft()).playableCharacters;
      for (const selection of selections) expect(valueAt(character!, selection.destinationPath), JSON.stringify(selection)).toEqual(chosenValue(shown, selection));
    }
  });

  it("shows a value that a world character cannot hold before the save, and names the field when it is sent anyway", async () => {
    // One text of 60 short features: the cast holds it, the list of a world character ends at 50.
    const features = Array.from({ length: 60 }, (_, index) => `Mark ${"abcdefghij"[index % 10]}${"abcdefghij"[Math.floor(index / 10)]}`);
    const f = await fixture(), id = await f.create("Sera", { ...filled, "appearance.distinguishingFeatures": features.join("; ") } as Record<string, string>);
    const shown = await f.preview(id), field = shown.destinations.find(item => item.path === "appearance.distinguishingFeatures")!;
    expect(field).toMatchObject({ tickedByDefault: false, candidates: [{ value: features, unselectableReason: "world_limit" }] });
    const forced = await f.promote(id, shown, [...defaults(shown), { destinationPath: field.path, sourcePath: field.candidates[0]!.sourcePath }]);
    expect(forced).toMatchObject({ status: 422, body: { code: "cast_invalid_request", details: { fields: [{ path: "appearance.distinguishingFeatures", code: "world_limit" }] } } });
    expect((await f.draft()).playableCharacters).toEqual([]);
    expect(await f.promote(id, shown, defaults(shown))).toMatchObject({ status: 200 });
    expect((await f.draft()).playableCharacters[0]).toMatchObject({ name: "Sera", profile: { appearance: { distinguishingFeatures: [], hair: "Text for appearance.hair" } } });
  });

  it("leaves a draft that the world editor can save and publish with the character in it", async () => {
    const f = await fixture([{ id: "hero", name: "Hero", characterText: "Keeps the harbor light." }]), id = await f.create("Sera", filled as Record<string, string>), shown = await f.preview(id);
    const { body } = await f.promote(id, shown, defaults(shown));
    const added = (await f.draft()).playableCharacters.find(item => item.id === body.characterId);
    const saved = await updateWorldDraft(pool, f.worldId, { expectedRevision: body.draftRevision, title: "Harbor", content: await f.draft() } as never);
    expect((await f.draft()).playableCharacters.find(item => item.id === body.characterId)).toEqual(added);
    const { worldVersionId } = await publishWorld(pool, f.worldId, { expectedRevision: saved.revision, releaseNotes: "" } as never);
    const version = worldContentSchema.parse((await pool.query("SELECT content FROM world_versions WHERE id=$1", [worldVersionId])).rows[0]!.content);
    expect(version.playableCharacters.find(item => item.id === body.characterId)).toEqual(added);
  });
});
