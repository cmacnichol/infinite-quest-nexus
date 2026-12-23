import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldContentSchema, worldImportRequestSchema, type WorldContent } from "../../packages/contracts/src/world-library.js";
import { loadPostgresChronicleGenerationAuthorityContext } from "../../packages/database/src/chronicle-generation-context.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { createPostgresSystemArchiveImportRepository } from "../../packages/database/src/system-archive-import-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { convertInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";
import { buildCampaignArchiveArtifact } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { createPortableImportExportComposition } from "../../services/runtime/src/portable-import-export-composition.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe.sequential : describe.skip;
const marker = "DESIGN-NOTE-MARKER";

integration("an imported Infinite Worlds original", () => {
  let pool: DatabasePool, ownerUserId: string, imported: ReturnType<typeof convertInfiniteWorldsWorld>;
  let worlds: ReturnType<typeof createPostgresWorldRepositoryAdapters>;

  /** Archives rebuild each world from a list of fields, so compare what this import depends on. */
  const kept = (value: unknown) => {
    const content = worldContentSchema.parse(value);
    return { sourceMaterial: content.sourceMaterial, characters: content.playableCharacters.map(({ id, name, characterText, profile }) => ({ id, name, characterText, profile })) };
  };
  const user = async (name: string) => (await pool.query<{ id: string }>("INSERT INTO users (display_name,status) VALUES ($1,'active') RETURNING id", [`${name} ${randomUUID()}`])).rows[0]!.id;
  const importWorld = async (owner: string, title = imported.title) => {
    const result = await worlds.transaction.command((transaction) => worlds.worlds.importWorld(transaction, { ownerUserId: owner },
      worldImportRequestSchema.parse({ sourceName: "export.json", worldExport: { ...imported, title } })));
    if (!result.ok) throw new Error(`The fixture world was not imported: ${JSON.stringify(result)}`);
    return result.value;
  };
  const createCampaign = async (owner: string, worldVersionId: string, selectedCharacterId = imported.content.playableCharacters[0]!.id) => {
    const result = await worlds.transaction.command((transaction) => worlds.campaigns.createCampaign(transaction, { ownerUserId: owner }, {
      worldVersionId, title: "Lanterns", storyLengthProfile: "standard", storyContextBudgetTokens: 32000, turnControlStyle: "flexible_action", selectedCharacterId
    }));
    if (!result.ok) throw new Error(`The campaign was not created: ${JSON.stringify(result)}`);
    return (await pool.query<{ id: string }>("SELECT id FROM campaigns WHERE world_version_id=$1", [worldVersionId])).rows[0]!.id;
  };

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    worlds = createPostgresWorldRepositoryAdapters(pool, { memory: { async autoEnableCampaignEmbedding() { return { enabled: false }; } } });
    imported = convertInfiniteWorldsWorld(JSON.parse(await readFile("tests/fixtures/infinite-worlds-export.json", "utf8")));
  });
  afterAll(async () => { await pool?.end(); });

  // First, because a System Archive needs an empty installation.
  it("survives a System Archive", async () => {
    const sourceOwner = await user("Source"), world = await importWorld(sourceOwner);
    const exporter = createPostgresSystemArchiveExportRepository(pool, { pageSize: 10, sourceApplicationVersion: "0.1.0" });
    const records = await exporter.withOwnerSnapshot({ ownerUserId: sourceOwner }, async (snapshot) => {
      const exported = [];
      for (const domain of ["worlds", "world-versions", "world-drafts"] as const) for await (const record of snapshot.streamDomain(domain)) exported.push(record);
      return exported;
    });
    for (const table of ["imports", "world_drafts", "world_versions", "worlds", "activity_events"]) await pool.query(`DELETE FROM ${table} WHERE owner_user_id=$1`, [sourceOwner]);
    await pool.query("DELETE FROM users WHERE id=$1", [sourceOwner]);
    const imports = createPostgresSystemArchiveImportRepository(pool);
    const destination = await imports.destinationFingerprint({ ownerUserId }, {});
    await imports.withAtomicImport({ ownerUserId }, { destination, ignore: {} }, async (transaction) => { await transaction.insertLogicalDomains(records); });
    const restored = await pool.query<{ content: unknown }>("SELECT content FROM world_versions WHERE world_id=$1 UNION ALL SELECT content FROM world_drafts WHERE world_id=$1", [world.worldId]);
    expect(restored.rows.map((row) => kept(row.content))).toEqual([kept(imported.content), kept(imported.content)]);
  });

  it("survives a World JSON round trip and an edit, and imports only once", async () => {
    const first = await importWorld(ownerUserId);
    expect(await importWorld(ownerUserId)).toMatchObject({ worldId: first.worldId, duplicate: true });
    const exported = await worlds.transaction.read((transaction) => worlds.worlds.exportWorld(transaction, { ownerUserId, worldId: first.worldId, worldVersionId: first.worldVersionId }));
    expect(kept(exported.content)).toEqual(kept(imported.content));
    expect(JSON.stringify(exported.content)).toContain(marker);

    const content: WorldContent = { ...worldContentSchema.parse(exported.content), world: { ...exported.content.world, tone: "Loud" } };
    const saved = await worlds.transaction.command((transaction) => worlds.worlds.updateWorldDraft(transaction, { ownerUserId, worldId: first.worldId }, { expectedRevision: 1, title: imported.title, content }));
    expect(saved.ok).toBe(true);
    const draft = await pool.query<{ content: unknown }>("SELECT content FROM world_drafts WHERE world_id=$1", [first.worldId]);
    expect(worldContentSchema.parse(draft.rows[0]!.content).world.tone).toBe("Loud");
    expect(kept(draft.rows[0]!.content)).toEqual(kept(imported.content));
  });

  it("starts a campaign whose story sees the character but not the design notes", async () => {
    const title = `Story ${randomUUID()}`, world = await importWorld(ownerUserId, title);
    const choices = await worlds.transaction.read((transaction) => worlds.campaigns.getWorldVersionPlayableCharacterSummary(transaction, { ownerUserId, worldVersionId: world.worldVersionId }));
    expect(choices.startingCastCandidates[0]).toMatchObject({ name: "Mira Vale", summary: expect.stringContaining("knows every lock and every debt") });
    const campaignId = await createCampaign(ownerUserId, world.worldVersionId);
    const scope = { ownerUserId, campaignId, worldVersionId: world.worldVersionId, operationKind: "append" as const, expectedTurnNumber: 1, query: "harbour council bargain" };
    const context = await withTransaction(pool, async (client) => {
      const { baseIdentity } = await resolveGenerationAuthoritySnapshot(client, { ...scope, baseIdentityVersion: "generation-base-v4" });
      return loadPostgresChronicleGenerationAuthorityContext(client, { ...scope, expectedBaseIdentity: baseIdentity as never });
    });
    // The planner selects records from this source by name. It never sends it whole; a unit test covers that selection.
    const { worldReferenceSource: _source, ...authority } = context.authority as Record<string, unknown>;
    const sent = JSON.stringify(authority);
    expect(sent).toContain("knows every lock and every debt");
    expect(sent).toContain("Lanterns never relight");
    expect(sent).not.toContain(marker);
  });

  it.skipIf(process.platform !== "linux")("survives a Campaign Archive", async () => {
    const root = await mkdtemp(join(tmpdir(), "iq-iw-original-"));
    let composition: Awaited<ReturnType<typeof createPortableImportExportComposition>> | undefined;
    try {
      const world = await importWorld(ownerUserId, `Archive ${randomUUID()}`), destinationOwner = await user("Destination");
      const artifact = await buildCampaignArchiveArtifact(pool, { async readOriginal() { throw new Error("This campaign has no pictures"); } }, {
        ownerUserId, campaignId: await createCampaign(ownerUserId, world.worldVersionId), archiveRoot: root,
        limits: { maxCompressedBytes: 10000000, maxUncompressedBytes: 50000000, maxEntries: 1000, maxManifestBytes: 1000000, maxJsonEntryBytes: 5000000, maxExpansionRatio: 100, maxOriginalImageBytes: 25000000 }
      });
      const bytes = await readFile(artifact.absolutePath);
      await Promise.all([mkdir(join(root, "imports")), mkdir(join(root, "assets"))]);
      composition = await createPortableImportExportComposition({
        pool, worlds: worlds.worlds, roots: { archiveRoot: join(root, "imports"), assetRoot: join(root, "assets") }, leaseOwner: "iw-original",
        provider: { async convertTemplate() { throw new Error("Archive import must not generate content"); } },
        targets: { async readTargetWorldVersion() { throw new Error("Embedded import must not reuse a target"); } },
        exports: { async buildCampaignArchive() { throw new Error("Not expected"); }, async buildWorldJson() { throw new Error("Not expected"); } }
      });
      const staged = await composition.stageInput({ owner: { ownerUserId: destinationOwner }, operationScopeId: `iw-original-${randomUUID()}`, leaseOwner: "iw-original-stage",
        expiresAt: new Date(Date.now() + 3600000).toISOString(), byteLength: bytes.byteLength, source: [bytes] });
      const preview = await composition.previewCampaignZip({ ownerUserId: destinationOwner, stagedInput: staged.stagedInput, kind: "campaign_zip", destination: { kind: "embedded", operation: "create_world" } });
      const result = await composition.commit({ ownerUserId: destinationOwner, kind: "campaign_zip", destination: preview.destination, previewHandle: preview.previewHandle, idempotencyKey: `iw-original-${randomUUID()}` });
      if (!("worldVersionId" in result.result)) throw new Error("The campaign import result is incomplete");
      const restored = await pool.query<{ content: unknown }>("SELECT content FROM world_versions WHERE id=$1 AND owner_user_id=$2", [result.result.worldVersionId, destinationOwner]);
      expect(kept(restored.rows[0]!.content)).toEqual(kept(imported.content));
    } finally {
      await composition?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
