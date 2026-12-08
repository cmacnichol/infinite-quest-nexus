import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCastDiscoveryOnce } from "../../packages/application/src/campaign-cast/discovery.js";
import { appendStartingProfileWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { applyCastBoundaryChange } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresProviderRepositories } from "../../packages/database/src/provider-repository.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { supportsSecureGeneratedArchiveStaging } from "../../services/api/src/archive-io.js";
import { prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { retryImageJob } from "../../services/runtime/src/illustration-image-job-adapter.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { characterPhotoFixture } from "../helpers/character-photo-fixture.js";
import { insertImageProvider, portraitPublication, runPortraitJob } from "../helpers/character-portrait-worker.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Automatic photo", () => {
  let pool: DatabasePool, ownerUserId: string;
  const open: { close(): Promise<unknown>; campaignId: string }[] = [];
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  beforeEach(async () => { await pool.query("UPDATE image_jobs SET status='cancelled' WHERE status IN ('queued','generating','provider_pending')"); });
  afterEach(async () => { for (const item of open.splice(0)) { await item.close(); await pool.query("DELETE FROM campaigns WHERE id=$1", [item.campaignId]); } });
  afterAll(async () => { await pool?.end(); });

  async function fixture(options: { setting?: boolean; provider?: boolean } = {}) {
    const f = await characterPhotoFixture(pool, ownerUserId);
    open.push({ close: () => f.app.close(), campaignId: f.campaignId });
    const connect = async () => { const id = await insertImageProvider(pool, ownerUserId); await pool.query("UPDATE campaigns SET image_provider_profile_id=$2 WHERE id=$1", [f.campaignId, id]); return id; };
    /** Deletes the profile as the settings page does. That deletes its image jobs too. */
    const disconnect = () => withTransaction(pool, client => createPostgresProviderRepositories(client).profiles.deleteProfile({ ownerUserId, providerProfileId: providerProfileId! }));
    const providerProfileId = options.provider === false ? null : await connect();
    if (options.setting !== false) await pool.query("UPDATE campaigns SET auto_photo_new_characters=true WHERE id=$1", [f.campaignId]);
    // The provider is slow to fail by default, so that a test which expects no call notices one.
    const execute = vi.fn(async (): Promise<unknown> => { throw new Error("socket hang up"); });
    const edit = async (id: string, setOverrides: Record<string, string>) => {
      const reply = await f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, setOverrides } });
      expect(reply.statusCode, reply.body).toBe(200);
    };
    const automation = async (id: string, autoPhoto: boolean) => {
      const reply = await f.app.inject({ method: "PUT", url: `${f.base}/${id}/automation`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, autoPhoto } });
      expect(reply.statusCode, reply.body).toBe(200);
    };
    /** Publishes what the story shows about Mara. `scan` makes the job part of a history scan. */
    async function discover(scan = false) {
      const execution: RuntimeTextExecution = { id: randomUUID(), providerRole: "text", providerType: "openrouter", name: "Fixture", model: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000,
        configuration: {}, executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint", textSelection: { kind: "openrouter_preset", slug: "fixture" }, async execute() { throw new Error("No provider call is expected."); } };
      const frozen = await prepareCastDiscoveryExecution({ ownerUserId, execution, identityPolicy: "unique_name", ports: {
        async resolvePreset() { return { slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { model: "fixture" }, systemPrompt: "Frozen preset." }; },
        async discoverModels() { return [{ id: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048 }]; } } });
      await f.people();
      const jobId = (await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnId, execution: frozen, enabled: true })))!;
      if (scan) {
        const scanId = randomUUID();
        await pool.query(`INSERT INTO campaign_cast_scans(id,owner_user_id,campaign_id,idempotency_key,request_hash,from_turn,through_turn,boundary,status,execution_snapshot)
          SELECT $1,$2,$3,$4,repeat('a',64),1,1,$6,'running',execution_snapshot FROM campaign_cast_discovery_jobs WHERE id=$5`, [scanId, ownerUserId, f.campaignId, randomUUID(), jobId, JSON.stringify(f.boundary)]);
        await pool.query("UPDATE campaign_cast_discovery_jobs SET scan_id=$2 WHERE id=$1", [jobId, scanId]);
      }
      expect(await runCastDiscoveryOnce({ workerId: "discovery", repository: createCastDiscoveryJobRepository(pool, () => true, () => true), extractor: { async extract(claim) {
        const at = { paragraphId: claim.source.paragraphs[0]!.id, quote: "Mara has blue eyes." };
        return { version: 2, characters: [{ localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [at],
          observations: [{ field: "appearance.eyes", value: "blue eyes", mode: "fact", speakerCharacterId: null, ...at }] }] };
      } } })).toBe("complete");
      return (await f.people()).find(person => person.name === "Mara")!.id;
    }
    return { ...f, execute, providerProfileId, connect, disconnect, edit, automation, discover,
      jobs: async () => (await pool.query("SELECT id,character_id,status,error_code,error_message,prompt,max_attempts,remote_job_id FROM image_jobs WHERE campaign_id=$1 ORDER BY created_at", [f.campaignId])).rows,
      limit: async () => (await pool.query("SELECT character_id,image_job_id,dispatched_at,outcome FROM campaign_cast_auto_photos WHERE campaign_id=$1 ORDER BY created_at", [f.campaignId])).rows,
      calls: async () => (await f.app.inject({ url: `${f.base}/workspace-status` })).json().automaticCalls.photo as number,
      run: () => runPortraitJob(pool, null, execute) };
  }
  const expireLease = (id: string) => pool.query("UPDATE image_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id]);

  it("starts one picture from what the story shows about a discovered character", async () => {
    const f = await fixture(), id = await f.discover();
    expect((await f.detail(id)).character).toMatchObject({ automation: { autoFleshOut: false, autoPhoto: true }, profile: { "appearance.eyes": "blue eyes" } });
    expect(await f.jobs()).toMatchObject([{ character_id: id, status: "queued", max_attempts: 1, prompt: expect.stringContaining("blue eyes") }]);
    expect((await f.jobs())[0].prompt).not.toMatch(/STAT-CANARY|\b41\b/);
    expect(await f.limit()).toMatchObject([{ character_id: id, dispatched_at: null, outcome: null }]);
  });

  it("waits for the first appearance value of a character the player adds, and starts one picture", async () => {
    const f = await fixture(), id = await f.add();
    expect((await f.detail(id)).character.automation).toEqual({ autoFleshOut: false, autoPhoto: true });
    await f.edit(id, { "story.role": "Ferry keeper" }); expect(await f.jobs()).toEqual([]);
    await f.edit(id, { "appearance.eyes": "Green" }); await f.edit(id, { "appearance.hair": "Red" });
    expect(await f.jobs()).toHaveLength(1);
  });

  it("starts none when the setting is off, from a history scan, or for a world character", async () => {
    const off = await fixture({ setting: false }); await off.edit(await off.add(), { "appearance.eyes": "Green" }); await off.discover(); expect(await off.jobs()).toEqual([]);
    const scan = await fixture(); await scan.discover(true); expect(await scan.jobs()).toEqual([]);
    const world = await fixture(), id = await world.addFromWorld(); expect((await world.detail(id)).character.automation?.autoPhoto ?? false).toBe(false); expect(await world.jobs()).toEqual([]);
  });

  it("starts one when the checkbox is turned on for a character with an appearance, also the Starting Character", async () => {
    const f = await fixture({ setting: false }), id = await f.add(), starting = (await f.people()).find(person => person.origin.kind === "protagonist")!.id;
    await f.edit(id, { "appearance.eyes": "Green" }); await f.automation(id, true); await f.automation(starting, true);
    expect((await f.jobs()).map(job => job.character_id)).toEqual([id]);
    const profile = characterProfileSchema.parse({ story: { role: "Scout" }, appearance: { eyes: "Amber" } });
    await withTransaction(pool, async client => {
      const revision = (await client.query("SELECT character_profile_revision AS value FROM campaign_starting_profiles WHERE campaign_id=$1", [f.campaignId])).rows[0].value + 1;
      await appendStartingProfileWithClient(client, f.scope, { profileRevision: revision, campaignProfile: { name: "Iven", profile }, editSource: "manual" });
    });
    expect((await f.jobs()).slice(1)).toMatchObject([{ character_id: starting, prompt: expect.stringContaining("Amber") }]);
  });

  it("starts none for a character that has a photo", async () => {
    const f = await fixture(), id = await f.add(); await f.choose(id, await f.insertAsset()); await f.edit(id, { "appearance.eyes": "Green" });
    expect(await f.jobs()).toEqual([]); expect(await f.limit()).toEqual([]);
  });

  it("writes nothing without a provider, and starts later", async () => {
    const f = await fixture({ provider: false }), own = randomUUID();
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model,enabled) VALUES($1,$2,$3,'openai_compatible','image','http://provider.invalid','m',false)", [own, ownerUserId, own]);
    await pool.query("UPDATE campaigns SET image_provider_profile_id=$2 WHERE id=$1", [f.campaignId, own]);
    const id = await f.add(); await f.edit(id, { "appearance.eyes": "Green" });
    expect((await f.detail(id)).character.profile).toMatchObject({ "appearance.eyes": "Green" }); expect([await f.jobs(), await f.limit()]).toEqual([[], []]);
    await f.connect(); await f.edit(id, { "appearance.hair": "Red" }); expect(await f.jobs()).toHaveLength(1);
  });

  it("makes one call for two workers, and a failure is final", async () => {
    const f = await fixture(), id = await f.add(); await f.edit(id, { "appearance.eyes": "Green" });
    expect(await f.calls()).toBe(0); await Promise.all([f.run(), f.run()]);
    expect(f.execute).toHaveBeenCalledTimes(1); expect(await f.jobs()).toMatchObject([{ status: "failed", error_code: "image_generation_failed" }]);
    expect(await f.limit()).toMatchObject([{ dispatched_at: expect.any(Date), outcome: "image_generation_failed" }]);
    await f.edit(id, { "appearance.hair": "Red" }); await f.automation(id, false); await f.automation(id, true);
    expect(await f.run()).toBe(false); expect(f.execute).toHaveBeenCalledTimes(1); expect(await f.calls()).toBe(1);
  });

  it("a crash after dispatch makes no second picture", async () => {
    const f = await fixture(); await f.edit(await f.add(), { "appearance.eyes": "Green" });
    const [job] = await f.jobs(); let crash!: (error: Error) => void;
    f.execute.mockImplementationOnce(() => new Promise((_resolve, reject) => { crash = reject; }));
    const first = f.run(); await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1));
    await expireLease(job.id); expect(await f.run()).toBe(true);
    expect(await f.jobs()).toMatchObject([{ status: "failed", error_code: "outcome_unknown" }]); expect(await f.limit()).toMatchObject([{ outcome: "outcome_unknown" }]);
    crash(new Error("late")); await first;
    expect(f.execute).toHaveBeenCalledTimes(1); expect(await f.jobs()).toMatchObject([{ status: "failed", error_code: "outcome_unknown" }]);
  });

  it("runs a claimed job again when the crash came before the dispatch", async () => {
    const f = await fixture(); await f.edit(await f.add(), { "appearance.eyes": "Green" }); const [job] = await f.jobs();
    await pool.query("UPDATE image_jobs SET status='generating',attempts=1,lease_owner='crashed',lease_expires_at=now()-interval '1 second' WHERE id=$1", [job.id]);
    await f.run(); expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it("keeps polling a picture the provider accepted, and never submits it again", async () => {
    const f = await fixture(); await f.edit(await f.add(), { "appearance.eyes": "Green" }); const [job] = await f.jobs(), due = () => pool.query("UPDATE image_jobs SET next_poll_at=now()-interval '1 second' WHERE id=$1", [job.id]);
    f.execute.mockResolvedValueOnce({ status: "pending", providerRole: "image", providerProfileId: f.providerProfileId, model: "portrait-model", remoteJobId: "remote-1", pollAfterMs: 1_000, progress: null, queuePosition: null, etaSeconds: null,
      metadata: {}, artifactDownloadTimeoutMs: 5_000, allowPrivateArtifactHosts: false, generationTimeoutMs: 60_000 });
    await f.run(); expect(await f.jobs()).toMatchObject([{ status: "provider_pending", remote_job_id: "remote-1" }]);
    await due(); await f.run(); expect(await f.jobs()).toMatchObject([{ status: "provider_pending", remote_job_id: "remote-1" }]);
    f.execute.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "remote_failed", remoteTerminal: true }));
    await due(); await f.run(); expect(await f.jobs()).toMatchObject([{ status: "failed", error_code: "remote_failed" }]);
    expect(f.execute.mock.calls.map(call => (call as unknown as [{ remoteJobId: string | null }])[0].remoteJobId)).toEqual([null, "remote-1", "remote-1"]); expect(await f.run()).toBe(false);
  });

  it("the retry route refuses an automatic portrait and changes nothing", async () => {
    const f = await fixture(); await f.edit(await f.add(), { "appearance.eyes": "Green" }); await f.run(); const before = [await f.jobs(), await f.limit()];
    await expect(retryImageJob(pool, (await f.jobs())[0].id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("Generate") });
    expect([await f.jobs(), await f.limit()]).toEqual(before);
  });

  it("deleting and recreating the provider profile makes no second picture", async () => {
    const f = await fixture(), id = await f.add(); await f.edit(id, { "appearance.eyes": "Green" }); await f.run();
    await f.disconnect(); expect(await f.jobs()).toEqual([]);
    await f.connect(); await f.edit(id, { "appearance.hair": "Red" }); expect(await f.jobs()).toEqual([]); expect(await f.calls()).toBe(1);
  });

  it("starts again when the profile was deleted before the picture was sent", async () => {
    const f = await fixture(), id = await f.add(); await f.edit(id, { "appearance.eyes": "Green" });
    await f.disconnect(); await f.connect(); await f.edit(id, { "appearance.hair": "Red" });
    const [job] = await f.jobs(); expect(await f.limit()).toMatchObject([{ image_job_id: job.id, dispatched_at: null }]);
  });

  it("cancels the job without using it up when the character is gone, has a photo, or no longer wants one", async () => {
    const f = await fixture(), removed = await f.add("Corin"), photo = await f.add("Dana"), off = await f.add("Edda");
    for (const id of [removed, photo, off]) await f.edit(id, { "appearance.eyes": "Green" });
    expect((await f.app.inject({ method: "POST", url: `${f.base}/${removed}/remove`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(removed)).character.revision } })).statusCode).toBe(200);
    await f.choose(photo, await f.insertAsset()); await f.automation(off, false);
    while (await f.run()) { /* each cancelled job counts as one step */ }
    expect(f.execute).not.toHaveBeenCalled(); expect((await f.jobs()).map(job => [job.status, job.error_code])).toEqual(Array(3).fill(["cancelled", "not_wanted"])); expect(await f.calls()).toBe(0);
    expect((await f.app.inject({ url: `${f.base}/${off}/photos` })).json().generation.job).toBeNull();
    await f.automation(off, true); expect((await f.jobs()).at(-1)).toMatchObject({ character_id: off, status: "queued" });
    await pool.query("UPDATE image_jobs SET status='cancelled' WHERE campaign_id=$1", [f.campaignId]);

    const g = await fixture(), rewound = await g.add(); await g.edit(rewound, { "appearance.eyes": "Green" });
    await withTransaction(pool, async client => { await client.query("UPDATE campaigns SET active_turn_number=0 WHERE id=$1", [g.campaignId]); await applyCastBoundaryChange(client, g.scope, { turnNumber: 0, changeKey: randomUUID() }); });
    while (await g.run()) { /* the same */ }
    expect(g.execute).not.toHaveBeenCalled(); expect((await g.jobs()).map(job => job.status)).toEqual(["cancelled"]);
  });

  it.skipIf(!supportsSecureGeneratedArchiveStaging())("links the finished picture and records it", async () => {
    const root = await mkdtemp(join(tmpdir(), "auto-photo-"));
    try {
      await mkdir(join(root, "archives")); await mkdir(join(root, "assets"));
      const f = await fixture(), id = await f.add(); await f.edit(id, { "appearance.eyes": "Green" });
      const publication = await portraitPublication(pool, root);
      // The publication journal keeps a campaign that has a published picture.
      open.pop();
      try { await runPortraitJob(pool, publication.coordinator); } finally { await publication.close(); }
      expect(await f.jobs()).toMatchObject([{ status: "completed", error_message: null }]); expect(await f.photo(id)).toMatchObject({ source: "generated" });
      expect(await f.limit()).toMatchObject([{ outcome: "completed" }]); expect(await f.calls()).toBe(1); await f.app.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
