import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderRole } from "../../packages/application/src/providers/index.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresProviderRepositories } from "../../packages/database/src/provider-repository.js";
import { createApiCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { createApiProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { castFleshOutFixture, fleshOutAnswer } from "../helpers/cast-flesh-out-fixture.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Flesh out, asked for by the player", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  afterAll(async () => { await pool?.end(); });

  it("proposes story and suggested values, writes nothing, and never sends game data", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.add(), mention = await f.mention(id, "Mara has blue eyes."), before = await f.events();
      f.execute.mockResolvedValue(fleshOutAnswer([{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [mention.eventId] }, { path: "story.role", value: "Ferry keeper", evidenceIds: [] }]));
      const reply = await f.preview(id, { direction: "Someone steady" });
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toMatchObject({ boundary: f.boundary, profileRevision: null, proposals: [{ path: "appearance.eyes", tag: "story", evidence: [{ turnNumber: 1 }] }, { path: "story.role", value: "Ferry keeper", tag: "suggested", evidence: [] }] });
      const sent = f.execute.mock.calls[0]![0], input = JSON.parse(sent.input);
      expect(input).toMatchObject({ direction: "Someone steady", world: { premise: "A drowned coast.", tone: "Quiet", genre: "Mystery" }, latestScene: f.narration, you: { world: "Iven", latestScene: "Iven" } });
      // The character who led the latest turn is "you" in its scene, and never in the world.
      await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnId, id]); f.execute.mockClear(); await f.preview(id);
      expect(JSON.parse(f.execute.mock.calls[0]![0].input).you).toEqual({ world: "Iven", latestScene: "Mara" });
      expect(JSON.stringify(sent)).not.toMatch(/STAT-CANARY|\b41\b/);
      expect(await f.events()).toBe(before);
    } finally { await f.app.close(); }
  });

  it("stores an accepted suggestion as a user edit, and not as something the story said", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.add(), detail = await f.detail(id);
      const saved = await f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: detail.character.revision, setOverrides: { "story.role": "Ferry keeper" } } });
      expect(saved.statusCode).toBe(200);
      expect(await f.detail(id)).toMatchObject({ observations: [], overrides: [{ field: "story.role", value: "Ferry keeper" }] });
    } finally { await f.app.close(); }
  });

  it("saves the Starting Character through its profile, and checks the quote of a story value", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const starting = (await f.people()).find(person => person.origin.kind === "protagonist")!;
      const narration = "Iven has green eyes and a scar."; await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnId, narration]);
      const { sha256 } = await import("../../packages/domain/src/text.js");
      const mention = await f.repository.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [{ kind: "mention", characterId: starting.id, evidence: { ...f.evidence, sourceHash: sha256(narration), quote: "Iven" } }] });
      f.execute.mockResolvedValue(fleshOutAnswer([{ path: "appearance.eyes", value: "green eyes", evidenceIds: [mention.eventId] }, { path: "story.role", value: "Guard", evidenceIds: [] }, { path: "story.background", value: "Raised at sea.", evidenceIds: [] }]));
      const proposal = (await f.preview(starting.id)).json();
      expect(proposal.proposals.map((item: { path: string; tag: string }) => [item.path, item.tag])).toEqual([["appearance.eyes", "story"], ["story.background", "suggested"]]);
      expect(proposal.omitted).toEqual(expect.arrayContaining([{ path: "story.role", reason: "unavailable" }, { path: "story.personality", reason: "not_proposed" }]));
      const view = (await f.detail(starting.id)).startingProfile, save = async (evidence: unknown, eyes: string) => {
        const { expectedCastRevision, expectedBoundary, idempotencyKey } = await f.write();
        return f.app.inject({ method: "PUT", url: `${f.base}/${starting.id}/starting-profile`, payload: { expectedCastRevision, expectedBoundary, idempotencyKey, expectedProfileRevision: view.revision, name: view.name, editSource: "manual",
          profile: { ...view.profile, story: { ...view.profile.story, background: "Raised at sea." }, appearance: { ...view.profile.appearance, eyes } }, draftEvidenceFences: [{ path: "appearance.eyes", value: "green eyes", evidence }] } });
      };
      const [story] = proposal.proposals;
      expect((await save([{ ...story.evidence[0], quote: "Iven has green eyes." }], "green eyes")).json()).toMatchObject({ code: "cast_draft_evidence_changed" });
      expect((await save(story.evidence, "grey eyes")).statusCode).toBe(409);
      const saved = await save(story.evidence, "green eyes"); expect(saved.statusCode).toBe(200);
      expect(saved.json().startingProfile.profile).toMatchObject({ appearance: { eyes: "green eyes" }, story: { role: "Scout", background: "Raised at sea." } });
    } finally { await f.app.close(); }
  });

  it("refuses a stale preview, and one made while a turn is generated", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.add();
      f.execute.mockImplementation(async () => { await f.repository.create(f.scope, { ...await f.write(), name: "Newcomer", aliases: [], profile: {} }); return fleshOutAnswer([{ path: "story.role", value: "Guard", evidenceIds: [] }]); });
      const raced = await f.preview(id); expect(raced.statusCode).toBe(409); expect(raced.json().code).toBe("cast_draft_evidence_changed");
      expect((await f.preview(id, { expectedCastRevision: 0 })).json().code).toBe("cast_revision_conflict");
    } finally { await f.app.close(); }
  });

  it("gives a world character every blank field of its profile", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.addFromWorld();
      f.execute.mockResolvedValue(fleshOutAnswer([{ path: "appearance.distinguishingFeatures", value: "A burn; a limp", evidenceIds: [] }, { path: "story.role", value: "Guard", evidenceIds: [] }, { path: "story.goals", value: "Escape", evidenceIds: [] }]));
      const { proposals } = (await f.preview(id)).json(); expect(proposals).toEqual([{ path: "appearance.distinguishingFeatures", value: ["A burn", "a limp"], tag: "suggested", evidence: [] }, { path: "story.goals", value: "Escape", tag: "suggested", evidence: [] }]);
      const detail = await f.detail(id), saved = await f.app.inject({ method: "POST", url: `${f.base}/${id}/authored-profile`, payload: { ...await f.write(), expectedCharacterRevision: detail.character.revision, set: { "appearance.distinguishingFeatures": proposals[0].value }, setOverrides: { "story.goals": "Escape" } } });
      expect(saved.statusCode).toBe(200); expect(saved.json().character.profile["story.goals"]).toBe("Escape"); expect(saved.json().character.campaignProfile.appearance.distinguishingFeatures).toEqual(["A burn", "a limp"]);
    } finally { await f.app.close(); }
  });

  it("fills every blank field of an added character, and has nothing left to ask for once they are saved", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.add(); await f.preview(id);
      const paths: string[] = JSON.parse(f.execute.mock.calls[0]![0].input).eligiblePaths; expect(paths).toEqual(expect.arrayContaining(["story.personality", "appearance.hair", "state.clothing", "story.goals"]));
      f.execute.mockClear(); f.execute.mockResolvedValue(fleshOutAnswer(paths.map(path => ({ path, value: path === "identity.pronouns" ? "she/her" : "Plain", evidenceIds: ["latestScene"] }))));
      const answer = (await f.preview(id)).json(); expect(answer.proposals.map((item: { path: string }) => item.path)).toEqual(paths); expect(answer.omitted).toEqual([]); expect(f.execute).toHaveBeenCalledTimes(1);
      const saved = await f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision,
        setOverrides: Object.fromEntries(answer.proposals.map((item: { path: string; value: string }) => [item.path, item.value])) } });
      expect(saved.statusCode, saved.body).toBe(200); expect(Object.keys(saved.json().character.profile).sort()).toEqual([...paths].sort());
      expect((await f.preview(id)).json()).toMatchObject({ proposals: [], omitted: [] }); expect(f.execute).toHaveBeenCalledTimes(1);
    } finally { await f.app.close(); }
  });

  /** The real provider composition in front of models that answer by name. `failing` holds the ones that are down. */
  async function realModels() {
    const f = await castFleshOutFixture(pool, ownerUserId), created: string[] = [], sent: string[] = [], failing = new Set<string>();
    const answer = JSON.stringify({ proposals: [{ path: "story.role", value: "Ferry keeper", evidenceIds: [] }] });
    const transport = { validateSdkEndpoint: async () => undefined, close: async () => undefined, async fetch(_profile: unknown, _operation: unknown, url: string, init?: { body?: unknown }) {
      const slug = /\/presets\/([a-z-]+)$/u.exec(url)?.[1];
      if (slug) return Response.json({ data: { slug, name: slug, status: "active", designated_version: { id: `${slug}-v1`, version: 1, system_prompt: "Fixture preset.", config: { model: `vendor/${slug}` } } } });
      if (!url.endsWith("/chat/completions")) return Response.json({ data: ["story-work", "auxiliary-work", "campaign-work", "tracking-work"].map(name => ({ id: `vendor/${name}`, name, context_length: 32_768, top_provider: { context_length: 32_768, max_completion_tokens: 4096 } })) });
      const model = (JSON.parse(String(init?.body)) as { model: string }).model; sent.push(model);
      if (failing.has(model)) return Response.json({ error: { message: "Private text" } }, { status: 500 });
      return Response.json({ id: randomUUID(), model, choices: [{ message: { content: answer }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: model === "vendor/story-work" ? 0.02 : 0.001 } });
    } };
    const profile = async (providerRole: ProviderRole, slug: string, isDefault = false) => {
      const id = (await createPostgresProviderRepositories(pool as never).profiles.createProfile({ ownerUserId, name: `${slug} ${randomUUID()}`, providerType: "openrouter", providerRole, baseUrl: "https://models.fixture.invalid/v1", defaultModel: `@preset/${slug}`,
        textSelection: { kind: "openrouter_preset", slug }, contextWindowTokens: 32_768, maxOutputTokens: 4096, temperature: 0.4, requestTimeoutMs: 60_000, configuration: {} as never, enabled: true, isDefault })).id;
      created.push(id); return id;
    };
    const composition = createApiProviderApplicationComposition(pool, { credentialSecret: "fixture-credential-secret-32-bytes", transport: transport as never, nativeTextExecutionPlanAdmission: true, castDiscoveryEnabled: true });
    const application = createApiCampaignCastApplication(pool, { castEditingEnabled: true, castPresetsEnabled: true, castLifecycleEnabled: true, castDiscoveryEnabled: true } as never, composition.generation);
    const storyId = await profile("text", "story-work"), id = await f.add();
    await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [f.campaignId, storyId]);
    return { f, composition, profile, storyId, failing,
      async ask() { sent.length = 0; expect((await application.fleshOutPreview!(f.scope, id, await f.fences() as never)).proposals).toMatchObject([{ path: "story.role", value: "Ferry keeper" }]); return [...sent]; },
      async close() {
        await f.app.close(); await pool.query("DELETE FROM campaigns WHERE id=$1", [f.campaignId]);
        await pool.query("DELETE FROM provider_profiles WHERE id=ANY($1::uuid[])", [created]);
      } };
  }

  it("charges the campaign for the model that was asked: the Auxiliary model, and the story model when that failed", async () => {
    const { f, profile, storyId, failing, ask, close } = await realModels();
    try {
      const auxiliaryId = await profile("auxiliary", "auxiliary-work");
      const charged = async () => (await pool.query("SELECT provider_profile_id AS profile,resolved_model AS model,category,operation,count(*)::int AS calls,sum(amount)::float AS amount FROM provider_cost_events WHERE campaign_id=$1 GROUP BY 1,2,3,4 ORDER BY amount", [f.campaignId])).rows;
      // The answer leaves fields out, so each model that answers is asked for the rest as well.
      const charge = (profileId: string, model: string, calls: number, amount: number) => ({ profile: profileId, model, category: "story", operation: "cast_flesh_out", calls, amount });
      const byAuxiliary = charge(auxiliaryId, "vendor/auxiliary-work", 2, 0.002);
      expect(await ask()).toEqual(["vendor/auxiliary-work", "vendor/auxiliary-work"]); expect(await charged()).toEqual([byAuxiliary]);
      failing.add("vendor/auxiliary-work");
      const models = await ask();
      expect(models[0]).toBe("vendor/auxiliary-work"); expect(models.slice(-2)).toEqual(["vendor/story-work", "vendor/story-work"]); expect(models.filter(model => model === "vendor/story-work")).toHaveLength(2);
      expect(await charged()).toEqual([byAuxiliary, charge(storyId, "vendor/story-work", 2, 0.04)]);
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [auxiliaryId]);
      expect(await ask()).toEqual(["vendor/story-work", "vendor/story-work"]); expect(await charged()).toEqual([byAuxiliary, charge(storyId, "vendor/story-work", 4, 0.08)]);
    } finally { await close(); }
  });

  it("asks the Auxiliary model that the campaign chose, and never the default one in its place", async () => {
    const { f, composition, profile, failing, ask, close } = await realModels();
    try {
      await profile("auxiliary", "auxiliary-work", true);
      const namedId = await profile("auxiliary", "campaign-work"), trackingId = await profile("text", "tracking-work");
      const choose = (choice: string) => pool.query("UPDATE campaigns SET auxiliary_model_choice=$2,auxiliary_provider_profile_id=$3 WHERE id=$1", [f.campaignId, choice === namedId ? "profile" : choice, choice === namedId ? choice : null]);
      const asked = async () => [...new Set(await ask())];
      const enable = (enabled: boolean) => pool.query("UPDATE provider_profiles SET enabled=$2 WHERE id=$1", [namedId, enabled]);
      expect(await asked()).toEqual(["vendor/auxiliary-work"]);
      await choose(namedId); expect(await asked()).toEqual(["vendor/campaign-work"]);
      await choose("story"); expect(await asked()).toEqual(["vendor/story-work"]);
      // The Tracking provider is the more specific choice for its own work, whatever the campaign chose here.
      await pool.query("UPDATE campaigns SET character_tracking_provider_profile_id=$2 WHERE id=$1", [f.campaignId, trackingId]);
      const tracking = async () => (await composition.generation.resolveCastTrackingExecution!({ ownerUserId, campaignId: f.campaignId }))?.id;
      expect(await tracking()).toBe(trackingId); expect(await asked()).toEqual(["vendor/story-work"]);
      await choose(namedId); expect(await tracking()).toBe(trackingId); expect(await asked()).toEqual(["vendor/campaign-work"]);

      failing.add("vendor/campaign-work"); expect(await asked()).toEqual(["vendor/campaign-work", "vendor/story-work"]);
      await enable(false); expect(await asked()).toEqual(["vendor/story-work"]);
      failing.clear(); await enable(true); expect(await asked()).toEqual(["vendor/campaign-work"]);
      await composition.application.deleteProfile({ ownerUserId, providerProfileId: namedId }); expect(await asked()).toEqual(["vendor/story-work"]);
      await choose("default"); expect(await asked()).toEqual(["vendor/auxiliary-work"]);
      // Work on a world names no campaign.
      expect((await composition.worldGeneration.resolveAuxiliaryText({ ownerUserId })).auxiliary).toMatchObject({ source: "default_auxiliary" });
    } finally { await close(); }
  });
  it("still answers an older client, with story values only", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.add(), mention = await f.mention(id, "Mara has blue eyes."), detail = await f.detail(id);
      f.execute.mockResolvedValue(fleshOutAnswer([{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [mention.eventId] }, { path: "story.role", value: "Keeper", evidenceIds: [] }]));
      const reply = await f.app.inject({ method: "POST", url: `${f.base}/${id}/draft-preview`, payload: { ...await f.fences(), expectedCharacterRevision: detail.character.revision } });
      expect(reply.statusCode).toBe(200); expect(reply.json().proposals).toMatchObject([{ path: "appearance.eyes", evidenceIds: [mention.eventId], draftEvidenceFence: { path: "appearance.eyes" } }]);
    } finally { await f.app.close(); }
  });

  it("answers another owner with 404 and no provider call", async () => {
    const f = await castFleshOutFixture(pool, ownerUserId);
    try {
      const id = await f.add(), fences = await f.fences(); f.signInAs(randomUUID());
      expect((await f.app.inject({ method: "POST", url: `${f.base}/${id}/flesh-out-preview`, payload: fences })).statusCode).toBe(404); expect(f.execute).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });
});
