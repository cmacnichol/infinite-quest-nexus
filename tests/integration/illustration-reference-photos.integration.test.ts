import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { IllustrationImageExecutionRequest, IllustrationWorkerPorts } from "../../packages/application/src/index.js";
import { createIllustrationApplication } from "../../packages/application/src/index.js";
import { campaignTransferCommitRequestSchema, campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { illustrationConfigSchema } from "../../packages/contracts/src/generation.js";
import type { IllustrationReferencePhotos } from "../../packages/contracts/src/illustration-reference-photos.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createPostgresIllustrationRepositories } from "../../packages/database/src/illustration-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { segmentIllustrationText } from "../../packages/domain/src/illustrations.js";
import { ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import { ProviderHttpError } from "../../packages/story-engine/src/index.js";
import { createPrivateIllustrationAssetPublicationComposition } from "../../services/runtime/src/illustration-asset-publication-composition.js";
import { createIllustrationWorkerPorts } from "../../services/runtime/src/illustration-composition.js";
import { runImageJob } from "../../services/runtime/src/illustration-image-job-adapter.js";
import { createReferencePhotoReader, planReferencePhotos } from "../../services/runtime/src/illustration-reference-photos.js";
import { createIllustrationRepositoryFactories } from "../../services/runtime/src/illustration-repository-bindings.js";
import { runIllustrationResolutionJob } from "../../services/runtime/src/illustration-resolution-job-adapter.js";
import {
  createProvisionalSegment,
  createProvisionalSet,
  describeSegmentIllustration,
  generateTurnIllustrationSegments,
  loadConfig,
  regenerateSegmentIllustration,
  runIllustrationPromptJob
} from "../../services/runtime/src/illustration-segment-job-adapter.js";
import type { IllustrationProviderCollaborators } from "../../services/runtime/src/provider-application-composition.js";
import { branchCampaign, importLegacyStory, previewCampaignWorldTransfer, transferCampaignWorld } from "../helpers/memory-aware-services.js";
import { apiProviderGraph, createProvider } from "../helpers/provider-application-fixtures.js";
import { installIntegrationProviderTransport } from "./provider-transport-test-helper.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const credentialSecret = "reference-photos-secret";
const LOOKS = { Mira: "silver hair", Tomas: "white beard", Ilse: "red curls", Oswin: "bald head", Berta: "grey bun", Corin: "green eyes", Anna: "grey bun" };
/** A passage gets a picture from half of the campaign's segment length on. */
const REST = " The ferry groans against the pilings and the lanterns burn low along the water. Fog rolls in from the estuary and swallows the far bank, leaving only the bells to mark the channel. A gull screams overhead, the tide turns before midnight, and the ropes slip free one after another while the lights of the harbor shrink into the mist.";
type Name = keyof typeof LOOKS;
type Send = (request: IllustrationImageExecutionRequest) => unknown;

integration("portraits as reference photos", () => {
  let pool: DatabasePool, ownerUserId = "", providerId = "", textProviderId = "";

  beforeAll(async () => {
    installIntegrationProviderTransport();
    pool = createDatabasePool(databaseUrl!, 6);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    providerId = await provider("image");
    textProviderId = await provider("text");
  }, 60_000);
  // A job that a test left in the queue would be the next one that another test gets.
  afterEach(async () => { await pool.query("UPDATE image_jobs SET status='cancelled' WHERE status<>'completed'"); });
  afterAll(async () => { await pool?.end(); });

  const provider = async (providerRole: "image" | "text", baseUrl = "http://127.0.0.1:9914") => (await createProvider(pool, { name: `Photos ${crypto.randomUUID()}`, providerType: "openai_compatible", providerRole,
    baseUrl, defaultModel: "photo-fixture", contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, configuration: {} }, credentialSecret)).id;
  const providers = (): IllustrationProviderCollaborators => {
    const graph = apiProviderGraph(pool, credentialSecret).illustration;
    return { ...graph, resolution: { ...graph.resolution, resolveDirect: async (request) => request.providerRole === "text"
      ? { status: "resolved", providerProfileId: textProviderId, providerType: "openai_compatible", model: "photo-fixture" } as never : graph.resolution.resolveDirect(request) } };
  };
  const application = () => createIllustrationApplication(createPostgresIllustrationRepositories(pool, createIllustrationRepositoryFactories(providers())));

  async function asset() {
    const id = crypto.randomUUID();
    await pool.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height)
      VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1)`, [id, ownerUserId, crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"), `synthetic/${id}.png`]);
    return id;
  }

  /** A campaign whose second turn shows the named people, all of them with a look and a portrait. */
  async function story(names: Name[], config: Record<string, unknown> = {}, narration = `${names.join(", ")} wait at the quay.`) {
    const fixture = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `Quay ${crypto.randomUUID().replaceAll("-", "").replace(/[0-9]/g, (digit) => String.fromCharCode(103 + Number(digit)))}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "photos.story", story: fixture }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    // The portraits that Nexus makes by itself would stand in the same queue.
    await pool.query("UPDATE campaigns SET auto_photo_new_characters=false WHERE id=$1", [scope.campaignId]);
    const save = (change: Record<string, unknown> = {}) => application().setIllustrationConfig(scope, illustrationConfigSchema.parse({ enabled: true, sourcePolicy: "generate_only", providerProfileId: providerId,
      model: "photo-fixture", segmentWordCount: 100, segmentPromptMode: "direct", maxAttempts: 3, ...config, ...change }));
    await save();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true }), people = {} as Record<Name, { id: string; portrait: string }>;
    const add = async (name: Name) => {
      const { revision, boundary } = await repo.current(scope);
      const { character } = await repo.create(scope, { expectedCastRevision: revision, expectedBoundary: boundary, idempotencyKey: crypto.randomUUID(), name, aliases: [], profile: { "appearance.hair": LOOKS[name] } });
      people[name] = { id: character.id, portrait: "" };
    };
    for (const name of names) await add(name);
    const link = async (name: Name, assetId: string) => {
      await pool.query("UPDATE campaign_cast_character_photos SET superseded_at=clock_timestamp() WHERE campaign_id=$1 AND character_id=$2 AND superseded_at IS NULL", [scope.campaignId, people[name].id]);
      await pool.query("INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source) VALUES($1,$2,$3,$4,'uploaded')", [ownerUserId, scope.campaignId, people[name].id, assetId]);
      people[name].portrait = assetId;
    };
    for (const name of names) await link(name, await asset());
    const turnId = (await pool.query<{ id: string }>("UPDATE turns SET narration=$2, image_prompt='' WHERE campaign_id=$1 AND turn_number=2 RETURNING id", [scope.campaignId, narration + REST])).rows[0]!.id;
    const jobs = async () => (await pool.query<{ id: string; status: string; prompt: string; reference_photos: IllustrationReferencePhotos | null; attempts: number }>(
      "SELECT id,status,prompt,reference_photos,attempts FROM image_jobs WHERE campaign_id=$1 ORDER BY created_at", [scope.campaignId])).rows;
    const last = async () => (await jobs()).at(-1)!;
    return {
      scope, imported, people, turnId, save, add, link, jobs, last,
      draw: () => generateTurnIllustrationSegments(pool, turnId, { mode: "rebuild" }, providers()),
      again: async () => { await pool.query("UPDATE image_jobs SET next_attempt_at=now() WHERE campaign_id=$1", [scope.campaignId]); },
      planned: async () => (await last()).reference_photos?.people.map((person) => person.name) ?? null,
      problem: async () => [(await application().getIllustrationConfig(scope)).referencePhotoProblem,
        ((await application().listCampaignIllustrationSegments(scope)).segments as unknown as { referencePhotoProblem: string | null }[]).at(-1)?.referencePhotoProblem]
    };
  }

  const drawn = (request: IllustrationImageExecutionRequest) => ({ status: "completed", providerRole: "image", providerProfileId: request.providerProfileId, model: request.model, metadata: {},
    artifactDownloadTimeoutMs: 5_000, allowPrivateArtifactHosts: false, generationTimeoutMs: 60_000, artifacts: [{ source: "base64", base64: "aQ==", mimeType: "image/png" }], usage: null, reportedCost: null });
  /** One claim of the image lane. A portrait is read as its id, so a test can see which one was sent. */
  async function work(send: Send = drawn, change: { limit?: number | null | (() => Promise<number>); unreadable?: string[] } = {}) {
    const requests: IllustrationImageExecutionRequest[] = [], asked: unknown[] = [], limit = change.limit === undefined ? null : change.limit;
    const ports = {
      imageProvider: {
        executeImage: async (request: IllustrationImageExecutionRequest) => { requests.push(request); return send(request); },
        referencePhotoLimit: async (request: unknown) => { asked.push(request); return typeof limit === "function" ? limit() : limit; }
      },
      referencePhotos: { loadReferencePhoto: async ({ assetId }: { assetId: string }) => change.unreadable?.includes(assetId) ? null : { bytes: Buffer.from(assetId), mimeType: "image/jpeg" } }
    } as unknown as IllustrationWorkerPorts;
    // Storing a picture needs Linux. Here it is enough that the job counts as done.
    const publication = { completeClaimedImageJob: async ({ imageJobId }: { imageJobId: string }) => {
      await pool.query("UPDATE image_jobs SET status='completed', completed_at=now(), lease_owner=NULL, lease_expires_at=NULL WHERE id=$1", [imageJobId]);
      return { outcome: "completed" };
    } };
    await expect(runImageJob(pool, "photo-worker", 60, ports, publication as never)).resolves.toBe(true);
    return { requests, asked, sent: requests.map((request) => request.referencePhotos?.map((photo) => Buffer.from(photo.bytes).toString()) ?? null) };
  }
  /** The text model writes the prompt of the passage. */
  const write = (answer: { prompt: string; characters: { id: string; look: string }[] }) => runIllustrationPromptJob(pool, "photo-writer", 60,
    { refinePrompt: async (request) => ({ providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, metadata: {}, ...answer }) }, { recordIllustrationCost: async () => null }, providers());
  const refuse = (statusCode: number): Send => (request) => { if (request.referencePhotos) throw new ProviderHttpError(statusCode, null, "Input pictures are not supported."); return drawn(request); };

  it("are off until the campaign switches them on, and a save that does not know the setting keeps it", async () => {
    const f = await story(["Mira"]);
    await expect(application().getIllustrationConfig(f.scope)).resolves.toMatchObject({ referencePhotos: false, referencePhotoProblem: null });
    await f.draw();
    const job = await f.last(), { requests, asked } = await work();
    expect(job.reference_photos).toBeNull();
    expect(asked).toEqual([]);
    expect(Object.keys(requests[0]!).sort()).toEqual(["aspectRatio", "generationRevision", "idempotencyKey", "imageCount", "jobId", "model", "negativePrompt", "outputFormat", "ownerUserId", "prompt", "providerProfileId",
      "quality", "remoteJobId", "size"]);
    expect(requests[0]!.prompt).toBe(job.prompt);
    await expect(f.save({ referencePhotos: true })).resolves.toMatchObject({ referencePhotos: true });
    await expect(f.save()).resolves.toMatchObject({ referencePhotos: true });
    await expect(f.save({ referencePhotos: false })).resolves.toMatchObject({ referencePhotos: false });
  });

  it("go with the picture of the people who are in it, and the job keeps its own prompt", async () => {
    const f = await story(["Mira", "Tomas", "Ilse"], { referencePhotos: true }, "Tomas waves while Mira steadies the boat.");
    await f.draw();
    const { requests, sent } = await work();
    expect(sent).toEqual([[f.people.Tomas.portrait, f.people.Mira.portrait]]);
    expect(requests[0]!.prompt).toMatch(/Tomas: the person in image 1 \(hair: white beard\)[\s\S]*Mira: the person in image 2 \(hair: silver hair\)/u);
    expect(requests[0]!.prompt).toContain("Images 1 to 2 show who these people are.");
    const job = await f.last();
    expect(job).toMatchObject({ status: "completed", reference_photos: { version: 1, outcome: "sent" } });
    expect(job.prompt).not.toContain("image 1");
    await expect(f.problem()).resolves.toEqual([null, null]);
  });

  it("are planned the same way for a streamed passage, a written prompt, a library search and a new picture of a passage", async () => {
    const f = await story(["Mira", "Tomas"], { referencePhotos: true }), both = ["Mira", "Tomas"];
    const generation = (await pool.query<{ id: string }>(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status,requested_model)
      VALUES ($1,$2,$3,$4,3,'Wait','generating','fixture') RETURNING id`, [ownerUserId, f.scope.campaignId, textProviderId, crypto.randomUUID()])).rows[0]!.id;
    const setId = (await createProvisionalSet(pool, ownerUserId, f.scope.campaignId, generation))!;
    await createProvisionalSegment(pool, ownerUserId, f.scope.campaignId, generation, setId, segmentIllustrationText(`Mira and Tomas wait at the quay.${REST}`, 500)[0]!, await loadConfig(pool, ownerUserId, f.scope.campaignId), providers());
    await expect(f.planned()).resolves.toEqual(both);
    await work();

    await f.save({ sourcePolicy: "library_then_generate", matchingScope: "campaign" });
    await f.draw();
    while (await runIllustrationResolutionJob(pool, "photo-library", 60, providers())) { /* drain */ }
    expect(await f.jobs()).toHaveLength(2);
    await expect(f.planned()).resolves.toEqual(both);
    await work();

    await f.save({ segmentPromptMode: "ai_refined" });
    await f.draw();
    await write({ prompt: "Medium shot, one person. [C2] waits on a quay.", characters: [{ id: "C2", look: "a woman with silver hair" }] });
    // Only those whom the written prompt shows.
    await expect(f.planned()).resolves.toEqual(["Mira"]);
    expect((await work()).requests[0]!.prompt).toContain("The person in image 1, a woman with silver hair, waits on a quay.");

    const segment = (await pool.query<{ id: string; resolved_prompt: string }>("SELECT segments.id, segments.resolved_prompt FROM turn_illustration_segments segments JOIN image_jobs jobs ON jobs.segment_id=segments.id WHERE jobs.id=$1", [(await f.last()).id])).rows[0]!;
    await regenerateSegmentIllustration(pool, segment.id, { prompt: segment.resolved_prompt, variantIndex: 0 }, providers());
    expect(await f.jobs()).toHaveLength(4);
    await expect(f.planned()).resolves.toEqual(["Mira"]);
    await work();
  });

  it("go with a description that was written again, for people whom it words differently and people who are new in it", async () => {
    const f = await story(["Mira", "Tomas"], { referencePhotos: true, segmentPromptMode: "ai_refined" });
    await f.draw();
    await write({ prompt: "Medium shot, one person. [C2] waits on a quay.", characters: [{ id: "C2", look: "a woman with silver hair" }] });
    await work();
    const segmentId = (await pool.query<{ segment_id: string }>("SELECT segment_id FROM image_jobs WHERE id=$1", [(await f.last()).id])).rows[0]!.segment_id;
    const describe = (answer: { prompt: string; characters: { id: string; look: string }[] }) => describeSegmentIllustration(pool, segmentId, providers(),
      { refinePrompt: async (request) => ({ providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, metadata: {}, ...answer }) }, { recordIllustrationCost: async () => null });
    const picture = (request: Parameters<typeof regenerateSegmentIllustration>[2]) => regenerateSegmentIllustration(pool, segmentId, request, providers());

    const { segmentId: _segment, ...reworded } = await describe({ prompt: "[C2] waits on a quay.", characters: [{ id: "C2", look: "a lady whose hair is silver" }] });
    expect(reworded.describedPeople).toEqual([{ characterId: f.people.Mira.id, look: "a lady whose hair is silver" }]);
    await picture({ ...reworded, variantIndex: 0 });
    const first = await work();
    expect(first.sent).toEqual([[f.people.Mira.portrait]]);
    expect(first.requests[0]!.prompt).toContain("The person in image 1, a lady whose hair is silver, waits on a quay.");

    const { segmentId: _same, ...joined } = await describe({ prompt: "[C3] waits on a quay beside [C2].", characters: [{ id: "C3", look: "a man with a white beard" }, { id: "C2", look: "a woman with silver hair" }] });
    await picture({ ...joined, variantIndex: 0 });
    expect((await work()).sent).toEqual([[f.people.Tomas.portrait, f.people.Mira.portrait]]);

    // The words of the request can only point to people of this campaign.
    const other = await story(["Ilse"], { referencePhotos: true });
    await picture({ prompt: "A woman with red curls waits.", variantIndex: 0, describesPeople: true, describedPeople: [{ characterId: other.people.Ilse.id, look: "a woman with red curls" }] });
    await expect(f.planned()).resolves.toBeNull();
    await work();

    await f.save({ segmentPromptMode: "direct" });
    const { segmentId: _again, ...direct } = await describe({ prompt: "Not asked.", characters: [] });
    await picture({ ...direct, variantIndex: 0 });
    await expect(f.planned()).resolves.toEqual(["Mira", "Tomas"]);
  });

  it("are those of at most four people", async () => {
    const names: Name[] = ["Mira", "Tomas", "Ilse", "Oswin", "Berta", "Corin"], f = await story(names, { referencePhotos: true, segmentPromptMode: "ai_refined" });
    // C1 is the leader, who has no portrait here.
    const crowd = names.map((name, index) => ({ id: `C${index + 2}`, look: `a person with ${LOOKS[name]}` }));
    const draw = async () => { await f.draw(); await write({ prompt: `Wide shot, six people. ${crowd.map(({ id }) => `[${id}]`).join(", ")} wait on a quay.`, characters: crowd }); };
    await draw();
    await expect(f.planned()).resolves.toEqual(names.slice(0, 4));
    const first = await work(drawn, { limit: 16 });
    expect(first.sent).toEqual([names.slice(0, 4).map((name) => f.people[name].portrait)]);
    expect(first.requests[0]!.prompt).toMatch(/the person in image 4, a person with bald head, a person with grey bun, a person with green eyes wait/iu);
    // A model can take fewer. The others are then described in words, as before.
    await draw();
    const { requests, sent } = await work(drawn, { limit: 1 });
    expect(sent).toEqual([[f.people.Mira.portrait]]);
    expect(requests[0]!.prompt).toMatch(/The person in image 1, a person with silver hair, a person with white beard,/u);
  });

  it("never come from another campaign or another owner", async () => {
    const f = await story(["Mira"], { referencePhotos: true }), other = await story(["Tomas"], { referencePhotos: true });
    // The same character id with a portrait, but in another campaign.
    await pool.query("DELETE FROM campaign_cast_character_photos WHERE campaign_id=$1", [f.scope.campaignId]);
    await pool.query("INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source) VALUES($1,$2,$3,$4,'uploaded')", [ownerUserId, other.scope.campaignId, f.people.Mira.id, await asset()]);
    await f.draw();
    expect((await f.last()).reference_photos).toBeNull();
    expect((await work()).sent).toEqual([null]);

    await f.link("Mira", await asset());
    await f.draw();
    const job = await f.last(), stranger = (await pool.query<{ id: string }>("INSERT INTO users(display_name) VALUES ('Stranger') RETURNING id")).rows[0]!.id;
    const segmentId = (await pool.query<{ segment_id: string }>("SELECT segment_id FROM image_jobs WHERE id=$1", [job.id])).rows[0]!.segment_id;
    const plan = (owner: string) => withTransaction(pool, (client) => planReferencePhotos(client, { id: segmentId, ownerUserId: owner }, job.prompt));
    await expect(plan(ownerUserId)).resolves.toMatchObject({ people: [{ name: "Mira" }] });
    await expect(plan(stranger)).resolves.toBeNull();
    // A stored plan is not trusted either: a portrait that this campaign does not have stays here.
    await pool.query("UPDATE image_jobs SET reference_photos=jsonb_set(reference_photos,'{people,0,assetId}',to_jsonb($2::text)) WHERE id=$1", [job.id, other.people.Tomas.portrait]);
    expect((await work()).sent).toEqual([null]);
    await expect(f.problem()).resolves.toEqual(["unavailable", "unavailable"]);
  });

  it("leave the request as it is for a model that takes none", async () => {
    const f = await story(["Mira"]);
    await f.draw();
    const { requests: [before] } = await work();
    await f.save({ referencePhotos: true });
    await f.draw();
    const { requests, asked } = await work(drawn, { limit: 0 }), job = await f.last();
    const same = ({ jobId: _job, idempotencyKey: _key, ...request }: IllustrationImageExecutionRequest) => request;
    expect(requests.map(same)).toEqual([same(before!)]);
    expect(asked).toEqual([{ ownerUserId, providerProfileId: providerId, model: "photo-fixture" }]);
    expect(job).toMatchObject({ status: "completed", reference_photos: { outcome: "unsupported" } });
    await expect(f.problem()).resolves.toEqual(["unsupported", "unsupported"]);
    await f.save({ referencePhotos: false });
    expect((await f.problem())[0]).toBeNull();
  });

  it("are left out once when the provider refuses them, and not tried again until the settings are saved", async () => {
    const f = await story(["Mira"], { referencePhotos: true });
    await f.draw();
    const first = await work(refuse(400)), job = await f.last();
    expect(first.sent).toEqual([[f.people.Mira.portrait], null]);
    expect(Object.keys(first.requests[1]!)).not.toContain("referencePhotos");
    expect(first.requests[1]!.prompt).toBe(job.prompt);
    expect(job).toMatchObject({ status: "completed", attempts: 1, reference_photos: { outcome: "refused" } });
    await expect(f.problem()).resolves.toEqual(["refused", "refused"]);

    await f.draw();
    expect((await work(refuse(400))).sent).toEqual([null]);
    await expect(f.problem()).resolves.toEqual(["refused", "refused"]);
    await f.save();
    expect((await f.problem())[0]).toBeNull();
    await f.draw();
    expect((await work()).sent).toEqual([[f.people.Mira.portrait]]);
    await expect(f.problem()).resolves.toEqual([null, null]);
  });

  it("are not blamed for a refusal that also happens without them", async () => {
    const f = await story(["Mira"], { referencePhotos: true }), broken: Send = () => { throw new ProviderHttpError(400, null, "Unknown size."); };
    await f.draw();
    expect((await work(broken)).sent).toHaveLength(2);
    await f.again();
    expect((await work(broken)).sent).toEqual([null]);
    await pool.query("UPDATE image_jobs SET status='failed' WHERE campaign_id=$1", [f.scope.campaignId]);
    await expect(f.problem()).resolves.toEqual([null, null]);
    await f.draw();
    expect((await work()).sent).toEqual([[f.people.Mira.portrait]]);
  });

  it.each([[503, null], [429, null], [401, null], [500, 4]] as const)("go with the next attempt as well after status %i, also when the portrait was replaced since", async (status, limit) => {
    const f = await story(["Mira"], { referencePhotos: true });
    await f.draw();
    const portrait = f.people.Mira.portrait, first = await work(() => { throw new ProviderHttpError(status, null, "Later."); }, { limit });
    expect(first.sent).toEqual([[portrait]]);
    expect(await f.last()).toMatchObject({ reference_photos: { outcome: "planned" } });
    await f.link("Mira", await asset());
    await pool.query("UPDATE image_jobs SET status='queued', next_attempt_at=now() WHERE campaign_id=$1", [f.scope.campaignId]);
    const second = await work(drawn, { limit });
    expect(second.sent).toEqual([[portrait]]);
    expect(second.requests[0]!.prompt).toBe(first.requests[0]!.prompt);
  });

  it("take a server error for a refusal when only an attempt can tell what the server supports", async () => {
    const f = await story(["Mira"], { referencePhotos: true });
    await f.draw();
    expect((await work(refuse(500))).sent).toEqual([[f.people.Mira.portrait], null]);
  });

  it("change nothing for a portrait that Nexus makes by itself, which waits behind the passage and is tried again when the provider was not reached", async () => {
    const f = await story(["Mira"], { referencePhotos: true });
    await pool.query("UPDATE campaigns SET auto_photo_new_characters=true WHERE id=$1", [f.scope.campaignId]);
    await f.add("Berta");
    expect(await f.jobs()).toMatchObject([{ status: "queued", reference_photos: null }]);
    await f.draw();
    const [portrait, passage] = (await f.jobs()).map((job) => job.id);
    const first = await work(refuse(400));
    expect(first.requests.map((request) => request.jobId)).toEqual([passage, passage]);
    expect(first.sent).toEqual([[f.people.Mira.portrait], null]);
    const second = await work(() => { throw new ProviderDestinationNotAllowedError("dns"); });
    expect(second).toMatchObject({ requests: [{ jobId: portrait }], sent: [null], asked: [] });
    expect(Object.keys(second.requests[0]!)).not.toContain("referencePhotos");
    expect(await f.jobs()).toMatchObject([{ status: "queued", reference_photos: null }, { status: "completed", reference_photos: { outcome: "refused" } }]);
    await f.again();
    await expect(work()).resolves.toMatchObject({ requests: [{ jobId: portrait }], sent: [null] });
  });

  it("stay here when the campaign switches them off before the job is sent", async () => {
    const f = await story(["Mira"], { referencePhotos: true });
    await f.draw();
    await f.save({ referencePhotos: false });
    const { sent, asked } = await work();
    expect([sent, asked]).toEqual([[null], []]);
    await expect(f.problem()).resolves.toEqual([null, null]);
  });

  it("are never given to someone who looks the same", async () => {
    const f = await story(["Anna", "Berta"], { referencePhotos: true });
    await pool.query("UPDATE campaign_cast_character_photos SET superseded_at=clock_timestamp() WHERE campaign_id=$1 AND asset_id=$2", [f.scope.campaignId, f.people.Anna.portrait]);
    const onlyBerta = async (unreadable: string[] = []) => {
      const { requests, sent } = await work(drawn, { unreadable });
      expect(sent).toEqual([[f.people.Berta.portrait]]);
      expect(requests[0]!.prompt).toMatch(/Anna: hair: grey bun\.\sBerta: hair: grey bun\.[\s\S]*\n\nBerta is the person in image 1\. Image 1 shows/u);
    };
    await f.draw();
    await expect(f.planned()).resolves.toEqual(["Berta"]);
    expect((await f.last()).reference_photos!.others).toContainEqual({ name: "Anna", aliases: [], leads: false, look: "hair: grey bun" });
    await onlyBerta();
    // Anna has a portrait now, but it cannot be read when the picture is requested.
    await f.link("Anna", await asset());
    await f.draw();
    await expect(f.planned()).resolves.toEqual(["Anna", "Berta"]);
    await onlyBerta([f.people.Anna.portrait]);
  });

  it("do without a portrait that cannot be read", async () => {
    const f = await story(["Mira", "Tomas"], { referencePhotos: true });
    await f.draw();
    const { requests, sent } = await work(drawn, { unreadable: [f.people.Mira.portrait] });
    expect(sent).toEqual([[f.people.Tomas.portrait]]);
    expect(requests[0]!.prompt).toMatch(/Mira: hair: silver hair[\s\S]*Tomas: the person in image 1 \(hair: white beard\)/u);
    await f.draw();
    expect((await work(drawn, { unreadable: [f.people.Mira.portrait, f.people.Tomas.portrait] })).sent).toEqual([null]);
    await expect(f.problem()).resolves.toEqual(["unavailable", "unavailable"]);
    await f.draw();
    expect((await work(drawn, { limit: async () => { throw new Error("The models list is away."); } })).sent).toEqual([null]);
    await expect(f.problem()).resolves.toEqual(["unavailable", "unavailable"]);
  });

  it("keep their setting in a branch and in a campaign moved to another world version", async () => {
    const f = await story(["Mira"], { referencePhotos: true }), setting = async (campaignId: string) => (await application().getIllustrationConfig({ ownerUserId, campaignId })).referencePhotos;
    const branch = await branchCampaign(pool, f.scope.campaignId, { targetTurnNumber: 2, title: "Photo branch" });
    await expect(setting(branch.id)).resolves.toBe(true);
    const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: (await story([])).imported.worldVersionId }), preview = await previewCampaignWorldTransfer(pool, f.scope.campaignId, request);
    const moved = await transferCampaignWorld(pool, f.scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: crypto.randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
    await expect(setting(moved.targetCampaignId)).resolves.toBe(true);
  });

  it.skipIf(process.platform !== "linux")("travel from the asset storage to the server of the provider, small and without metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "reference-photos-")), received: { path: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
    let shade = 0;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", async () => {
        received.push({ path: request.url!, headers: request.headers, body: Buffer.concat(chunks) });
        const picture = await sharp({ create: { width: 1_600, height: 1_200, channels: 3, background: { r: 40 + (shade += 20), g: 80, b: 120 } } }).png().withExif({ IFD0: { Copyright: "Fixture Studio" } }).toBuffer();
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: picture.toString("base64") }] }));
      });
    });
    server.listen(0, "127.0.0.1");
    await Promise.all([once(server, "listening"), mkdir(`${root}/archives`), mkdir(`${root}/assets`)]);
    const publication = await createPrivateIllustrationAssetPublicationComposition(pool, { archiveRoot: `${root}/archives`, assetRoot: `${root}/assets` },
      { downloadArtifact: (input) => createIllustrationWorkerPorts(pool, providers()).artifactDownload.downloadArtifact(input) });
    try {
      const f = await story(["Mira"], { referencePhotos: true, providerProfileId: await provider("image", `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`) });
      const ports = { ...createIllustrationWorkerPorts(pool, providers()), referencePhotos: createReferencePhotoReader((request) => publication.readOriginalAsset(request)) };
      const run = async () => { await f.draw(); await runImageJob(pool, "photo-worker", 60, ports, publication.coordinator); return f.last(); };
      // The first portrait has no file. The picture is made without it, and becomes the portrait for the next one.
      expect(await run()).toMatchObject({ status: "completed", reference_photos: { outcome: "unavailable" } });
      await f.link("Mira", (await pool.query<{ asset_id: string }>("SELECT asset_id FROM turn_illustration_segment_assets variants JOIN turn_illustration_segments segments ON segments.id=variants.segment_id WHERE segments.campaign_id=$1", [f.scope.campaignId])).rows[0]!.asset_id);
      expect(await run()).toMatchObject({ status: "completed", reference_photos: { outcome: "sent" } });
      expect(received.map(({ path }) => path)).toEqual(["/v1/images/generations", "/v1/images/edits"]);
      const form = await new Response(new Uint8Array(received[1]!.body), { headers: { "content-type": received[1]!.headers["content-type"]! } }).formData();
      expect(String(form.get("prompt"))).toContain("Mira: the person in image 1 (hair: silver hair)");
      const photo = Buffer.from(await (form.get("image[]") as File).arrayBuffer()), metadata = await sharp(photo).metadata();
      expect(metadata).toMatchObject({ format: "jpeg", width: 1_024, height: 768 });
      expect(metadata.exif).toBeUndefined();
      await expect(publication.readOriginalAsset({ ownerUserId: crypto.randomUUID(), assetId: f.people.Mira.portrait, maximumBytes: 1_000_000 })).rejects.toThrow();
    } finally {
      await publication.close();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
