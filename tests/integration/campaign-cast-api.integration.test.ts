import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import { castCitationRanges } from "../../packages/domain/src/campaign-cast-attachments.js";
import { playableCharacterSchema } from "../../packages/contracts/src/world-library.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withTransaction, createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { applyCastBatchWithClient, captureCastGenerationSnapshotWithClient, createPostgresCampaignCastRepository, seedCampaignCastWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { createCampaignCastApplication } from "../../packages/application/src/campaign-cast/use-cases.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { buildServer } from "../../services/api/src/server.js";
import { loadRuntimeConfig } from "../../packages/database/src/config.js";
import { inertStorageServerOptions } from "../helpers/build-server-options.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { branchCampaign, updateCampaign } from "../helpers/memory-aware-services.js";
import { applyCastBoundaryChange } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { exportCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { createApiCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { memoryGeneration } from "../helpers/memory-applications.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("campaign cast editing API", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  it("hides removed characters from the roster and narrator until explicitly restored", async () => {
    const { app, campaignId, base, write } = await fixture(true, false, true);
    const created = await app.inject({ method: "POST", url: base, payload: { ...write, name: "Keela", aliases: [], profile: {} } });
    expect(created.statusCode).toBe(201);
    const initial = created.json(), id = initial.character.id, scope = { ownerUserId, campaignId };
    const command = (revision: number, characterRevision: number) => ({ expectedCastRevision: revision, expectedCharacterRevision: characterRevision,
      expectedBoundary: write.expectedBoundary, idempotencyKey: randomUUID() });
    const remove = command(initial.revision, initial.character.revision);
    const request = () => app.inject({ method: "POST", url: base + "/" + id + "/remove", payload: remove });
    const result = await request(); expect(result.statusCode).toBe(200); expect(result.json().character.removed).toBe(true);
    expect((await request()).json()).toEqual(result.json());
    expect((await app.inject({ url: base })).json().characters.map((row: {id:string}) => row.id)).not.toContain(id);
    expect((await app.inject({ url: base + "?filter=removed" })).json().characters.map((row: {id:string}) => row.id)).toEqual([id]);
    const capture = async () => withTransaction(pool, client => captureCastGenerationSnapshotWithClient(client, scope, { discoveryEnabled: false, version: "cast-context-v2" }));
    expect(JSON.stringify((await capture()).snapshot)).not.toContain("Keela");
    const restored = await app.inject({ method: "POST", url: base + "/" + id + "/restore", payload: command(result.json().revision,result.json().character.revision) });
    expect(restored.statusCode).toBe(200); expect(restored.json().character.removed).toBeFalsy(); expect(JSON.stringify((await capture()).snapshot)).toContain("Keela");
    const main = (await app.inject({ url: base })).json().characters.find((row: {origin:{kind:string}}) => row.origin.kind === "protagonist");
    const rejected = await app.inject({ method: "POST", url: base + "/" + main.id + "/remove", payload: command(restored.json().revision,main.revision) });
    expect(rejected.statusCode).toBe(422); expect(rejected.json().code).toBe("cast_starting_character_fixed");
    expect(rejected.json()).not.toHaveProperty("editorDestination"); await app.close();
  });
  it("keeps lifecycle writers gated independently of cast editing and presets", async () => {
    const { app, base, write } = await fixture(true, true);
    const response = await app.inject({ method:"POST", url: base + "/" + randomUUID() + "/remove", payload: {...write,expectedCharacterRevision:0} });
    expect(response.statusCode).toBe(503); expect(response.json().code).toBe("cast_lifecycle_disabled"); await app.close();
  });
  it("keeps removed characters readable while lifecycle writers are disabled after rollback", async () => {
    const { app, base, campaignId, write } = await fixture(true, false, true);
    const created = (await app.inject({ method: "POST", url: base, payload: { ...write, name: "Rollback companion", aliases: [], profile: {} } })).json();
    const id = created.character.id;
    const removed = (await app.inject({ method: "POST", url: `${base}/${id}/remove`, payload: { ...write, expectedCastRevision: created.revision,
      expectedCharacterRevision: created.character.revision, idempotencyKey: randomUUID() } })).json();
    await app.close();
    const rollback = Fastify(), repository = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: false });
    await rollback.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(repository), enabled: true, lifecycleEnabled: false, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const roster = await rollback.inject({ url: `${base}?filter=removed` });
      expect(roster.statusCode).toBe(200);
      expect(roster.json()).toMatchObject({ capabilities: { castEditing: true, castLifecycle: false }, characters: [{ id, removed: true }] });
      const detail = await rollback.inject({ url: `${base}/${id}` });
      expect(detail.json()).toMatchObject({ character: { id, removed: true }, capabilities: { castEditing: true, castLifecycle: false } });
      for (const operation of ["restore", "remove", "merge", "unmerge", "promote"]) {
        const response = await rollback.inject({ method: "POST", url: `${base}/${id}/${operation}`, payload: {} });
        expect(response.statusCode).toBe(503); expect(response.json().code).toBe("cast_lifecycle_disabled");
      }
      for (const operation of ["merge-preview", "unmerge-preview", "promotion-preview"]) {
        const response = await rollback.inject({ url: `${base}/${id}/${operation}` });
        expect(response.statusCode).toBe(503); expect(response.json().code).toBe("cast_lifecycle_disabled");
      }
      expect((await rollback.inject({ url: `${base}/${id}` })).json().revision).toBe(removed.revision);
      expect((await repository.current({ ownerUserId, campaignId })).characters.find(item => item.id === id)?.removed).toBe(true);
    } finally { await rollback.close(); }
  });
  async function fixture(enabled = true, presets = false, lifecycle = false) {
    const world = randomUUID(), version = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Cast API')", [world, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [version, world, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title) VALUES($1,$2,$3,'Cast API')", [campaignId, ownerUserId, version]);
    const app = Fastify();
    const application = createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: enabled, castPresetsEnabled: presets, lifecycleEnabled: lifecycle }));
    await app.register(registerCampaignCastRoutes, { application, enabled, presetsEnabled: presets, lifecycleEnabled: lifecycle, resolveOwner: async () => ({ ownerUserId }) });
    const base = `/api/v1/campaigns/${campaignId}/cast`;
    const write = { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 }, idempotencyKey: randomUUID() };
    return { app, base, campaignId, version, write };
  }
  it("scopes, fences, replays and restores review decisions through the public API", async () => {
    const { app, base, campaignId } = await fixture();
    try {
      const turnId = randomUUID(), id = randomUUID(), narration = "Mara has blue eyes.";
      await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [campaignId]);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
      const source = buildCastDiscoverySource({ scope: { ownerUserId, campaignId }, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration });
      const proposal = { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: narration }], observations: [{ field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: narration }] };
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'mara',$4,$5,'identity_needs_review')", [id, ownerUserId, campaignId, JSON.stringify(source), JSON.stringify(proposal)]);
      const list = (await app.inject({ url: `${base}/candidates?view=review` })).json();
      const payload = { action: "dismiss_identity", expectedCastRevision: list.revision, expectedBoundary: list.boundary, expectedReviewRevision: 0, sourceHash: source.sourceHash, idempotencyKey: randomUUID() };
      const url = `${base}/candidates/${id}/review-decisions`;
      const first = await app.inject({ method: "POST", url, payload });
      expect(first.statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url, payload })).json()).toEqual(first.json());
      expect((await app.inject({ method: "POST", url, payload: { ...payload, action: "dismiss_detail", observationIndex: 0 } })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url, payload: { ...payload, idempotencyKey: randomUUID() } })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: `/api/v1/campaigns/${randomUUID()}/cast/candidates/${id}/review-decisions`, payload })).statusCode).toBe(404);
      const page = await app.inject({ url: `${base}/review-decisions?view=dismissed&limit=1` });
      expect(page.statusCode).toBe(200); expect(page.json().decisions[0].decisionId).toBe(first.json().decisionId);
      const readOnly = Fastify();
      await readOnly.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: false })), enabled: false, resolveOwner: async () => ({ ownerUserId }) });
      try {
        expect((await readOnly.inject({ url: `${base}/review-decisions?view=dismissed` })).json().decisions).toHaveLength(1);
        expect((await readOnly.inject({ method: "POST", url, payload })).statusCode).toBe(503);
        expect((await readOnly.inject({ url: base })).json().capabilities).toMatchObject({ castReviewDecisions: false, castReviewDecisionReadVersion: 1 });
      } finally { await readOnly.close(); }
      expect((await app.inject({ url: `${base}/review-decisions?view=dismissed&limit=51` })).statusCode).toBe(422);
      const restored = await app.inject({ method: "POST", url, payload: { ...payload, action: "restore", decisionId: first.json().decisionId, expectedReviewRevision: 1, idempotencyKey: randomUUID() } });
      expect(restored.statusCode).toBe(200);
      expect((await app.inject({ url: `${base}/review-decisions?view=dismissed` })).json().decisions).toEqual([]);
      expect((await app.inject({ url: base })).json().capabilities).toMatchObject({ castReviewDecisions: true, castObservationDecisions: true, castReviewDecisionReadVersion: 1 });
    } finally { await app.close(); }
  });
  it("teaches an alias from a confirmed match and forgets it by route", async () => {
    const { app, base, campaignId, write } = await fixture();
    try {
      const person = (await app.inject({ method: "POST", url: base, payload: { ...write, name: "Aldous Vane", aliases: [], profile: {} } })).json().character;
      const turnId = randomUUID(), id = randomUUID(), narration = "Your father nods.";
      await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [campaignId]);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
      const source = buildCastDiscoverySource({ scope: { ownerUserId, campaignId }, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration });
      const proposal = { localKey: "father", name: "your father", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: narration }], observations: [] };
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'father',$4,$5,'identity_needs_review')",
        [id, ownerUserId, campaignId, JSON.stringify(source), JSON.stringify(proposal)]);
      const fence = async () => {
        const detail = (await app.inject({ url: `${base}/${person.id}` })).json();
        return { expectedCastRevision: detail.revision, expectedBoundary: detail.boundary, expectedCharacterRevision: detail.character.revision, idempotencyKey: randomUUID() };
      };
      const { expectedCharacterRevision: _revision, ...resolve } = await fence();
      const confirmed = await app.inject({ method: "POST", url: `${base}/candidates/${id}/resolve`, payload: { ...resolve, action: "attach", characterId: person.id } });
      expect(confirmed.statusCode).toBe(200);
      expect(confirmed.json().character.learnedAliases).toEqual([{ alias: "your father", learnedFromTurn: 1 }]);
      expect((await app.inject({ url: `${base}/${person.id}` })).json().autoMatches).toMatchObject([{ confirmed: true, quote: narration }]);
      const forget = (payload: object) => app.inject({ method: "POST", url: `${base}/${person.id}/forget-alias`, payload });
      const provider = randomUUID(), request = { ...await fence(), alias: "Your Father" };
      await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,provider_role,name,base_url,default_model,provider_type)
        VALUES($1,$2,'text',$3,'http://localhost:1234','test','lmstudio')`, [provider, ownerUserId, `Forget ${provider}`]);
      const job = (await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
        VALUES($1,$2,$3,$4,2,'Continue','queued') RETURNING id`, [ownerUserId, campaignId, provider, randomUUID()])).rows[0];
      const busy = await forget(request);
      expect([busy.statusCode, busy.json().code]).toEqual([409, "cast_generation_active"]);
      await pool.query("DELETE FROM generation_jobs WHERE id=$1", [job.id]);
      for (const stale of [{ expectedCastRevision: request.expectedCastRevision - 1 }, { expectedCharacterRevision: request.expectedCharacterRevision - 1 }]) {
        const response = await forget({ ...request, ...stale, idempotencyKey: randomUUID() });
        expect([response.statusCode, response.json().code]).toEqual([409, "cast_revision_conflict"]);
      }
      const forgotten = await forget(request);
      expect(forgotten.statusCode).toBe(200);
      expect(forgotten.json().character).not.toHaveProperty("learnedAliases");
      expect((await forget(request)).json()).toEqual(forgotten.json());
      expect((await forget({ ...request, alias: "someone else" })).json().code).toBe("cast_idempotency_conflict");
      const missing = await forget({ ...await fence(), alias: "your father" });
      expect([missing.statusCode, missing.json().code]).toEqual([422, "cast_invalid_request"]);
      expect((await forget({ ...await fence(), alias: "" })).statusCode).toBe(422);
      expect((await app.inject({ url: `${base}/${person.id}` })).json().autoMatches).toHaveLength(1);
    } finally { await app.close(); }
  });
  describe("Non-character rules", () => {
    /** One turn whose narration carries every name, with one pending identity item per name. */
    async function pendingItems(campaignId: string, names: string[]) {
      const turnId = randomUUID(), narration = `${names.join(". ")}.`;
      await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [campaignId]);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
      const source = buildCastDiscoverySource({ scope: { ownerUserId, campaignId }, turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration });
      const ids: string[] = [];
      for (const [index, name] of names.entries()) {
        const id = randomUUID(); ids.push(id);
        const proposal = { localKey: `item-${index}`, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: narration }], observations: [] };
        await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason)
          VALUES($1,$2,$3,0,$4,$5,$6,'identity_needs_review')`, [id, ownerUserId, campaignId, `item-${index}`, JSON.stringify(source), JSON.stringify(proposal)]);
      }
      return ids;
    }
    const review = async (app: ReturnType<typeof Fastify>, base: string) => {
      const body = (await app.inject({ url: `${base}/candidates?view=review` })).json();
      return { names: body.candidates.map((item: { proposal: { name: string } }) => item.proposal.name).sort() as string[], counts: body.counts };
    };
    const status = async (app: ReturnType<typeof Fastify>, base: string) => (await app.inject({ url: `${base}/workspace-status` })).json().counts.identities;
    const rules = (app: ReturnType<typeof Fastify>, base: string, operation: "add" | "remove" | "read", phrase?: string) =>
      app.inject(operation === "read" ? { method: "GET", url: `${base}/non-character-rules` }
        : { method: "POST", url: `${base}/non-character-rules${operation === "remove" ? "/remove" : ""}`, payload: { phrase } });

    it("hides matching review items, ignores a leading article and case, and brings them back on removal", async () => {
      const { app, base, campaignId } = await fixture();
      try {
        await pendingItems(campaignId, ["the manager", "the manager", "the manager's daughter"]);
        expect(await status(app, base)).toBe(3);
        const eventsBefore = (await pool.query("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [campaignId])).rows[0].count;
        const added = await rules(app, base, "add", "  The manager ");
        expect([added.statusCode, added.json()]).toEqual([200, { rules: ["The manager"] }]);
        expect(await status(app, base)).toBe(1);
        expect(await review(app, base)).toEqual({ names: ["the manager's daughter"], counts: { identities: 1, details: 0 } });
        const again = await rules(app, base, "add", "manager");
        expect([again.statusCode, again.json()]).toEqual([200, { rules: ["The manager"] }]);
        expect((await rules(app, base, "read")).json()).toEqual({ rules: ["The manager"] });
        // The write touches the rule only: no item is resolved, dismissed or journalled.
        expect((await pool.query("SELECT status FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [campaignId])).rows.map(row => row.status)).toEqual(["pending", "pending", "pending"]);
        expect((await pool.query("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [campaignId])).rows[0].count).toBe(eventsBefore);
        const removed = await rules(app, base, "remove", "THE MANAGER");
        expect([removed.statusCode, removed.json()]).toEqual([200, { rules: [] }]);
        expect((await rules(app, base, "remove", "the manager")).json()).toEqual({ rules: [] });
        expect(await review(app, base)).toEqual({ names: ["the manager", "the manager", "the manager's daughter"], counts: { identities: 3, details: 0 } });
        expect(await status(app, base)).toBe(3);
      } finally { await app.close(); }
    });

    it("refuses a phrase that is a known name, effective alias, Learned alias, world name, or an ignored or removed character", async () => {
      const { app, base, campaignId, version } = await fixture(true, false, true);
      try {
        await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [version, JSON.stringify({ world: { title: "Fixture" },
          entities: [{ id: "w1", name: "The Keeper", kind: "character" }] })]);
        const fence = async () => { const list = (await app.inject({ url: base })).json(); return { expectedCastRevision: list.revision, expectedBoundary: list.boundary, idempotencyKey: randomUUID() }; };
        const create = async (name: string, aliases: string[] = []) => (await app.inject({ method: "POST", url: base, payload: { ...await fence(), name, aliases, profile: {} } })).json().character;
        const person = await create("Aldous Vane", ["The Fox"]);
        const ignored = await create("Ignored Ines"), removed = await create("Removed Rolf");
        const change = async (id: string, operation: "remove" | "patch") => {
          const detail = (await app.inject({ url: `${base}/${id}` })).json();
          const fenced = { expectedCastRevision: detail.revision, expectedBoundary: detail.boundary, expectedCharacterRevision: detail.character.revision, idempotencyKey: randomUUID() };
          return operation === "remove" ? app.inject({ method: "POST", url: `${base}/${id}/remove`, payload: fenced })
            : app.inject({ method: "PATCH", url: `${base}/${id}`, payload: { ...fenced, ignored: true } });
        };
        expect((await change(ignored.id, "patch")).statusCode).toBe(200);
        expect((await change(removed.id, "remove")).statusCode).toBe(200);
        const [item] = await pendingItems(campaignId, ["your father"]);
        const detail = (await app.inject({ url: `${base}/${person.id}` })).json();
        const confirmed = await app.inject({ method: "POST", url: `${base}/candidates/${item}/resolve`, payload: { expectedCastRevision: detail.revision,
          expectedBoundary: detail.boundary, idempotencyKey: randomUUID(), action: "attach", characterId: person.id } });
        expect(confirmed.json().character.learnedAliases).toEqual([{ alias: "your father", learnedFromTurn: 1 }]);
        for (const phrase of ["Aldous Vane", "aldous  vane", "the fox", "Fox", "Your Father", "keeper", "The Keeper", "Ignored Ines", "removed rolf"]) {
          const response = await rules(app, base, "add", phrase);
          expect([phrase, response.statusCode, response.json().code]).toEqual([phrase, 422, "cast_non_character_known_name"]);
        }
        expect((await rules(app, base, "add", "father")).json()).toEqual({ rules: ["father"] });
        expect((await rules(app, base, "read")).json()).toEqual({ rules: ["father"] });
      } finally { await app.close(); }
    });

    it("leaves a rule inert once a Cast member takes its name", async () => {
      const { app, base, campaignId, write } = await fixture();
      try {
        expect((await rules(app, base, "add", "The Manager")).statusCode).toBe(200);
        expect((await app.inject({ method: "POST", url: base, payload: { ...write, name: "The Manager", aliases: [], profile: {} } })).statusCode).toBe(201);
        await pendingItems(campaignId, ["the manager"]);
        expect(await review(app, base)).toEqual({ names: ["the manager"], counts: { identities: 1, details: 0 } });
        expect(await status(app, base)).toBe(1);
        expect((await rules(app, base, "read")).json()).toEqual({ rules: ["The Manager"] });
      } finally { await app.close(); }
    });

    it("rejects bad phrases and a 501st rule, and writes during an active generation", async () => {
      const { app, base, campaignId } = await fixture();
      try {
        for (const payload of [{ phrase: "   " }, { phrase: "" }, { phrase: "x".repeat(121) }, { phrase: "ok", extra: 1 }, {}]) {
          const response = await app.inject({ method: "POST", url: `${base}/non-character-rules`, payload });
          expect([response.statusCode, response.json().code]).toEqual([422, "cast_invalid_request"]);
        }
        const full = Array.from({ length: 500 }, (_, index) => `rule ${index}`);
        await pool.query("UPDATE campaigns SET non_character_rules=$2::jsonb WHERE id=$1", [campaignId, JSON.stringify(full)]);
        const over = await rules(app, base, "add", "one too many");
        expect([over.statusCode, over.json().code]).toEqual([422, "cast_invalid_request"]);
        expect((await rules(app, base, "add", "The Rule 7")).json().rules).toHaveLength(500);
        expect((await rules(app, base, "remove", "rule 499")).json().rules).toHaveLength(499);
        const provider = randomUUID();
        await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,provider_role,name,base_url,default_model,provider_type)
          VALUES($1,$2,'text',$3,'http://localhost:1234','test','lmstudio')`, [provider, ownerUserId, `Rules ${provider}`]);
        await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
          VALUES($1,$2,$3,$4,1,'Continue','generating')`, [ownerUserId, campaignId, provider, randomUUID()]);
        expect((await rules(app, base, "add", "one too many")).json().rules).toHaveLength(500);
        expect((await rules(app, base, "remove", "one too many")).json().rules).toHaveLength(499);
      } finally { await app.close(); }
    });

    it("serializes concurrent adds: each phrase is stored once and none is lost", async () => {
      const { app, base } = await fixture();
      try {
        const same = await Promise.all(["the crowd", "The Crowd"].map(phrase => rules(app, base, "add", phrase)));
        expect(same.map(response => response.statusCode)).toEqual([200, 200]);
        expect(same[0]!.json().rules).toHaveLength(1);
        expect(same[1]!.json()).toEqual(same[0]!.json());
        const different = await Promise.all(["the manager", "old guard"].map(phrase => rules(app, base, "add", phrase)));
        expect(different.map(response => response.statusCode)).toEqual([200, 200]);
        expect((await rules(app, base, "read")).json().rules.map((rule: string) => rule.toLowerCase()).sort()).toEqual(["old guard", "the crowd", "the manager"]);
      } finally { await app.close(); }
    });

    it("round-trips API-written rules through a Campaign Archive", async () => {
      const { app, base, campaignId, version } = await fixture();
      try {
        await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2)", [campaignId, ownerUserId]);
        await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [version, JSON.stringify({ world: { title: "Fixture" } })]);
        for (const phrase of ["The Manager", "old guard"]) expect((await rules(app, base, "add", phrase)).statusCode).toBe(200);
        expect((await rules(app, base, "add", "the crowd")).statusCode).toBe(200);
        expect((await rules(app, base, "remove", "Crowd")).json()).toEqual({ rules: ["The Manager", "old guard"] });
        const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, campaignId))));
        expect(payload.campaign.settings).toMatchObject({ nonCharacterRules: ["The Manager", "old guard"] });
        const worldId = (await pool.query("SELECT world_id FROM world_versions WHERE id=$1", [version])).rows[0].world_id;
        const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
        const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, {
          owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId, worldVersionId: version },
          authorityFingerprint: sha256(randomUUID()), publishedAssets: [], payload: { archiveFormat: "manifest_v1", sourceName: "rules.zip", ...payload }
        }));
        expect((await rules(app, `/api/v1/campaigns/${restored.campaignId}/cast`, "read")).json()).toEqual({ rules: ["The Manager", "old guard"] });
      } finally { await app.close(); }
    });

    it("scopes the routes to the owner and refuses writes while editing is off", async () => {
      const { app, base } = await fixture();
      const stranger = Fastify(), off = Fastify();
      try {
        await stranger.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: true })),
          enabled: true, resolveOwner: async () => ({ ownerUserId: randomUUID() }) });
        await off.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: false })),
          enabled: false, resolveOwner: async () => ({ ownerUserId }) });
        expect((await rules(app, base, "add", "the crowd")).statusCode).toBe(200);
        for (const operation of ["read", "add", "remove"] as const) expect([operation, (await rules(stranger, base, operation, "the crowd")).statusCode]).toEqual([operation, 404]);
        expect((await rules(off, base, "read")).json()).toEqual({ rules: ["the crowd"] });
        for (const operation of ["add", "remove"] as const) {
          const response = await rules(off, base, operation, "the crowd");
          expect([response.statusCode, response.json().code]).toEqual([503, "cast_editing_disabled"]);
        }
        expect((await rules(app, base, "read")).json()).toEqual({ rules: ["the crowd"] });
      } finally { await app.close(); await stranger.close(); await off.close(); }
    });
  });
  describe("Matches feed", () => {
    type Item = { eventId: string; characterId: string; characterName: string; characterRevision: number; kind: string; turnNumber: number; quote: string; matchedName: string; learnedAlias: string | null };
    type Page = { revision: number; boundary: { turnNumber: number; timelineRevision: number }; nextCursor: string | null; matches: Item[] };
    /** A campaign whose turns hold the given narrations, with the cast lifecycle on. */
    async function story(narrations: string[]) {
      const f = await fixture(true, false, true), scope = { ownerUserId, campaignId: f.campaignId }, turnIds = narrations.map(() => randomUUID());
      await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [f.campaignId, narrations.length]);
      for (const [index, narration] of narrations.entries()) await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)",
        [turnIds[index], ownerUserId, f.campaignId, index + 1, narration]);
      const sourceOf = (turn: number) => buildCastDiscoverySource({ scope, turnId: turnIds[turn - 1]!, turnNumber: turn, timelineRevision: 0, narrationRevision: 0, narration: narrations[turn - 1]! });
      const read = async (url: string) => { const response = await f.app.inject({ url }); expect([url, response.statusCode]).toEqual([url, 200]); return response.json(); };
      const fence = async () => { const list = await read(f.base); return { expectedCastRevision: list.revision, expectedBoundary: list.boundary, idempotencyKey: randomUUID() }; };
      const post = async (path: string, payload: object) => {
        const response = await f.app.inject({ method: "POST", url: `${f.base}${path}`, payload });
        expect([path, response.statusCode, response.json().code]).toEqual([path, path ? 200 : 201, undefined]);
        return response.json();
      };
      const cited = (turn: number, quotes: string[]) => {
        const source = sourceOf(turn), { turnId, turnNumber, narrationRevision, sourceHash } = source;
        return { sourceRanges: castCitationRanges(source, quotes.map(quote => ({ paragraphId: "p1", quote })))!,
          evidence: quotes.map(quote => ({ kind: "turn" as const, turnId, turnNumber, narrationRevision, sourceHash, paragraphId: "p1", quote })) };
      };
      return { ...f, scope, turnIds, read, fence, post,
        feed: (query = ""): Promise<Page> => read(`${f.base}/matches${query}`),
        create: async (name: string, aliases: string[] = []) => (await post("", { ...await fence(), name, aliases, profile: {} })).character as { id: string },
        /** Records what publication writes for an Automatic match. */
        automatic: async (characterId: string, turn: number, quotes: string[]) => {
          const { sourceRanges, evidence } = cited(turn, quotes), { expectedBoundary: boundary } = await fence();
          return (await withTransaction(pool, client => applyCastBatchWithClient(client, scope, { boundary, idempotencyKey: randomUUID(),
            commands: evidence.map(item => ({ kind: "mention", characterId, evidence: item })) }, { attachment: { characterId, basis: "unique_name", sourceRanges } }))).eventId;
        },
        /** Records what publication writes for a world character that a match seeds. */
        seeded: async (name: string, turn: number, quote: string) => {
          const entry = playableCharacterSchema.parse({ id: "seed", name, characterText: "A guide", campaignUse: "supporting" }), characterId = randomUUID();
          await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.version, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [entry] })]);
          const { sourceRanges, evidence } = cited(turn, [quote]), { expectedBoundary: boundary } = await fence();
          const { eventId } = await withTransaction(pool, client => seedCampaignCastWithClient(client, scope, { characterId, worldVersionId: f.version, entry, index: 0, boundary,
            idempotencyKey: randomUUID(), attachment: { basis: "unique_world_name", sourceRanges }, evidenceCommands: evidence.map(item => ({ kind: "mention", characterId, evidence: item })) }));
          return { characterId, eventId };
        },
        confirm: async (characterId: string, name: string, turn: number, quote: string) => {
          const id = randomUUID();
          const proposal = { localKey: id, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote }], observations: [] };
          await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason)
            VALUES($1,$2,$3,0,$4,$5,$6,'identity_needs_review')`, [id, ownerUserId, f.campaignId, id, JSON.stringify(sourceOf(turn)), JSON.stringify(proposal)]);
          await post(`/candidates/${id}/resolve`, { ...await fence(), action: "attach", characterId });
        },
        /** Records what discovery writes for a new character. */
        discovered: async (name: string, turn: number, quote: string) => {
          const { expectedBoundary: boundary } = await fence();
          return (await withTransaction(pool, client => applyCastBatchWithClient(client, scope, { boundary, idempotencyKey: randomUUID(),
            commands: [{ kind: "create", name, aliases: [], origin: { kind: "discovered" }, evidence: cited(turn, [quote]).evidence[0]! }] }))).characterIds[0]!;
        },
        rewind: (turn: number) => withTransaction(pool, async client => {
          await client.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [f.campaignId, turn]);
          await applyCastBoundaryChange(client, scope, { turnNumber: turn, changeKey: randomUUID() });
        }),
        correct: (turn: number) => withTransaction(pool, async client => { await client.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
          VALUES($1,$2,$3,1,'Nobody is here.',$4,'user_edit',$1)`, [ownerUserId, f.campaignId, turnIds[turn - 1], sha256(narrations[turn - 1]!)]);
          await applyCastBoundaryChange(client, scope, { turnNumber: narrations.length, changeKey: randomUUID() });
        }),
        merge: async (targetId: string, sourceId: string) => {
          const target = await read(`${f.base}/${targetId}`), source = await read(`${f.base}/${sourceId}`);
          return post(`/${targetId}/merge`, { ...await fence(), sourceCharacterId: sourceId, expectedCharacterRevision: target.character.revision,
            expectedSourceCharacterRevision: source.character.revision, reviewedAliases: [], choices: {} });
        },
        remove: async (id: string) => post(`/${id}/remove`, { ...await fence(), expectedCharacterRevision: (await read(`${f.base}/${id}`)).character.revision })
      };
    }
    /** Undoes a match with nothing but what the feed returned. */
    const undo = (f: Awaited<ReturnType<typeof story>>, page: Page, item: Item) => f.app.inject({ method: "POST", url: `${f.base}/${item.characterId}/attachments/${item.eventId}/detach`,
      payload: { expectedCastRevision: page.revision, expectedBoundary: page.boundary, expectedCharacterRevision: item.characterRevision, idempotencyKey: randomUUID() } });
    const turnsOf = (page: Page) => page.matches.map(item => item.turnNumber);

    it("lists automatic matches and confirmed matches that hold an alias, newest first, in pages", async () => {
      const f = await story(["Aldous Vane nods.", "Aldous waits. Later the Fox leaves.", "Your father returns.", "He sighs.", "Mara laughs."]);
      try {
        expect(await f.feed()).toEqual({ revision: 0, boundary: { turnNumber: 5, timelineRevision: 0 }, nextCursor: null, matches: [] });
        const aldous = await f.create("Aldous Vane", ["the Fox"]), mara = await f.create("Mara");
        // The order is the order of the events, not of the turns they cite.
        const last = await f.automatic(mara.id, 5, ["Mara laughs."]);
        const first = await f.automatic(aldous.id, 1, ["Aldous Vane nods."]);
        await f.confirm(aldous.id, "your father", 3, "Your father returns.");
        await f.confirm(aldous.id, "he", 4, "He sighs.");
        const two = await f.automatic(aldous.id, 2, ["Aldous waits.", "Later the Fox leaves."]);
        const page = await f.feed(), detail = await f.read(`${f.base}/${aldous.id}`);
        // The character's page still shows the confirmed match that taught nothing.
        const marked = detail.autoMatches as { eventId: string; turnNumber: number; confirmed?: boolean }[];
        expect(marked.map(match => [match.turnNumber, match.confirmed ?? false])).toEqual([[1, false], [3, true], [4, true], [2, false]]);
        const item = { characterId: aldous.id, characterName: "Aldous Vane", characterRevision: detail.character.revision, kind: "automatic", learnedAlias: null };
        expect(page).toEqual({ revision: detail.revision, boundary: detail.boundary, nextCursor: null, matches: [
          { ...item, eventId: two, turnNumber: 2, quote: "Aldous waits.", matchedName: "Aldous" },
          { ...item, eventId: marked[1]!.eventId, kind: "confirmed", turnNumber: 3, quote: "Your father returns.", matchedName: "your father", learnedAlias: "your father" },
          { ...item, eventId: first, turnNumber: 1, quote: "Aldous Vane nods.", matchedName: "Aldous Vane" },
          { ...item, eventId: last, characterId: mara.id, characterName: "Mara", characterRevision: (await f.read(`${f.base}/${mara.id}`)).character.revision,
            turnNumber: 5, quote: "Mara laughs.", matchedName: "Mara" }
        ] });
        const one = await f.feed("?limit=2"), rest = await f.feed(`?limit=2&cursor=${one.nextCursor}`);
        expect([...one.matches, ...rest.matches]).toEqual(page.matches);
        expect([one.nextCursor, rest.nextCursor]).toEqual([one.matches[1]!.eventId, null]);
        // A cursor stays valid after its own match was undone, because its event stays in the history.
        expect((await undo(f, one, one.matches[1]!)).statusCode).toBe(200);
        expect(turnsOf(await f.feed(`?limit=2&cursor=${one.nextCursor}`))).toEqual([1, 5]);
        for (const query of [`?cursor=${randomUUID()}`, "?cursor=x", "?limit=0", "?limit=51", "?extra=1"]) {
          const response = await f.app.inject({ url: `${f.base}/matches${query}` });
          expect([query, response.statusCode, response.json().code]).toEqual([query, 422, "cast_invalid_request"]);
        }
      } finally { await f.app.close(); }
    });

    it("undoes every kind of match with the values of its feed item", async () => {
      const f = await story(["Aldous Vane nods.", "Your father returns.", "Corin waves."]);
      try {
        const aldous = await f.create("Aldous Vane");
        await f.automatic(aldous.id, 1, ["Aldous Vane nods."]);
        await f.confirm(aldous.id, "your father", 2, "Your father returns.");
        const corin = await f.seeded("Corin", 3, "Corin waves.");
        expect((await f.feed()).matches[0]).toMatchObject({ eventId: corin.eventId, characterId: corin.characterId, characterName: "Corin", kind: "automatic", turnNumber: 3, matchedName: "Corin" });
        for (const remaining of [[2, 1], [1], []]) {
          const page = await f.feed();
          expect((await undo(f, page, page.matches[0]!)).statusCode).toBe(200);
          expect(turnsOf(await f.feed())).toEqual(remaining);
        }
        expect((await f.read(`${f.base}/${aldous.id}`)).character).not.toHaveProperty("learnedAliases");
      } finally { await f.app.close(); }
    });

    it("drops a confirmed match once its alias is forgotten, also when another turn teaches it again", async () => {
      const f = await story(["Your father nods.", "Your father returns."]);
      try {
        const aldous = await f.create("Aldous Vane");
        await f.confirm(aldous.id, "your father", 1, "Your father nods.");
        expect(turnsOf(await f.feed())).toEqual([1]);
        await f.post(`/${aldous.id}/forget-alias`, { ...await f.fence(), expectedCharacterRevision: (await f.read(`${f.base}/${aldous.id}`)).character.revision, alias: "your father" });
        expect(turnsOf(await f.feed())).toEqual([]);
        await f.confirm(aldous.id, "your father", 2, "Your father returns.");
        expect(turnsOf(await f.feed())).toEqual([2]);
      } finally { await f.app.close(); }
    });

    it("leaves out corrected turns and removed characters, and follows a merge", async () => {
      const f = await story(["Aldous Vane nods.", "Mara laughs.", "Your father returns.", "Aldous Vane leaves."]);
      try {
        const aldous = await f.create("Aldous Vane"), mara = await f.create("Mara"), target = await f.create("Harbourmaster");
        for (const [id, turn, quote] of [[aldous.id, 1, "Aldous Vane nods."], [mara.id, 2, "Mara laughs."], [aldous.id, 4, "Aldous Vane leaves."]] as const) await f.automatic(id, turn, [quote]);
        await f.confirm(aldous.id, "your father", 3, "Your father returns.");
        expect(turnsOf(await f.feed())).toEqual([3, 4, 2, 1]);
        await f.correct(4);
        expect(turnsOf(await f.feed())).toEqual([3, 2, 1]);
        await f.remove(mara.id);
        expect(turnsOf(await f.feed())).toEqual([3, 1]);
        await f.merge(target.id, aldous.id);
        const page = await f.feed(), { character } = await f.read(`${f.base}/${target.id}`);
        // The alias stays on the merged character that learned it.
        expect(page.matches).toMatchObject([{ turnNumber: 3, matchedName: "your father", learnedAlias: "your father" }, { turnNumber: 1, matchedName: "Aldous Vane", learnedAlias: null }]);
        for (const item of page.matches) expect(item).toMatchObject({ characterId: target.id, characterName: "Harbourmaster", characterRevision: character.revision });
        expect((await undo(f, page, page.matches[0]!)).statusCode).toBe(200);
        expect(turnsOf(await f.feed())).toEqual([1]);
      } finally { await f.app.close(); }
    });

    describe("when the match is all that keeps its character", () => {
      /** Aldous is discovered in turn 1 and matched in turn 2; then turn 1 is corrected. */
      async function kept(kind: "automatic" | "confirmed") {
        const f = await story(["Aldous Vane waits.", kind === "automatic" ? "Aldous Vane nods." : "Your father nods.", "The rain stops."]);
        await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2)", [f.campaignId, ownerUserId]);
        await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.version, JSON.stringify({ world: { title: "Fixture" } })]);
        await pool.query("UPDATE campaigns SET character_snapshot=$2 WHERE id=$1", [f.campaignId, JSON.stringify({ id: "hero", name: "Iven" })]);
        const id = await f.discovered("Aldous Vane", 1, "Aldous Vane waits.");
        if (kind === "automatic") await f.automatic(id, 2, ["Aldous Vane nods."]); else await f.confirm(id, "your father", 2, "Your father nods.");
        await f.correct(1);
        return { f, id };
      }
      const present = async (f: { read(url: string): Promise<any> }, base: string, name: string) =>
        ((await f.read(base)).characters as { name: string }[]).some(person => person.name === name);

      it.each([["automatic", "Aldous Vane"], ["confirmed", "your father"]] as const)("undoes the %s match and the character leaves the cast", async (kind, form) => {
        const { f, id } = await kept(kind);
        try {
          const fact = randomUUID();
          await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn,entity_ids)
            VALUES($1,$2,$3,$4,$5,2,0,'Aldous Vane is tired.','aldous vane is tired.',2,$6)`, [fact, ownerUserId, f.campaignId, f.version, f.turnIds[1], [`campaign:${id}`]]);
          const before = (await f.read(`${f.base}/${id}`)).character, page = await f.feed(), [item] = page.matches;
          expect(item).toMatchObject({ kind, characterId: id, learnedAlias: kind === "confirmed" ? "your father" : null });
          const request = { method: "POST" as const, url: `${f.base}/${id}/attachments/${item!.eventId}/detach`, payload: { expectedCastRevision: page.revision,
            expectedBoundary: page.boundary, expectedCharacterRevision: item!.characterRevision, idempotencyKey: randomUUID() } };
          const undone = await f.app.inject(request);
          expect(undone.statusCode).toBe(200);
          // The person as they were just before the undo, without the alias it forgot.
          const { learnedAliases, removed: _removed, mergedIntoCharacterId: _merged, activeMerges: _merges, ...person } = before;
          expect(learnedAliases).toEqual(kind === "confirmed" ? [{ alias: "your father", learnedFromTurn: 2 }] : undefined);
          expect(undone.json()).toEqual({ detachedEventId: item!.eventId, revision: page.revision + 1, boundary: page.boundary, character: { ...person, removed: true } });
          const replay = await f.app.inject(request);
          expect([replay.statusCode, replay.json()]).toEqual([200, undone.json()]);
          expect((await f.feed())).toMatchObject({ revision: page.revision + 1, matches: [] });
          expect(await present(f, f.base, "Aldous Vane")).toBe(false);
          expect((await f.read(`${f.base}?filter=removed`)).characters).toEqual([]);
          expect((await f.app.inject({ url: `${f.base}/${id}` })).statusCode).toBe(404);
          expect((await f.read(`${f.base}/workspace-status`)).counts.identities).toBe(1);
          const [returned, ...others] = (await f.read(`${f.base}/candidates?view=review`)).candidates;
          expect(others).toEqual([]);
          expect(returned).toMatchObject({ reason: "detached_attachment", proposal: { name: form, existingCharacterId: null } });
          expect((await pool.query("SELECT 1 FROM campaign_cast_profiles WHERE character_id=$1", [id])).rowCount).toBe(0);
          expect((await pool.query("SELECT entity_ids FROM campaign_canonical_facts WHERE id=$1", [fact])).rows[0].entity_ids).not.toContain(`campaign:${id}`);
          // The returned passage can introduce the character again.
          await f.post(`/candidates/${returned.id}/resolve`, { ...await f.fence(), action: "create" });
          expect(await present(f, f.base, form)).toBe(true);
        } finally { await f.app.close(); }
      });

      it.each(["automatic", "confirmed"] as const)("carries the undone %s match through a branch and an archive, and a rewind brings it back", async kind => {
        const { f, id } = await kept(kind);
        try {
          const page = await f.feed();
          expect((await undo(f, page, page.matches[0]!)).statusCode).toBe(200);
          // Older readers of formats 2 and 3 do not know a receipt whose character is removed.
          const cast = (await withTransaction(pool, client => exportCampaignCast(client, f.scope)))!;
          expect(cast.formatVersion).toBe(kind === "automatic" ? 4 : 7);
          expect(cast.events.at(-1)!.commands[0]).toMatchObject({ command: { kind: "detach", eventId: page.matches[0]!.eventId } });
          expect(cast.events.at(-1)).toMatchObject({ receipt: { result: { character: { id, removed: true } } } });
          const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, f.campaignId))));
          const worldId = (await pool.query("SELECT world_id FROM world_versions WHERE id=$1", [f.version])).rows[0].world_id;
          const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
          const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, { owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId, worldVersionId: f.version },
            authorityFingerprint: sha256(randomUUID()), publishedAssets: [], payload: { archiveFormat: "manifest_v1", sourceName: "undone.zip", ...payload } }));
          const branch = await branchCampaign(pool, f.campaignId, { targetTurnNumber: 3, title: "Undone match" });
          for (const campaignId of [restored.campaignId!, branch.id]) {
            const base = `/api/v1/campaigns/${campaignId}/cast`;
            expect((await f.read(`${base}/matches`)).matches).toEqual([]);
            expect(await present(f, base, "Aldous Vane")).toBe(false);
            // The journal and its receipt came along, so a copy exports again.
            expect(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, campaignId))).toBeDefined();
          }
          await f.rewind(2);
          expect((await f.feed()).matches).toMatchObject([{ characterId: id, characterName: "Aldous Vane", turnNumber: 2 }]);
          expect(await present(f, f.base, "Aldous Vane")).toBe(true);
        } finally { await f.app.close(); }
      });
    });

    it("leaves out a seed match while a merge depends on it", async () => {
      const f = await story(["Corin waves.", "Mara laughs."]);
      try {
        const corin = await f.seeded("Corin", 1, "Corin waves."), mara = await f.create("Mara");
        await f.automatic(mara.id, 2, ["Mara laughs."]);
        const before = await f.feed(), seed = before.matches.find(item => item.eventId === corin.eventId)!;
        const merged = await f.merge(corin.characterId, mara.id);
        const refused = await undo(f, { ...before, revision: merged.revision }, { ...seed, characterRevision: merged.character.revision });
        expect([refused.statusCode, refused.json().code]).toEqual([422, "cast_merge_invalid"]);
        const page = await f.feed();
        expect(page.matches).toMatchObject([{ turnNumber: 2, characterId: corin.characterId, characterName: "Corin", matchedName: "Mara" }]);
        expect((await undo(f, page, page.matches[0]!)).statusCode).toBe(200);
      } finally { await f.app.close(); }
    });

    it("is owner-scoped, reads while editing is off and writes nothing", async () => {
      const f = await story(["Aldous Vane nods."]), stranger = Fastify(), off = Fastify();
      try {
        const readOnly = (owner: string) => ({ application: createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: false })), enabled: false, resolveOwner: async () => ({ ownerUserId: owner }) });
        await stranger.register(registerCampaignCastRoutes, readOnly(randomUUID())); await off.register(registerCampaignCastRoutes, readOnly(ownerUserId));
        expect((await off.inject({ url: `${f.base}/matches` })).statusCode).toBe(200);
        expect((await pool.query("SELECT 1 FROM campaign_cast_characters WHERE campaign_id=$1", [f.campaignId])).rowCount).toBe(0);
        const event = await f.automatic((await f.create("Aldous Vane")).id, 1, ["Aldous Vane nods."]);
        expect((await off.inject({ url: `${f.base}/matches` })).json().matches).toMatchObject([{ eventId: event }]);
        expect((await stranger.inject({ url: `${f.base}/matches` })).statusCode).toBe(404);
        expect((await stranger.inject({ url: `${f.base}/matches?cursor=${event}` })).statusCode).toBe(404);
      } finally { await f.app.close(); await stranger.close(); await off.close(); }
    });

    it("adds nothing beyond the cast projection, which reads each cited turn once", async () => {
      const f = await story(["Aldous Vane nods.", "Aldous Vane waits. Aldous Vane leaves.", "Aldous Vane sighs.", "Aldous Vane returns."]);
      const client = await pool.connect();
      try {
        const aldous = await f.create("Aldous Vane");
        let count = 0;
        const counted = { connect: async () => ({ query: async (...args: any[]) => { count++; return (client.query as any)(...args); }, release() {} }) } as unknown as DatabasePool;
        const repository = createPostgresCampaignCastRepository(counted, { editingEnabled: true });
        const queries = async (read: () => Promise<unknown>) => { count = 0; await read(); return count; };
        const both = async () => [await queries(() => repository.matches(f.scope, { limit: 20 })), await queries(() => repository.detail(f.scope, aldous.id))];
        await f.automatic(aldous.id, 1, ["Aldous Vane nods."]);
        const one = await both();
        await f.automatic(aldous.id, 2, ["Aldous Vane waits.", "Aldous Vane leaves."]);
        await f.automatic(aldous.id, 3, ["Aldous Vane sighs."]);
        await f.automatic(aldous.id, 4, ["Aldous Vane returns."]);
        // A projection reads each cited turn once; a character page projects twice. The feed itself adds nothing for three more turns.
        expect(await both()).toEqual([one[0]! + 3, one[1]! + 6]);
        expect(turnsOf(await f.feed())).toEqual([4, 3, 2, 1]);
      } finally { client.release(); await f.app.close(); }
    });

    /** A story of `count` turns, each holding one Automatic match for a single character. */
    async function longStory(count: number) {
      const f = await story(Array.from({ length: count }, (_, index) => `Aldous Vane nods on turn ${index + 1}.`));
      const aldous = await f.create("Aldous Vane");
      for (let turn = 1; turn <= count; turn++) await f.automatic(aldous.id, turn, [`Aldous Vane nods on turn ${turn}.`]);
      return f;
    }
    /** Reads one page through a client that records the turn ids sent to the turn narration view. */
    async function spiedFeed(f: Awaited<ReturnType<typeof story>>, query: { limit: number; cursor?: string }) {
      const client = await pool.connect(), sent: string[][] = [];
      try {
        const spy = { connect: async () => ({ query: async (...args: any[]) => {
          if (String(args[0]).includes("effective_turn_narrations") && Array.isArray(args[1]?.[2])) sent.push(args[1][2]);
          return (client.query as any)(...args);
        }, release() {} }) } as unknown as DatabasePool;
        return { page: await createPostgresCampaignCastRepository(spy, { editingEnabled: true }).matches(f.scope, query), sent };
      } finally { client.release(); }
    }

    it("the feed reads only the turns its page needs", async () => {
      const f = await longStory(120);
      try {
        const { page, sent } = await spiedFeed(f, { limit: 20 });
        // The projection reads the cast's own turns elsewhere; the feed's slices are the ones that cite a page of matches.
        expect(sent.length).toBeGreaterThan(0);
        expect(Math.max(...sent.map(ids => ids.length))).toBeLessThanOrEqual(50);
        expect(page.matches).toHaveLength(20);
        expect(turnsOf(page as Page)).toEqual(Array.from({ length: 20 }, (_, index) => 120 - index));
        expect(page.nextCursor).toBe(page.matches.at(-1)!.eventId);
        const unbatched = await f.feed("?limit=20");
        expect(page.matches).toEqual(unbatched.matches);
      } finally { await f.app.close(); }
    });

    it("a page fills past corrected turns", async () => {
      const f = await longStory(120);
      try {
        await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
          SELECT $1,$2,t.id,1,'Nobody is here.',encode(sha256(convert_to(t.narration,'UTF8')),'hex'),'user_edit',$1 FROM turns t WHERE t.campaign_id=$2 AND t.turn_number>60`, [ownerUserId, f.campaignId]);
        await withTransaction(pool, client => applyCastBoundaryChange(client, f.scope, { turnNumber: 120, changeKey: randomUUID() }));
        const page = await f.feed("?limit=20");
        expect(turnsOf(page)).toEqual(Array.from({ length: 20 }, (_, index) => 60 - index));
        expect(page.nextCursor).toBe(page.matches.at(-1)!.eventId);
        const next = await f.feed(`?limit=20&cursor=${page.nextCursor}`);
        expect(turnsOf(next)).toEqual(Array.from({ length: 20 }, (_, index) => 40 - index));
      } finally { await f.app.close(); }
    });
  });
  it("maps corrected draft evidence to 409 without applying edits", async () => {
    const { app, base, campaignId, write } = await fixture();
    try {
      const created = (await app.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: [], profile: {} } })).json();
      const turnId = randomUUID(), narration = "Mara is kind.", sourceHash = sha256(narration);
      await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [campaignId]);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
      const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
      await repo.applyBatch({ ownerUserId, campaignId }, { boundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: created.character.id, field: "story.role", value: "kind", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash, paragraphId: "p1", quote: narration } }] });
      const detail = (await app.inject({ method: "GET", url: `${base}/${created.character.id}` })).json();
      const request = { expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary };
      const context = await repo.draftPreviewContext!({ ownerUserId, campaignId }, created.character.id, request);
      await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id) VALUES($1,$2,$3,1,'Mara leaves.',$4,'user_edit',$1)`, [ownerUserId, campaignId, turnId, sourceHash]);
      const response = await app.inject({ method: "PATCH", url: `${base}/${created.character.id}`, payload: { ...request, idempotencyKey: randomUUID(), setOverrides: { "story.personality": "kind" }, draftEvidenceFences: [{ path: "story.personality", value: "kind", evidence: context.evidence }] } });
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("cast_draft_evidence_changed");
      expect((await repo.detail({ ownerUserId, campaignId }, created.character.id)).character.profile["story.personality"]).toBeUndefined();
    } finally { await app.close(); }
  });
  it("composes the draft route with the selected campaign provider without writing observations", async () => {
    const { app: original, base, campaignId, write } = await fixture();
    const created = (await original.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: [], profile: {} } })).json();
    await original.close();
    const narration = "Mara is kind.", turnId = randomUUID(), sourceHash = sha256(narration), scope = { ownerUserId, campaignId };
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [campaignId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const receipt = await repo.applyBatch(scope, { boundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: created.character.id, field: "story.role", value: "kind", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash, paragraphId: "p1", quote: narration } }] });
    const execute = vi.fn().mockResolvedValue({ content: JSON.stringify({ proposals: [{ path: "story.personality", value: "kind", evidenceIds: receipt.observationIds }] }), responseId: "r", finishReason: "stop", outputLimited: false, modelInstanceId: "m", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {} });
    const providers = { resolution: { resolveDirect: vi.fn().mockResolvedValue({ status: "resolved", providerProfileId: randomUUID(), model: "m" }) }, execution: { text: vi.fn().mockResolvedValue({ execute, model: "m" }) } };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool, { castEditingEnabled: true }, providers as never), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const detail = (await app.inject({ method: "GET", url: `${base}/${created.character.id}` })).json();
      expect(detail.draftFromStoryEligible).toBe(true);
      const before = await pool.query("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [campaignId]);
      const response = await app.inject({ method: "POST", url: `${base}/${created.character.id}/draft-preview`, payload: { expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary } });
      expect(response.statusCode).toBe(200);
      expect(response.json().proposals).toMatchObject([{ path: "story.personality", value: "kind", draftEvidenceFence: { path: "story.personality", value: "kind" } }]);
      expect(execute).toHaveBeenCalledOnce();
      expect((await pool.query("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [campaignId])).rows).toEqual(before.rows);
    } finally { await app.close(); }
  });
  it("chooses one narrator state from installation capability, enrollment and discovery", async () => {
    const { app, campaignId } = await fixture();
    try {
      const scope = { ownerUserId, campaignId };
      const read = async (context: boolean, capability: "r1" | "r2" | null, discovery = false) => {
        const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castContextEnabled: context, storyMemoryCapability: capability, discoveryEnabled: discovery });
        return (await repo.workspaceRead!(scope)).status.narratorState;
      };
      await pool.query("DELETE FROM campaign_story_memory_enrollments WHERE owner_user_id=$1 AND campaign_id=$2", [ownerUserId, campaignId]);
      expect(await read(false, "r2")).toBe("installation_disabled");
      expect(await read(true, null)).toBe("installation_disabled");
      expect(await read(true, "r1")).toBe("enrollment_missing");
      await pool.query("INSERT INTO campaign_story_memory_enrollments(owner_user_id,campaign_id,capability,review_mode) VALUES($1,$2,'r2','off')", [ownerUserId, campaignId]);
      expect(await read(true, "r1")).toBe("capability_insufficient");
      expect(await read(true, "r2")).toBe("discovery_off");
      expect(await read(true, "r2", true)).toBe("ready");
    } finally { await app.close(); }
  });
  it("reports the matching setting and its limit on the first status read after a change", async () => {
    const { app, campaignId, base } = await fixture();
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2)", [campaignId, ownerUserId]);
    const capped = Fastify(), open = Fastify();
    try {
      for (const [target, castAutoMatchEnabled] of [[capped, false], [open, true]] as const) {
        const application = createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: true, discoveryEnabled: true, castAutoMatchEnabled }));
        await target.register(registerCampaignCastRoutes, { application, enabled: true, resolveOwner: async () => ({ ownerUserId }) });
      }
      const read = async (target: typeof open) => (await target.inject({ method: "GET", url: `${base}/workspace-status` })).json();
      const first = await read(open);
      expect(first.characterMatching).toEqual({ setting: null, effective: "confident_v3", limitedBy: null });
      expect((await read(capped)).characterMatching).toEqual({ setting: null, effective: "strict", limitedBy: "auto_match_disabled" });
      // Each status is cached by now; the fingerprint must notice both columns.
      await updateCampaign(pool, campaignId, { characterMatching: "strict" });
      const strict = await read(open);
      expect(strict.characterMatching).toEqual({ setting: "strict", effective: "strict", limitedBy: null });
      expect(strict.capabilities.autoMatch).toBe(true);
      expect(strict.changeToken).not.toBe(first.changeToken);
      const cappedStrict = await read(capped);
      expect(cappedStrict.characterMatching).toEqual({ setting: "strict", effective: "strict", limitedBy: null });
      expect(cappedStrict.capabilities.autoMatch).toBe(false);
      await pool.query("UPDATE campaigns SET non_character_rules='[\"the crowd\"]'::jsonb WHERE id=$1", [campaignId]);
      expect((await read(open)).changeToken).not.toBe(strict.changeToken);
    } finally { await app.close(); await capped.close(); await open.close(); }
  });
  it("rejects world aliases that fail the same fiction predicate as campaign seeding", async () => {
    const { app, base, version } = await fixture(true, true);
    try {
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [version, JSON.stringify({ world: { title: "Fixture" },
        playableCharacters: [{ id: "keeper", name: "Keeper", campaignUse: "supporting", characterText: "Guide", profile: { identity: { aliases: ["Score: 12"] } } }] })]);
      const response = await app.inject({ method: "GET", url: base + "/from-world-preview?characterId=keeper" });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: "cast_invalid_request", details: { fields: [{ path: "identity.aliases", code: "invalid_fiction" }] } });
    } finally { await app.close(); }
  });
  it("offers the existing plain world identity after a campaign rename", async () => {
    const { app, base, version, campaignId, write } = await fixture(true, true);
    try {
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [version, JSON.stringify({ world: { title: "Fixture" },
        playableCharacters: [{ id: "keeper", name: "Keeper", campaignUse: "supporting", characterText: "Guide" }] })]);
      const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
      const scope = { ownerUserId, campaignId };
      const receipt = await repo.applyBatch(scope, { boundary: write.expectedBoundary, idempotencyKey: "plain-world-person",
        commands: [{ kind: "create", origin: { kind: "world", worldVersionId: version, entityId: "keeper" }, evidence: { kind: "world", worldVersionId: version, sourcePath: "/playableCharacters/0" }, name: "Keeper", aliases: [] }] });
      const id = receipt.characterIds[0]!;
      const loaded = await repo.detail(scope, id);
      await repo.edit(scope, id, { ...write, expectedCastRevision: loaded.revision, expectedCharacterRevision: loaded.character.revision, name: "Town Guide", aliases: [] });
      const preview = await app.inject({ method: "GET", url: base + "/from-world-preview?characterId=keeper" });
      expect(preview.json().eligibleTargets).toEqual([{ id, name: "Town Guide", revision: expect.any(Number) }]);
    } finally { await app.close(); }
  });
  it("applies only a freshly previewed profile and returns the original HTTP receipt on retry", async () => {
    const { app, base, version, write } = await fixture(true, true);
    try {
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [version, JSON.stringify({ world: { title: "Fixture" },
        playableCharacters: [{ id: "keeper", name: "Keeper", campaignUse: "supporting", characterText: "Legacy note",
          profile: { story: { background: "b".repeat(3000) } } }] })]);
      const choices = () => app.inject({ method: "GET", url: base + "/from-world" });
      expect((await choices()).json().characters).toEqual([{ characterId: "keeper", name: "Keeper", alwaysInContext: false }]);
      const read = () => app.inject({ method: "GET", url: base + "/from-world-preview?characterId=keeper" });
      const first = await read();
      expect(first.statusCode).toBe(200);
      const save = { ...write, expectedWorldVersionId: version, characterId: "keeper", previewFingerprint: first.json().previewFingerprint };
      const added = await app.inject({ method: "POST", url: base + "/from-world", payload: { ...save, previewFingerprint: "0".repeat(64) } });
      expect(added.json().code).toBe("cast_world_preview_changed");
      expect((await read()).json()).toEqual(first.json());
      const created = await app.inject({ method: "POST", url: base + "/from-world", payload: save });
      expect(created.statusCode).toBe(201);
      const result = created.json();
      const complexText = '界"\\\u0001'.repeat(5000);
      const short = complexText.slice(0, 2000);
      const story = Object.fromEntries(["role", "background", "personality", "motivations", "fearsAndConflicts", "keyRelationships",
        "narrativeHooks", "voiceAndMannerisms", "otherGuidance"].map(key => ["story." + key, complexText]));
      const appearance = Object.fromEntries(["ancestryOrSpecies", "apparentAge", "genderPresentation", "build", "skinOrComplexion", "eyes",
        "face", "hair", "clothing", "equipmentAndAccessories", "otherVisualDetails"].map((key, i) => ["appearance." + key, i < 6 ? short : complexText]));
      const set = { ...story, ...appearance, "identity.pronouns": short, "appearance.distinguishingFeatures": Array(50).fill(short),
        unclassifiedNotes: complexText.repeat(10) };
      const edit = { ...write, idempotencyKey: randomUUID(), expectedCastRevision: result.revision,
        expectedCharacterRevision: result.character.revision, set, aliases: Array.from({ length: 20 }, (_, i) => String(i).padEnd(200, "a")),
        setOverrides: { "story.goals": complexText, "state.location": short, "state.condition": short, "state.clothing": short, "appearance.description": "" } };
      const url = base + "/" + result.character.id + "/authored-profile";
      expect(Buffer.byteLength(JSON.stringify(edit))).toBeGreaterThan(1024 * 1024);
      const saved = await app.inject({ method: "POST", url, payload: edit });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().character.campaignProfile.story.background).toBe(complexText);
      expect((await app.inject({ method: "POST", url, payload: edit })).json()).toEqual(saved.json());
      expect((await app.inject({ method: "POST", url: base + "/from-world", payload: save })).json()).toEqual(result);
      const roster = (await app.inject({ method: "GET", url: base })).json().characters.find((person: { id: string }) => person.id === result.character.id);
      expect(roster.profile["story.background"]).toHaveLength(200);
      expect(roster).not.toHaveProperty("originProfile");
      expect((await choices()).json().characters).toEqual([]);
    } finally { await app.close(); }
  });
  it("reads discovery status while editing is disabled and rejects unknown campaigns", async () => {
    const { app, base } = await fixture(false);
    try {
      const response = await app.inject({ method: "GET", url: `${base}/discovery` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ enabled: false, state: "disabled", activeTurnNumber: 0,
        automaticJobs: { queued: 0, runningTurn: null, retryWait: 0, failed: 0, complete: 0 },
        coverageStartTurn: null, trackedThroughTurn: null, unresolvedCount: 0, firstGap: null });
      expect((await app.inject({ method: "GET", url: `/api/v1/campaigns/${randomUUID()}/cast/discovery` })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
  it("creates sparse characters and preserves a blank override and the original replay receipt", async () => {
    const { app, base, write } = await fixture();
    try {
      const created = await app.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: [], profile: { "appearance.description": "blue eyes" } } });
      expect(created.statusCode).toBe(201);
      const first = created.json();
      expect(first.character).toMatchObject({ name: "Mara", profile: { "appearance.description": "blue eyes" } });
      const edit = { ...write, expectedCastRevision: first.revision, expectedCharacterRevision: first.character.revision,
        idempotencyKey: randomUUID(), setOverrides: { "appearance.description": "" } };
      const saved = await app.inject({ method: "PATCH", url: `${base}/${first.character.id}`, payload: edit });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().character.profile).toEqual({ "appearance.description": "" });
      const renamed = await app.inject({ method: "PATCH", url: `${base}/${first.character.id}`, payload: { ...edit,
        expectedCastRevision: saved.json().revision, expectedCharacterRevision: saved.json().character.revision,
        idempotencyKey: randomUUID(), name: "Mara Reed" } });
      expect(renamed.statusCode).toBe(200);
      expect((await app.inject({ method: "PATCH", url: `${base}/${first.character.id}`, payload: edit })).json()).toEqual(saved.json());
      const detail = await app.inject({ method: "GET", url: `${base}/${first.character.id}` });
      expect(detail.json()).toMatchObject({ character: { name: "Mara Reed", profile: { "appearance.description": "" } }, observations: [], overrides: [{ field: "appearance.description", value: "" }] });
      expect(detail.json().identityEvents.map((event: { name: string }) => event.name)).toEqual(["Mara", "Mara Reed"]);
      expect(detail.json().unresolvedCandidateIds).toEqual([]);
    } finally { await app.close(); }
  });
  it.each([null, "r1"] as const)("publishes effective cast capabilities with Story Memory %s through the production server", async (storyMemoryCapability) => {
    const local = await fixture(); await local.app.close();
    const previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
    const config = { ...loadRuntimeConfig(), systemArchiveEnabled: false, castEditingEnabled: true, castContextEnabled: true, castPresetsEnabled: true, storyMemoryCapability };
    if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl;
    const application = createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: true }));
    const app = await buildServer({ ...inertStorageServerOptions({ pool, config }), cast: application });
    try {
      expect((await app.inject({ method: "GET", url: "/api/v1/meta" })).json().capabilities).toMatchObject({ castEditing: true, castContext: Boolean(storyMemoryCapability), castPresets: true });
      const response = await app.inject({ method: "POST", url: local.base, payload: { ...local.write, name: "Mara", aliases: [], profile: {} } });
      expect(response.statusCode).toBe(201);
      expect(response.json().character.name).toBe("Mara");
    } finally { await app.close(); }
  });
  it("clears a blank user override to restore the supported discovered value", async () => {
    const { app, base, campaignId, write } = await fixture();
    try {
      const created = (await app.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: [], profile: {} } })).json();
      const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [campaignId])).rows[0].world_version_id;
      await pool.query(`UPDATE world_versions SET content='{"appearance":"blue eyes"}' WHERE id=$1`, [version]);
      const repo = createPostgresCampaignCastRepository(pool);
      await repo.applyBatch({ ownerUserId, campaignId }, { boundary: write.expectedBoundary, idempotencyKey: randomUUID(), commands: [{
        kind: "observe", characterId: created.character.id, field: "appearance.description", value: "blue eyes", mode: "fact",
        speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "world", worldVersionId: version, sourcePath: "/appearance" }
      }] });
      const detail = (await app.inject({ method: "GET", url: `${base}/${created.character.id}` })).json();
      const blank = (await app.inject({ method: "PATCH", url: `${base}/${created.character.id}`, payload: { ...write,
        expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision,
        idempotencyKey: randomUUID(), setOverrides: { "appearance.description": "" } } })).json();
      expect(blank.character.profile).toEqual({ "appearance.description": "" });
      const reset = await app.inject({ method: "PATCH", url: `${base}/${created.character.id}`, payload: { ...write,
        expectedCastRevision: blank.revision, expectedCharacterRevision: blank.character.revision,
        idempotencyKey: randomUUID(), clearOverrides: ["appearance.description"] } });
      expect(reset.statusCode).toBe(200);
      expect(reset.json().character.profile).toEqual({ "appearance.description": "blue eyes" });
      expect((await app.inject({ method: "GET", url: `${base}/${created.character.id}` })).json().overrides).toEqual([]);
    } finally { await app.close(); }
  });
  it("serializes concurrent writes, rejects stale authority and idempotency collisions", async () => {
    const { app, base, write } = await fixture();
    try {
      const responses = await Promise.all(["one", "two"].map((key) => app.inject({ method: "POST", url: base,
        payload: { ...write, idempotencyKey: key, name: "Mara", aliases: [], profile: {} } })));
      expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(responses.find((r) => r.statusCode === 409)!.json().code).toBe("cast_revision_conflict");
      const winner = responses.findIndex((r) => r.statusCode === 201);
      const collision = await app.inject({ method: "POST", url: base, payload: { ...write, idempotencyKey: ["one", "two"][winner], name: "Different", aliases: [], profile: {} } });
      expect(collision.statusCode).toBe(409);
      expect(collision.json().code).toBe("cast_idempotency_conflict");
    } finally { await app.close(); }
  });
  it("blocks queued and recoverable generation without changing cast state", async () => {
    const { app, base, campaignId, write } = await fixture();
    try {
      const provider = randomUUID();
      await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,provider_role,name,base_url,default_model,provider_type)
        VALUES($1,$2,'text','Cast test','http://localhost:1234','test','lmstudio')`, [provider, ownerUserId]);
      const job = (await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
        VALUES($1,$2,$3,$4,1,'Continue','queued') RETURNING id`, [ownerUserId, campaignId, provider, randomUUID()])).rows[0];
      for (const status of ["queued", "recoverable"]) {
        await pool.query("UPDATE generation_jobs SET status=$2 WHERE id=$1", [job.id, status]);
        const response = await app.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: [], profile: {} } });
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe("cast_generation_active");
      }
      expect((await app.inject({ method: "GET", url: base })).json().revision).toBe(0);
    } finally { await app.close(); }
  });
  it("keeps same names distinct, paginates aliases and handles markup as data", async () => {
    const { app, base, write } = await fixture();
    try {
      const first = (await app.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: ["River"], profile: {} } })).json();
      const second = await app.inject({ method: "POST", url: base, payload: { ...write, expectedCastRevision: first.revision,
        idempotencyKey: randomUUID(), name: "Mara", aliases: ["River"], profile: { "story.background": "<img src=x onerror=alert(1)>" } } });
      expect(second.statusCode).toBe(201);
      expect(second.json().character.id).not.toBe(first.character.id);
      expect(second.json().character.profile["story.background"]).toBe("<img src=x onerror=alert(1)>");
      const page = (await app.inject({ method: "GET", url: `${base}?query=River&limit=1` })).json();
      const next = (await app.inject({ method: "GET", url: `${base}?query=River&limit=1&cursor=${page.nextCursor}` })).json();
      expect(page.characters).toHaveLength(1);
      expect(next.characters).toHaveLength(1);
      expect(next.characters[0].id).not.toBe(page.characters[0].id);
      expect(next.nextCursor).toBeNull();
      const main = (await app.inject({ method: "GET", url: `${base}?filter=main` })).json();
      expect(main.characters.every((person: any) => person.origin.kind === "protagonist")).toBe(true);
      const pinned = (await app.inject({ method: "GET", url: `${base}?filter=pinned` })).json();
      expect(pinned.characters).toEqual([]);
      const stale = await app.inject({ method: "GET", url: `${base}?cursor=${page.nextCursor}&expectedRevision=0` });
      expect(stale.statusCode).toBe(409);
      const staleBoundary = await app.inject({ method: "GET", url: `${base}?cursor=${page.nextCursor}&expectedRevision=${page.revision}&expectedTurnNumber=1&expectedTimelineRevision=0` });
      expect(staleBoundary.statusCode).toBe(409);
      const status = await app.inject({ method: "GET", url: `${base}/workspace-status` });
      expect(status.statusCode).toBe(200);
      const repeatedStatus = await app.inject({ method: "GET", url: `${base}/workspace-status` });
      expect(repeatedStatus.json()).toEqual(status.json());
      expect(status.json()).toMatchObject({ revision: second.json().revision, counts: { identities: 0, details: 0, conflicts: 0 }, capabilities: { autoMatch: false } });
    } finally { await app.close(); }
  });
  it("enforces ownership, shape, body limits, protagonist protection and disabled writes", async () => {
    const { app, base, write } = await fixture(false);
    try {
      const list = await app.inject({ method: "GET", url: base });
      expect(list.json().capabilities.castEditing).toBe(false);
      const post = await app.inject({ method: "POST", url: base, payload: { ...write, name: "Mara", aliases: [], profile: {} } });
      expect(post.statusCode).toBe(503);
      expect((await app.inject({ method: "GET", url: `/api/v1/campaigns/${randomUUID()}/cast` })).statusCode).toBe(404);
    } finally { await app.close(); }
    const live = await fixture();
    try {
      const list = (await live.app.inject({ method: "GET", url: live.base })).json();
      const hero = list.characters.find((c: any) => c.origin.kind === "protagonist");
      const ignore = await live.app.inject({ method: "PATCH", url: `${live.base}/${hero.id}`, payload: { ...live.write, expectedCharacterRevision: 0, ignored: true } });
      expect(ignore.statusCode).toBe(422);
      expect(ignore.json().code).toBe("cast_starting_character_fixed");
      expect(ignore.json()).not.toHaveProperty("editorDestination");
      const patch = await live.app.inject({ method: "PATCH", url: `${live.base}/${hero.id}`, payload: { ...live.write, expectedCharacterRevision: 0, setOverrides: { "appearance.description": "Tall" } } });
      expect(patch.statusCode).toBe(422);
      expect(patch.json()).toMatchObject({ code: "cast_protagonist_read_only", editorDestination: expect.stringContaining("character-profile") });
      expect((await live.app.inject({ method: "POST", url: live.base, payload: { ...live.write, ownerUserId: randomUUID(), name: "Mara", aliases: [], profile: {} } })).statusCode).toBe(422);
      expect((await live.app.inject({ method: "POST", url: live.base, payload: { ...live.write, name: "x".repeat(350_000), aliases: [], profile: {} } })).statusCode).toBe(413);
    } finally { await live.app.close(); }
  });
});
