import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { calculateContentFingerprint } from "../../packages/contracts/src/archives-node.js";
import { systemRecordEnvelopeSchema } from "../../packages/contracts/src/system-archives.js";
import { stageArchiveUpload } from "../../services/api/src/archive-io.js";
import { inspectSystemArchiveForPreview } from "../../services/runtime/src/system-archive-composition.js";
import { SystemArchivePreviewIndex } from "../../services/runtime/src/system-archive-preview-index.js";

const roots: string[] = [];
const ownerId = "11111111-1111-4111-8111-111111111111";
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const limits = {
  maxCompressedBytes: 1024 * 1024,
  maxUncompressedBytes: 2 * 1024 * 1024,
  maxEntries: 20,
  maxManifestBytes: 4 * 1024,
  maxJsonEntryBytes: 1024 * 1024 * 1024,
  maxExpansionRatio: 1_000,
  maxOriginalImageBytes: 1024 * 1024,
} as const;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function oversizedMetadataArchive(path: "system.json" | "assets/assets.json"): Promise<Buffer> {
  const system = JSON.stringify({
    formatVersion: 1,
    sourceInstallationId: ownerId,
    sourceOwnerCount: 1,
    sourceOwner: { sourceId: ownerId, displayName: "Initial owner" },
    records: [],
  });
  const assets = JSON.stringify({ formatVersion: 1, assets: [] });
  const payloads = new Map<string, Buffer>([
    ["system.json", Buffer.from(system, "utf8")],
    ["assets/assets.json", Buffer.from(assets, "utf8")],
  ]);
  const original = payloads.get(path)!;
  payloads.set(path, Buffer.concat([
    original,
    Buffer.alloc(limits.maxManifestBytes + 1 - original.byteLength, 0x20),
  ]));
  const entries = [...payloads].map(([entryPath, bytes]) => ({
    path: entryPath,
    logicalType: entryPath === "system.json" ? "system" : "assets",
    mediaType: "application/json",
    byteLength: bytes.byteLength,
    sha256: hash(bytes),
  }));
  const contentFingerprint = hash(JSON.stringify({
    originalAssetHashes: [],
    payloadHashes: entries.map((entry) => entry.sha256).sort(),
  }));
  const manifest = {
    format: "infinite-quest-archive",
    formatVersion: 1,
    archiveType: "system",
    createdAt: "2026-08-25T12:00:00.000Z",
    contentFingerprint,
    sourceApplication: "0.1.0",
    sourceMigration: "0079_resumable_system_archive_uploads",
    sourceInstallationId: ownerId,
    sourceOwnerCount: 1,
    sourceOwner: { sourceId: ownerId, displayName: "Initial owner" },
    omittedOperationalRows: 0,
    operationalOmissions: {
      generation: 0, illustration: 0, chronicle: 0, imports: 0, "system-archive": 0,
    },
    entries,
    payloads: entries.map((entry) => ({
      kind: entry.logicalType,
      path: entry.path,
      formatVersion: 1,
    })),
    assets: [],
  };
  const zip = new JSZip();
  for (const [entryPath, bytes] of payloads) zip.file(entryPath, bytes);
  zip.file("manifest.json", JSON.stringify(manifest));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function inspect(bytes: Buffer): Promise<unknown> {
  const root = await mkdtemp(join(tmpdir(), "infinitequest-system-preview-hardening-"));
  roots.push(root);
  await mkdir(root, { recursive: true });
  const staged = await stageArchiveUpload(Readable.from(bytes), root, limits);
  try {
    return await inspectSystemArchiveForPreview(staged, limits);
  } finally {
    await rm(staged.absolutePath, { force: true });
  }
}

async function versionedSystemArchive(
  manifestVersion: 1 | 2,
  payloadVersion: number,
  records: readonly unknown[] = [],
): Promise<Buffer> {
  const sourceOwner = payloadVersion === 1
    ? { sourceId: ownerId, displayName: "Initial owner" }
    : {
      sourceId: ownerId,
      displayName: "Initial owner",
      status: "active",
      settings: {},
      createdAt: "2026-08-25T12:00:00.000Z",
      updatedAt: "2026-08-25T12:00:00.000Z",
    };
  const payloads = new Map<string, Buffer>([
    ["system.json", Buffer.from(JSON.stringify({
      formatVersion: payloadVersion,
      sourceInstallationId: ownerId,
      sourceOwnerCount: 1,
      sourceOwner,
      records: [],
    }), "utf8")],
    ["assets/assets.json", Buffer.from(JSON.stringify({ formatVersion: payloadVersion, assets: [] }), "utf8")],
  ]);
  if (records.length > 0) {
    payloads.set("records/worlds/000000.ndjson", Buffer.from(`${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8"));
  }
  const entries = [...payloads].map(([path, bytes]) => ({
    path,
    logicalType: path === "system.json" ? "system" : path === "assets/assets.json" ? "assets" : "records",
    mediaType: path.endsWith(".ndjson") ? "application/x-ndjson" : "application/json",
    byteLength: bytes.byteLength,
    sha256: hash(bytes),
  }));
  const contentFingerprint = calculateContentFingerprint({
    payloadHashes: entries.map((entry) => entry.sha256),
    originalAssetHashes: [],
  });
  const manifest = {
    format: "infinite-quest-archive",
    formatVersion: manifestVersion,
    archiveType: "system",
    createdAt: "2026-08-25T12:00:00.000Z",
    contentFingerprint,
    sourceApplication: "0.1.0",
    sourceMigration: "0079_resumable_system_archive_uploads",
    sourceInstallationId: ownerId,
    sourceOwnerCount: 1,
    sourceOwner: { sourceId: ownerId, displayName: "Initial owner" },
    omittedOperationalRows: 0,
    operationalOmissions: {
      generation: 0, illustration: 0, chronicle: 0, imports: 0, "system-archive": 0,
    },
    entries,
    payloads: entries.map((entry) => ({
      kind: entry.logicalType,
      path: entry.path,
      formatVersion: payloadVersion,
    })),
    assets: [],
  };
  const zip = new JSZip();
  for (const [path, bytes] of payloads) zip.file(path, bytes);
  zip.file("manifest.json", JSON.stringify(manifest));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

describe("System Archive bounded preview metadata", () => {
  it.each(["system.json", "assets/assets.json"] as const)(
    "rejects oversized %s before allocating the configured 1 GiB generic JSON allowance",
    async (path) => {
      await expect(inspect(await oversizedMetadataArchive(path))).rejects.toMatchObject({
        code: "archive-limit-exceeded",
      });
    },
  );
});

describe("System Archive preview reader version admission", () => {
  it.each([
    [1, 1],
    [1, 2],
    [2, 3],
  ] as const)("accepts manifest v%s with payload v%s through the staged preview reader", async (manifestVersion, payloadVersion) => {
    await expect(inspect(await versionedSystemArchive(manifestVersion, payloadVersion))).resolves.toMatchObject({
      formatVersion: manifestVersion,
    });
  });

  it.each([
    [1, 3],
    [2, 1],
    [2, 2],
  ] as const)("rejects manifest v%s with payload v%s before returning a preview", async (manifestVersion, payloadVersion) => {
    await expect(inspect(await versionedSystemArchive(manifestVersion, payloadVersion))).rejects.toMatchObject({
      code: "archive-version-unsupported",
    });
  });

  it("rejects a v3 payload containing a v2 record before returning a preview", async () => {
    const worldId = randomUUID();
    const v2World = systemRecordEnvelopeSchema.parse({
      domain: "worlds",
      formatVersion: 2,
      sourceId: worldId,
      record: {
        sourceId: worldId,
        title: "Mixed record version world",
        status: "active",
        forkedFromWorldId: null,
        forkedFromWorldVersionId: null,
        createdAt: "2026-08-25T12:00:00.000Z",
        updatedAt: "2026-08-25T12:00:00.000Z",
        authority: { nextVersionNumber: 1, coverAssetId: null },
      },
    });

    await expect(inspect(await versionedSystemArchive(2, 3, [v2World]))).rejects.toMatchObject({
      code: "archive-json-invalid",
    });
  });

  it("rejects an unknown declared payload version before returning a preview", async () => {
    await expect(inspect(await versionedSystemArchive(2, 99))).rejects.toMatchObject({
      code: "archive-version-unsupported",
    });
  });
});

describe("System Archive governed relationship index", () => {
  it("keeps private relationship authority in a bounded process-local index", async () => {
    const prefix = "infinitequest-system-preview-index-";
    const before = new Set((await readdir(tmpdir())).filter((name) => name.startsWith(prefix)));
    const index = await SystemArchivePreviewIndex.create({ maximumRecords: 1 });
    try {
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      expect(() => index.add(
        { domain: "worlds", sourceId: "world-2", record: {} } as never,
        new Set(),
      )).toThrow(expect.objectContaining({ code: "archive-limit-exceeded" }));

      const during = new Set((await readdir(tmpdir())).filter((name) => name.startsWith(prefix)));
      expect(during).toEqual(before);
    } finally {
      await index.close();
    }
  });

  it("fails before retaining index values beyond the configured byte budget", async () => {
    const index = await SystemArchivePreviewIndex.create({
      maximumIndexedBytes: 300,
    });
    try {
      expect(() => index.add({
        domain: "worlds",
        sourceId: "world-authority-that-cannot-fit-inside-sixty-four-indexed-bytes",
        record: {},
      } as never, new Set())).toThrow(expect.objectContaining({
        code: "archive-limit-exceeded",
      }));
      expect(index.counts().worlds).toBe(0);
    } finally {
      await index.close();
    }
  });

  it("preserves the typed byte-limit failure while indexing asset bindings", async () => {
    const index = await SystemArchivePreviewIndex.create({ maximumIndexedBytes: 500 });
    try {
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      expect(() => index.validate([{
        sourceAssetId: "asset-1",
        bindings: [{ role: "world_cover", worldId: "world-1" }],
      }] as never)).toThrow(expect.objectContaining({
        code: "archive-limit-exceeded",
      }));
    } finally {
      await index.close();
    }
  });

  it("does not retain campaign-state JSON that relationship validation never reads", async () => {
    const index = await SystemArchivePreviewIndex.create({ maximumIndexedBytes: 1_100 });
    try {
      expect(() => index.add({
        domain: "campaign-state",
        sourceId: "campaign-1",
        record: {
          campaignId: "campaign-1",
          revision: 1,
          state: { narrative: "x".repeat(1_000_000) },
        },
      } as never, new Set())).not.toThrow();
      expect(index.counts()["campaign-state"]).toBe(1);
    } finally {
      await index.close();
    }
  });

  it("bounds relationship rows independently from the logical-record count", async () => {
    const index = await SystemArchivePreviewIndex.create({
      maximumRecords: 10,
      maximumRelationships: 1,
    });
    try {
      expect(() => index.add({
        domain: "world-versions",
        sourceId: "version-1",
        record: {
          worldId: "world-1",
          content: {
            entities: [],
            playableCharacters: [],
            relationships: [],
            defaults: { selectedCharacterId: null },
            assets: [{ assetId: "asset-1", role: "world_version_asset" }],
          },
        },
      } as never, new Set(["asset-1"]))).toThrow(expect.objectContaining({
        code: "archive-limit-exceeded",
      }));
    } finally {
      await index.close();
    }
  });

  it("drops all private relationship authority across a process restart boundary", async () => {
    const first = await SystemArchivePreviewIndex.create();
    first.add({ domain: "worlds", sourceId: "world-before-restart", record: {} } as never, new Set());
    expect(first.counts().worlds).toBe(1);
    await first.close();

    const restarted = await SystemArchivePreviewIndex.create();
    try {
      expect(restarted.counts().worlds).toBe(0);
      restarted.add({ domain: "worlds", sourceId: "world-after-restart", record: {} } as never, new Set());
      expect(restarted.counts().worlds).toBe(1);
    } finally {
      await restarted.close();
    }
  });
});

describe("System Archive preview restore keys", () => {
  const worldContent = {
    schemaVersion: 1,
    world: {
      title: "Restore-key world",
      genre: "",
      tone: "",
      premise: "",
      backgroundStory: "",
      firstAction: "",
      rules: "",
    },
    entities: [],
    relationships: [],
    playableCharacters: [],
    rpgStats: [],
    defaultTriggers: [],
    eventTriggers: [],
    assets: [],
    defaults: { selectedCharacterId: null, initialLocation: "" },
  };
  const noCharacterAuthority = {
    selectedCharacterId: null,
    characterSnapshot: null,
    characterProfile: null,
    characterProfileRevision: 0,
  };
  const worldDraftEnvelope = (sourceId: string, worldId: string) => systemRecordEnvelopeSchema.parse({
    domain: "world-drafts",
    formatVersion: 1,
    sourceId,
    record: {
      sourceId,
      worldId,
      basedOnWorldVersionId: null,
      title: "Restore-key draft",
      revision: 0,
      content: worldContent,
      createdAt: "2026-08-25T12:00:00.000Z",
      updatedAt: "2026-08-25T12:00:00.000Z",
    },
  });
  const currentState = (continuitySummary: string) => ({
    continuitySummary,
    openThreads: [],
    canonicalFacts: [],
    scratchpad: "",
    trackers: [],
    rpgStats: [],
    defaultTriggers: [],
    eventTriggers: [],
    pendingEventTriggers: [],
  });

  function addWorldVersion(
    index: SystemArchivePreviewIndex,
    worldId: string,
    versionId: string,
    versionNumber: number,
  ): void {
    index.add({
      domain: "world-versions",
      sourceId: versionId,
      record: { worldId, versionNumber, content: worldContent },
    } as never, new Set());
  }

  function addCampaign(
    index: SystemArchivePreviewIndex,
    campaignId: string,
    worldVersionId: string,
    activeTurnNumber = 0,
  ): void {
    index.add({
      domain: "campaigns",
      sourceId: campaignId,
      record: { worldVersionId, activeTurnNumber, ...noCharacterAuthority },
    } as never, new Set());
  }

  it("requires receipt-only cast photos to belong to the System Archive asset inventory", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const assetId = randomUUID(), characterId = randomUUID(), eventId = randomUUID(), campaignId = randomUUID();
      const record = { domain: "campaigns", sourceId: campaignId, record: { worldVersionId: randomUUID(), activeTurnNumber: 0,
        ...noCharacterAuthority, cast: { formatVersion: 6, revision: 1,
          characters: [{ id: characterId, origin: { kind: "manual" }, firstObservedTurn: 0 }],
          events: [{ id: eventId, effectiveTurnNumber: 0, revision: 1, commands: [], receipt: { result: { character: {
            photo: { assetId, source: "uploaded" }
          } } } }] } } };
      expect(() => index.add(record as never, new Set())).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
      expect(() => index.add(record as never, new Set([assetId]))).not.toThrow();
    } finally { await index.close(); }
  });

  it("rejects a campaign-scoped prompt whose campaign is absent from the archive", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const promptId = randomUUID();
      index.add(systemRecordEnvelopeSchema.parse({
        domain: "prompts",
        formatVersion: 1,
        sourceId: promptId,
        record: {
          sourceId: promptId,
          campaignId: randomUUID(),
          templateKey: "story_system",
          overrideText: "Campaign-specific guidance.",
          updatedAt: "2026-08-25T12:00:00.000Z",
        },
      }), new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects Chronicle memory turn authority from another campaign", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 1, content },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: "version-1", ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-2",
        record: { worldVersionId: "version-1", ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "turns", sourceId: "turn-1", record: { campaignId: "campaign-1", turnNumber: 1 },
      } as never, new Set());
      index.add({
        domain: "chronicle", sourceId: "memory-1",
        record: { campaignId: "campaign-2", kind: "memory", turnId: "turn-1", memoryKind: "turn_fiction" },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects a summary checkpoint beyond its campaign authority", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 1, content },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: "version-1", activeTurnNumber: 2, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "chronicle", sourceId: "checkpoint-1",
        record: {
          campaignId: "campaign-1",
          kind: "summary-checkpoint",
          throughTurn: 3,
          summaryKind: "campaign_continuity",
        },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects conflicting Original Assets declared as one world's cover", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());

      expect(() => index.validate([
        { sourceAssetId: "asset-1", bindings: [{ role: "world_cover", worldId: "world-1" }] },
        { sourceAssetId: "asset-2", bindings: [{ role: "world_cover", worldId: "world-1" }] },
      ] as never)).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
    } finally {
      await index.close();
    }
  });

  it("rejects a world-version binding absent from immutable version content", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const assetIds = new Set(["asset-expected", "asset-bound"]);
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, assetIds);
      index.add({
        domain: "world-versions",
        sourceId: "version-1",
        record: {
          worldId: "world-1",
          versionNumber: 1,
          content: {
            entities: [], relationships: [], playableCharacters: [],
            assets: [{ assetId: "asset-expected", role: "world_version_asset" }],
            defaults: { selectedCharacterId: null },
          },
        },
      } as never, assetIds);

      expect(() => index.validate([{
        sourceAssetId: "asset-bound",
        bindings: [{
          role: "world_version_asset",
          worldId: "world-1",
          worldVersionId: "version-1",
        }],
      }] as never)).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
    } finally {
      await index.close();
    }
  });

  it("accepts a version binding for an immutable world-cover content asset", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const assetIds = new Set(["asset-cover"]);
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, assetIds);
      index.add({
        domain: "world-versions",
        sourceId: "version-1",
        record: {
          worldId: "world-1",
          versionNumber: 1,
          content: {
            entities: [], relationships: [], playableCharacters: [],
            assets: [{ assetId: "asset-cover", role: "world_cover" }],
            defaults: { selectedCharacterId: null },
          },
        },
      } as never, assetIds);

      expect(() => index.validate([{
        sourceAssetId: "asset-cover",
        bindings: [{
          role: "world_version_asset",
          worldId: "world-1",
          worldVersionId: "version-1",
        }],
      }] as never)).not.toThrow();
    } finally {
      await index.close();
    }
  });

  it("rejects a duplicate binding in one Original Asset inventory", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 1, content },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: "version-1", activeTurnNumber: 0, ...noCharacterAuthority },
      } as never, new Set());

      expect(() => index.validate([{
        sourceAssetId: "asset-1",
        bindings: [
          { role: "campaign_asset", campaignId: "campaign-1" },
          { role: "campaign_asset", campaignId: "campaign-1" },
        ],
      }] as never)).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
    } finally {
      await index.close();
    }
  });

  it("rejects duplicate narration-correction revisions for one turn", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      index.add({
        domain: "turn-corrections", sourceId: "correction-1",
        record: { turnId: "turn-1", revision: 3 },
      } as never, new Set());

      expect(() => index.add({
        domain: "turn-corrections", sourceId: "correction-2",
        record: { turnId: "turn-1", revision: 3 },
      } as never, new Set())).toThrow(expect.objectContaining({
        code: "archive-json-invalid",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects duplicate world-version numbers within a world", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({
        domain: "world-versions",
        sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 3, content },
      } as never, new Set());
      expect(() => index.add({
        domain: "world-versions",
        sourceId: "version-2",
        record: { worldId: "world-1", versionNumber: 3, content },
      } as never, new Set())).toThrow(expect.objectContaining({ code: "archive-json-invalid" }));
    } finally {
      await index.close();
    }
  });

  it("rejects duplicate turn numbers within a campaign", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      index.add({
        domain: "turns",
        sourceId: randomUUID(),
        record: { campaignId: "campaign-1", turnNumber: 8 },
      } as never, new Set());
      expect(() => index.add({
        domain: "turns",
        sourceId: randomUUID(),
        record: { campaignId: "campaign-1", turnNumber: 8 },
      } as never, new Set())).toThrow(expect.objectContaining({ code: "archive-json-invalid" }));
    } finally {
      await index.close();
    }
  });

  it("rejects campaign-state authority whose source ID is not its campaign ID", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      expect(() => index.add({
        domain: "campaign-state",
        sourceId: "state-identity",
        record: { campaignId: "campaign-identity" },
      } as never, new Set())).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
    } finally {
      await index.close();
    }
  });

  it("rejects a world draft whose source ID is not its destination world ID", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const worldId = randomUUID();
      const sourceId = randomUUID();
      expect(() => index.add(
        worldDraftEnvelope(sourceId, worldId),
        new Set(),
      )).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
    } finally {
      await index.close();
    }
  });

  it("rejects a second world-draft source ID for the same destination restore key", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const worldId = randomUUID();
      index.add(worldDraftEnvelope(worldId, worldId), new Set());
      const secondSourceId = randomUUID();
      expect(() => index.add(
        worldDraftEnvelope(secondSourceId, worldId),
        new Set(),
      )).toThrow(expect.objectContaining({ code: "archive-world-mismatch" }));
    } finally {
      await index.close();
    }
  });

  it("rejects world-fork provenance whose source version belongs to another world", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({ domain: "worlds", sourceId: "world-2", record: {} } as never, new Set());
      index.add({
        domain: "worlds", sourceId: "world-3",
        record: { forkedFromWorldId: "world-1", forkedFromWorldVersionId: "version-2" },
      } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-2",
        record: { worldId: "world-2", versionNumber: 1, content },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("accepts a campaign-owned selected snapshot absent from the pinned world roster", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: {
          worldId: "world-1", versionNumber: 1,
          content: {
            entities: [], relationships: [], assets: [],
            playableCharacters: [{ id: "hero" }],
            defaults: { selectedCharacterId: "hero" },
          },
        },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: {
          worldVersionId: "version-1", activeTurnNumber: 0,
          selectedCharacterId: "missing", characterSnapshot: { id: "missing" },
          characterProfile: null, characterProfileRevision: 0,
        },
      } as never, new Set());

      expect(() => index.validate([])).not.toThrow();
    } finally {
      await index.close();
    }
  });

  it("rejects canonical-fact and import provenance outside their campaign authority", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 1, content },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: "version-1", activeTurnNumber: 1, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-2",
        record: { worldVersionId: "version-1", activeTurnNumber: 1, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "turns", sourceId: "turn-2",
        record: { campaignId: "campaign-2", turnNumber: 1 },
      } as never, new Set());
      index.add({
        domain: "canonical-facts", sourceId: "fact-1",
        record: {
          campaignId: "campaign-1", worldVersionId: "version-1",
          sourceTurnId: "turn-2", sourceStateEditId: null,
          sourceTurnNumber: 1, supersededByFactId: null,
        },
      } as never, new Set());
      index.add({
        domain: "imports", sourceId: "import-1",
        record: { campaignId: "missing-campaign" },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects canonical-fact authority whose historical world version is absent", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const content = {
        entities: [], relationships: [], playableCharacters: [], assets: [],
        defaults: { selectedCharacterId: null },
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 1, content },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: "version-1", activeTurnNumber: 1, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "turns", sourceId: "turn-1",
        record: { campaignId: "campaign-1", turnNumber: 1 },
      } as never, new Set());
      index.add({
        domain: "canonical-facts", sourceId: "fact-1",
        record: {
          campaignId: "campaign-1", worldVersionId: "missing-version",
          sourceTurnId: "turn-1", sourceStateEditId: null,
          sourceTurnNumber: 1, supersededByFactId: null,
        },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects a current character profile that disagrees with its declared revision history", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: {
          worldId: "world-1", versionNumber: 1,
          content: { ...worldContent, playableCharacters: [{ id: "hero" }] },
        },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: {
          worldVersionId: "version-1", activeTurnNumber: 0,
          selectedCharacterId: "hero", characterSnapshot: { id: "hero" },
          characterProfile: { name: "Current", profile: { unclassifiedNotes: "current" } },
          characterProfileRevision: 2,
        },
      } as never, new Set());
      index.add({
        domain: "campaign-history", sourceId: "profile-edit-2",
        record: {
          campaignId: "campaign-1", eventType: "character-profile-edit",
          content: JSON.stringify({
            revision: 2, previousProfile: null,
            nextProfile: { name: "Different", profile: { unclassifiedNotes: "history" } },
            editSource: "manual",
          }),
        },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("accepts current campaign state advanced by a normal accepted turn without a state edit", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const state = currentState("Accepted-turn authority");
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      addWorldVersion(index, "world-1", "version-1", 1);
      addCampaign(index, "campaign-1", "version-1", 1);
      index.add({
        domain: "turns", sourceId: "turn-1",
        record: { campaignId: "campaign-1", turnNumber: 1, stateSnapshotPrivate: state },
      } as never, new Set());
      index.add({
        domain: "campaign-state", sourceId: "campaign-1",
        record: { campaignId: "campaign-1", revision: 1, state },
      } as never, new Set());

      expect(() => index.validate([])).not.toThrow();
    } finally {
      await index.close();
    }
  });

  it("accepts current campaign state that exactly matches its same-revision edit", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const state = currentState("Matching edit authority");
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      addWorldVersion(index, "world-1", "version-1", 1);
      addCampaign(index, "campaign-1", "version-1");
      index.add({
        domain: "campaign-state", sourceId: "campaign-1",
        record: { campaignId: "campaign-1", revision: 2, state },
      } as never, new Set());
      index.add({
        domain: "campaign-history", sourceId: "state-edit-2",
        record: {
          campaignId: "campaign-1", eventType: "campaign-state-edit",
          content: JSON.stringify({
            effectiveTurnNumber: 0, revision: 2, stateSnapshot: state,
            changedFields: ["continuitySummary"],
          }),
        },
      } as never, new Set());

      expect(() => index.validate([])).not.toThrow();
    } finally {
      await index.close();
    }
  });

  it("rejects campaign state when an edit is genuinely newer than the current-state record", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const state = currentState("Stale current authority");
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      addWorldVersion(index, "world-1", "version-1", 1);
      addCampaign(index, "campaign-1", "version-1");
      index.add({
        domain: "campaign-state", sourceId: "campaign-1",
        record: { campaignId: "campaign-1", revision: 1, state },
      } as never, new Set());
      index.add({
        domain: "campaign-history", sourceId: "state-edit-2",
        record: {
          campaignId: "campaign-1", eventType: "campaign-state-edit",
          content: JSON.stringify({
            effectiveTurnNumber: 0, revision: 2,
            stateSnapshot: currentState("Newer edit authority"),
            changedFields: ["continuitySummary"],
          }),
        },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("accepts independent current-state row authority at the same revision as a state edit", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const currentState = {
        continuitySummary: "Current", openThreads: [], canonicalFacts: [],
        scratchpad: "Row-only state authority",
        trackers: [{ id: "state-row-sentinel", value: "exact" }],
        rpgStats: [], defaultTriggers: [], eventTriggers: [], pendingEventTriggers: [],
      };
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: "version-1",
        record: { worldId: "world-1", versionNumber: 1, content: worldContent },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: "version-1", activeTurnNumber: 0, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "campaign-state", sourceId: "campaign-1",
        record: { campaignId: "campaign-1", revision: 2, state: currentState },
      } as never, new Set());
      index.add({
        domain: "campaign-history", sourceId: "state-edit-2",
        record: {
          campaignId: "campaign-1", eventType: "campaign-state-edit",
          content: JSON.stringify({
            effectiveTurnNumber: 0, revision: 2,
            stateSnapshot: {
              ...currentState,
              scratchpad: "Historical edit authority",
              trackers: [],
            },
            changedFields: ["scratchpad", "trackers"],
          }),
        },
      } as never, new Set());

      expect(() => index.validate([])).not.toThrow();
    } finally {
      await index.close();
    }
  });

  it("rejects world migrations whose versions belong to different worlds", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const fromVersionId = randomUUID();
      const toVersionId = randomUUID();
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({ domain: "worlds", sourceId: "world-2", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: fromVersionId,
        record: { worldId: "world-1", versionNumber: 1, content: worldContent },
      } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: toVersionId,
        record: { worldId: "world-2", versionNumber: 1, content: worldContent },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: fromVersionId, activeTurnNumber: 0, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "campaign-history", sourceId: "migration-1",
        record: {
          campaignId: "campaign-1", eventType: "world-migration",
          content: JSON.stringify({
            fromWorldVersionId: fromVersionId, toWorldVersionId: toVersionId,
            note: "Invalid cross-world migration",
          }),
        },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("accepts distinct migration events that repeat the same valid version pair", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const fromVersionId = randomUUID();
      const toVersionId = randomUUID();
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: fromVersionId,
        record: { worldId: "world-1", versionNumber: 1, content: worldContent },
      } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: toVersionId,
        record: { worldId: "world-1", versionNumber: 2, content: worldContent },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: "campaign-1",
        record: { worldVersionId: toVersionId, activeTurnNumber: 0, ...noCharacterAuthority },
      } as never, new Set());
      for (const sourceId of ["migration-1", "migration-2"]) {
        index.add({
          domain: "campaign-history", sourceId,
          record: {
            campaignId: "campaign-1", eventType: "world-migration",
            content: JSON.stringify({
              fromWorldVersionId: fromVersionId, toWorldVersionId: toVersionId,
              note: sourceId,
            }),
          },
        } as never, new Set());
      }

      expect(() => index.validate([])).not.toThrow();
    } finally {
      await index.close();
    }
  });

  it("rejects a migration assigned to a campaign in an unrelated world", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const fromVersionId = randomUUID();
      const toVersionId = randomUUID();
      const unrelatedVersionId = randomUUID();
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({ domain: "worlds", sourceId: "world-2", record: {} } as never, new Set());
      addWorldVersion(index, "world-1", fromVersionId, 1);
      addWorldVersion(index, "world-1", toVersionId, 2);
      addWorldVersion(index, "world-2", unrelatedVersionId, 1);
      addCampaign(index, "campaign-2", unrelatedVersionId);
      index.add({
        domain: "campaign-history", sourceId: "migration-1",
        record: {
          campaignId: "campaign-2", eventType: "world-migration",
          content: JSON.stringify({
            fromWorldVersionId: fromVersionId, toWorldVersionId: toVersionId,
            note: "Cross-wired campaign authority",
          }),
        },
      } as never, new Set());

      expect(() => index.validate([])).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects a migration whose from/to version IDs are equal", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const versionId = randomUUID();
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      addWorldVersion(index, "world-1", versionId, 1);
      addCampaign(index, "campaign-1", versionId);

      expect(() => index.add({
        domain: "campaign-history", sourceId: "migration-1",
        record: {
          campaignId: "campaign-1", eventType: "world-migration",
          content: JSON.stringify({
            fromWorldVersionId: versionId, toWorldVersionId: versionId,
            note: "No-op migration",
          }),
        },
      } as never, new Set())).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it.each(["source", "target"] as const)(
    "rejects a transfer whose %s campaign belongs to an unrelated version world",
    async (crossWiredSide) => {
      const index = await SystemArchivePreviewIndex.create();
      try {
        const fromVersionId = randomUUID();
        const toVersionId = randomUUID();
        const sourceCampaignId = randomUUID();
        const targetCampaignId = randomUUID();
        index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
        index.add({ domain: "worlds", sourceId: "world-2", record: {} } as never, new Set());
        addWorldVersion(index, "world-1", fromVersionId, 1);
        addWorldVersion(index, "world-2", toVersionId, 1);
        addCampaign(
          index,
          sourceCampaignId,
          crossWiredSide === "source" ? toVersionId : fromVersionId,
        );
        addCampaign(
          index,
          targetCampaignId,
          crossWiredSide === "target" ? fromVersionId : toVersionId,
        );
        index.add({
          domain: "campaign-history", sourceId: "transfer-1",
          record: {
            campaignId: targetCampaignId, eventType: "world-transfer",
            content: JSON.stringify({
              sourceCampaignId, targetCampaignId,
              fromWorldVersionId: fromVersionId, toWorldVersionId: toVersionId,
              characterStrategy: "preserve_source", stateStrategy: "preserve",
              targetDefaultsPolicy: "retain_source", sourceFingerprint: "f".repeat(64),
              warnings: [], note: "Cross-wired transfer campaign",
            }),
          },
        } as never, new Set());

        expect(() => index.validate([])).toThrow(expect.objectContaining({
          code: "archive-world-mismatch",
        }));
      } finally {
        await index.close();
      }
    },
  );

  it("rejects a transfer whose from/to version IDs are equal", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const versionId = randomUUID();
      const sourceCampaignId = randomUUID();
      const targetCampaignId = randomUUID();
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      addWorldVersion(index, "world-1", versionId, 1);
      addCampaign(index, sourceCampaignId, versionId);
      addCampaign(index, targetCampaignId, versionId);

      expect(() => index.add({
        domain: "campaign-history", sourceId: "transfer-1",
        record: {
          campaignId: targetCampaignId, eventType: "world-transfer",
          content: JSON.stringify({
            sourceCampaignId, targetCampaignId,
            fromWorldVersionId: versionId, toWorldVersionId: versionId,
            characterStrategy: "preserve_source", stateStrategy: "preserve",
            targetDefaultsPolicy: "retain_source", sourceFingerprint: "f".repeat(64),
            warnings: [], note: "No-op transfer",
          }),
        },
      } as never, new Set())).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });

  it("rejects a transfer envelope not scoped to COALESCE(target, source) campaign authority", async () => {
    const index = await SystemArchivePreviewIndex.create();
    try {
      const versionId = randomUUID();
      const sourceCampaignId = randomUUID();
      const targetCampaignId = randomUUID();
      index.add({ domain: "worlds", sourceId: "world-1", record: {} } as never, new Set());
      index.add({
        domain: "world-versions", sourceId: versionId,
        record: { worldId: "world-1", versionNumber: 1, content: worldContent },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: sourceCampaignId,
        record: { worldVersionId: versionId, activeTurnNumber: 0, ...noCharacterAuthority },
      } as never, new Set());
      index.add({
        domain: "campaigns", sourceId: targetCampaignId,
        record: { worldVersionId: versionId, activeTurnNumber: 0, ...noCharacterAuthority },
      } as never, new Set());
      expect(() => index.add({
          domain: "campaign-history", sourceId: "transfer-1",
          record: {
            campaignId: sourceCampaignId, eventType: "world-transfer",
            content: JSON.stringify({
              sourceCampaignId, targetCampaignId,
              fromWorldVersionId: versionId, toWorldVersionId: versionId,
              characterStrategy: "preserve_source", stateStrategy: "preserve",
              targetDefaultsPolicy: "retain_source", sourceFingerprint: "f".repeat(64),
              warnings: [], note: "Envelope must belong to the target campaign",
            }),
          },
        } as never, new Set())).toThrow(expect.objectContaining({
        code: "archive-world-mismatch",
      }));
    } finally {
      await index.close();
    }
  });
});
