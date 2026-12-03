import { z } from "zod";
import { CAMPAIGN_CHARACTER_MATCHING_SETTING_KEYS, CAMPAIGN_CHARACTER_TRACKING_SETTING_KEYS } from "./campaign-character-settings.js";
import { parsePortableCampaignCast, portableCampaignCastSchema, portableCastReferences, portableCastReceiptAssetIds, SUPPORTED_CAST_ARCHIVE_VERSIONS } from "./campaign-cast.js";

/** The enclosing campaign carries these markers even when its cast has never been initialized. */
export function validCampaignRosterAuthority(record: Record<string, unknown>, version: unknown): boolean {
  if (version !== 5 && version !== CHARACTER_TRACKING_CAMPAIGN_PAYLOAD_VERSION && version !== CHARACTER_MATCHING_CAMPAIGN_PAYLOAD_VERSION) {
    return !("firstAppearanceEligible" in record || "selectedCharacterWorldId" in record);
  }
  return typeof record.firstAppearanceEligible === "boolean" && z.uuid().nullable().safeParse(record.selectedCharacterWorldId).success;
}

/**
 * Campaign payload version that first carries character tracking data. Export emits it only when the campaign has
 * such data, so other archives keep version 5 byte for byte; earlier importers refuse 6 instead of dropping the data.
 */
export const CHARACTER_TRACKING_CAMPAIGN_PAYLOAD_VERSION = 6;
/**
 * Campaign payload version that first carries the matching setting and Non-character rules. Export emits it only when
 * either differs from its default; it also carries everything version 6 carries.
 */
export const CHARACTER_MATCHING_CAMPAIGN_PAYLOAD_VERSION = 7;
/** Campaign payload versions carried by a version-two manifest. */
export const CURRENT_CAMPAIGN_PAYLOAD_VERSIONS: readonly number[] = [4, 5, CHARACTER_TRACKING_CAMPAIGN_PAYLOAD_VERSION, CHARACTER_MATCHING_CAMPAIGN_PAYLOAD_VERSION];

const recordOf = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** True when a campaign payload carries a turn Point-of-View Character id, cast photos or a character tracking setting. */
export function campaignPayloadCarriesCharacterTracking(campaign: Record<string, unknown>): boolean {
  const turns = Array.isArray(campaign.turns) ? campaign.turns : [];
  const photos = recordOf(campaign.archiveRecords).castPhotos;
  const settings = recordOf(campaign.settings);
  return turns.some((turn) => { const pov = recordOf(turn).povCharacterId; return pov !== undefined && pov !== null; })
    || (photos !== undefined && photos !== null)
    || CAMPAIGN_CHARACTER_TRACKING_SETTING_KEYS.some((key) => key in settings);
}

/** True when a campaign payload carries the matching setting or Non-character rules key. */
export function campaignPayloadCarriesMatchingSettings(campaign: Record<string, unknown>): boolean {
  const settings = recordOf(campaign.settings);
  return CAMPAIGN_CHARACTER_MATCHING_SETTING_KEYS.some((key) => key in settings);
}

/**
 * Character tracking data is valid only in a version-6 or version-7 campaign payload, and matching settings only in
 * version 7; an older declaration carrying either is refused.
 */
export function assertCampaignPayloadCharacterTrackingVersion(campaign: Record<string, unknown>): void {
  const version = campaign.formatVersion;
  if (version !== CHARACTER_MATCHING_CAMPAIGN_PAYLOAD_VERSION && campaignPayloadCarriesMatchingSettings(campaign)
    || version !== CHARACTER_TRACKING_CAMPAIGN_PAYLOAD_VERSION && version !== CHARACTER_MATCHING_CAMPAIGN_PAYLOAD_VERSION
      && campaignPayloadCarriesCharacterTracking(campaign)) {
    throw new Error("campaign_archive_character_tracking_version_invalid");
  }
}

/** Shared preview/commit boundary for the optional versioned cast extension. */
export function validateCampaignArchiveCast(value: unknown, turns: ReadonlySet<string>, assets?: ReadonlySet<string>): void {
  if (value === undefined) return;
  if (value && typeof value === "object" && "formatVersion" in value && !SUPPORTED_CAST_ARCHIVE_VERSIONS.includes(value.formatVersion as number)) {
    throw new Error("cast_archive_version_unsupported");
  }
  const cast = parsePortableCampaignCast(value);
  if (portableCastReferences(cast).turns.some((id) => !turns.has(id))
    || assets && portableCastReceiptAssetIds(cast).some(id => !assets.has(id))) throw new Error("cast_archive_reference_invalid");
}

/** Every turn's optional Point-of-View Character id must be null or name a character in the archive cast. */
export function validateCampaignArchiveTurnPov(turns: readonly unknown[], cast: unknown): void {
  const castIds = new Set<string>(cast === undefined || cast === null ? [] : portableCampaignCastSchema.parse(cast).characters.map((person) => person.id));
  for (const turn of turns) {
    const pov = turn && typeof turn === "object" ? (turn as { povCharacterId?: unknown }).povCharacterId : undefined;
    if (pov === undefined || pov === null) continue;
    if (typeof pov !== "string" || !castIds.has(pov)) throw new Error("archive_format_invalid");
  }
}

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const SHA_256_PATTERN = /^[a-f0-9]{64}$/;
const requiredCampaignPayloads = ["campaign.json", "world.json", "chronicle.json", "assets/assets.json"] as const;

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizedArchivePath(path: string): string {
  return path.normalize("NFC").toLocaleLowerCase("en-US");
}

function validatePortableArchivePath(path: string, context: z.RefinementCtx): void {
  if (!path || path.includes("\\") || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    context.addIssue({ code: "custom", message: "Archive paths must be portable relative paths." });
    return;
  }

  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    context.addIssue({ code: "custom", message: "Archive paths cannot contain empty, current, or parent segments." });
  }
}

export function compactPortableAuthorityName(value: string): string {
  return value.normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]/gu, "");
}

export function isExcludedPortableMetadataKey(key: string): boolean {
  const canonical = key.normalize("NFKC");
  const normalized = canonical.toLocaleLowerCase("en-US");
  const compact = compactPortableAuthorityName(key);
  const semantic = canonical
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/gu, "_");
  return /(?:credential|secret|password|apikey|accesstoken|refreshtoken|authorization|authheader|cookie|privatekey)/u.test(compact)
    || /(?:provider|temporary|temp|signed|presigned|upload|download).*(?:url|uri|endpoint)/.test(normalized)
    || compact === "artifacturl"
    || /(?:local|cache|storage|file|temp).*(?:path|dir|directory|location)/.test(normalized)
    || /(?:embedding|thumbnail|raw.*provider.*response|provider.*response|private.*reasoning|reasoning.*private)/.test(normalized)
    || /(?:response|chain|lease|job|remote)/.test(normalized)
    || compact === "token"
    || /^(?:api|auth|bearer|provider|access|refresh|share|delivery|read|write|upload|download|session)token(?:hash|value|ciphertext)?$/u.test(compact)
    || compact.includes("capability")
    || /^(?:authorization|access|bearer|delivery|read|write|upload|download|share)grant$/u.test(compact)
    || /(?:^|_)(?:authorization|authentication|auth|oauth|access|bearer|delivery|read|write|upload|download|share|signed|presigned|temporary)_grant(?:_(?:hash|value|ciphertext))?$/u.test(semantic)
    || /^(?:nonce|authtag|bearer|session|sessionid|sessionkey)$/u.test(compact)
    || /^(?:credential|encryption|auth)(?:nonce|tag|material|keyversion)$/u.test(compact);
}

function isPortableMetadataValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPortableMetadataValue);
  return isPlainRecord(value) && Object.values(value).every(isPortableMetadataValue);
}

function canonicalizeArchiveValue(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) {
    const source = parentKey === "tags" || parentKey === "contentCategories"
      ? [...new Set(value)].sort((left, right) => String(left).localeCompare(String(right), "en-US"))
      : value;
    return source.map((item) => canonicalizeArchiveValue(item));
  }

  if (isPlainRecord(value)) {
    const result: PlainRecord = {};
    for (const key of Object.keys(value).sort((left, right) => left.localeCompare(right, "en-US"))) {
      const child = value[key];
      if (child !== undefined) result[key] = canonicalizeArchiveValue(child, key);
    }
    return result;
  }

  return value;
}

const boundedString = (maximum: number) => z.string().max(maximum);
const boundedStringArray = (maximum: number) => z.array(boundedString(maximum)).max(100);
const nonnegativeSafeInteger = z.number().int().min(0).max(MAX_SAFE_INTEGER);
const positiveSafeInteger = z.number().int().min(1).max(MAX_SAFE_INTEGER);

export const archiveTypeSchema = z.enum(["campaign", "system"]);
export const archiveSha256Schema = z.string().regex(SHA_256_PATTERN);
export const archivePathSchema = z.string().superRefine(validatePortableArchivePath);

export const archiveEntrySchema = z.object({
  path: archivePathSchema,
  logicalType: z.string().trim().min(1).max(100),
  mediaType: z.string().trim().min(1).max(200),
  byteLength: nonnegativeSafeInteger,
  sha256: archiveSha256Schema
}).strict();

export const archivePayloadSchema = z.object({
  kind: z.enum(["campaign", "world", "chronicle", "assets", "system", "records"]),
  path: archivePathSchema,
  formatVersion: positiveSafeInteger
}).strict();

export const archiveAssetBindingSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("world_cover"), worldId: z.uuid() }).strict(),
  z.object({ role: z.literal("world_version_asset"), worldId: z.uuid(), worldVersionId: z.uuid() }).strict(),
  z.object({ role: z.literal("campaign_asset"), campaignId: z.uuid() }).strict(),
  z.object({ role: z.literal("turn_illustration"), campaignId: z.uuid(), turnId: z.uuid() }).strict(),
  z.object({
    role: z.literal("illustration_segment_variant"),
    campaignId: z.uuid(),
    turnId: z.uuid(),
    segmentId: z.uuid(),
    variantIndex: nonnegativeSafeInteger
  }).strict(),
  z.object({ role: z.literal("imported_attachment"), campaignId: z.uuid(), turnId: z.uuid().nullable() }).strict(),
  z.object({
    role: z.literal("generation_context"),
    campaignId: z.uuid().nullable(),
    worldId: z.uuid().nullable(),
    worldVersionId: z.uuid().nullable(),
    turnId: z.uuid().nullable(),
    sourceContextId: z.uuid()
  }).strict()
]);

const portableTechnicalMetadataSchema = z.preprocess(
  (value) => {
    const sanitized = sanitizePortableMetadata(value);
    return isPlainRecord(sanitized) ? sanitized : undefined;
  },
  z.record(z.string(), z.unknown()).refine(
    (value) => isPlainRecord(value) && Object.values(value).every(isPortableMetadataValue),
    "Technical metadata must be a plain JSON record."
  )
);

export const archiveAssetRecordSchema = z.object({
  sourceAssetId: z.uuid(),
  contentHash: archiveSha256Schema,
  archivePath: archivePathSchema,
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  byteLength: nonnegativeSafeInteger,
  pixelWidth: positiveSafeInteger,
  pixelHeight: positiveSafeInteger,
  technicalMetadata: portableTechnicalMetadataSchema,
  library: z.object({
    title: boundedString(300),
    caption: boundedString(2_000),
    notes: boundedString(10_000),
    tags: boundedStringArray(100),
    origin: z.enum(["generated", "imported", "uploaded"]),
    reviewStatus: z.enum(["unreviewed", "eligible", "restricted", "blocked"]),
    reuseScope: z.enum(["private", "campaign", "world", "owner_library", "shared"]),
    automaticReuseEnabled: z.boolean(),
    contentCategories: boundedStringArray(100),
    favorite: z.boolean(),
    archivedAt: z.iso.datetime({ offset: true }).nullable()
  }).strict(),
  createdAt: z.iso.datetime({ offset: true }),
  bindings: z.array(archiveAssetBindingSchema)
}).strict();

export const archiveManifestV1Schema = z.object({
  format: z.literal("infinite-quest-archive"),
  formatVersion: z.literal(1),
  archiveType: archiveTypeSchema,
  createdAt: z.iso.datetime({ offset: true }),
  contentFingerprint: archiveSha256Schema,
  campaignId: z.uuid().optional(),
  worldId: z.uuid().optional(),
  worldVersionId: z.uuid().optional(),
  entries: z.array(archiveEntrySchema),
  payloads: z.array(archivePayloadSchema),
  assets: z.array(archiveAssetRecordSchema)
}).strict().superRefine((manifest, context) => {
  const paths = new Set<string>();
  for (const [index, entry] of manifest.entries.entries()) {
    const normalizedPath = normalizedArchivePath(entry.path);
    if (normalizedPath === "manifest.json") {
      context.addIssue({ code: "custom", path: ["entries", index, "path"], message: "manifest.json is not an archive entry." });
    }
    if (paths.has(normalizedPath)) {
      context.addIssue({ code: "custom", path: ["entries", index, "path"], message: "Archive entry paths must be unique after normalization." });
    }
    paths.add(normalizedPath);
  }

  for (const [index, payload] of manifest.payloads.entries()) {
    if (!paths.has(normalizedArchivePath(payload.path))) {
      context.addIssue({ code: "custom", path: ["payloads", index, "path"], message: "Every payload must be declared in entries." });
    }
  }

  const sourceAssetIds = new Set<string>();
  const assetsByPath = new Map<string, { index: number; asset: ArchiveAssetRecord }>();
  const archivePathsByHash = new Map<string, { index: number; path: string }>();
  for (const [index, asset] of manifest.assets.entries()) {
    const sourceAssetId = asset.sourceAssetId.toLocaleLowerCase("en-US");
    if (sourceAssetIds.has(sourceAssetId)) {
      context.addIssue({ code: "custom", path: ["assets", index, "sourceAssetId"], message: "Archive asset source identifiers must be unique." });
    }
    sourceAssetIds.add(sourceAssetId);

    const normalizedPath = normalizedArchivePath(asset.archivePath);
    const existingAtPath = assetsByPath.get(normalizedPath);
    if (existingAtPath && (
      existingAtPath.asset.archivePath !== asset.archivePath
      || existingAtPath.asset.contentHash !== asset.contentHash
      || existingAtPath.asset.byteLength !== asset.byteLength
      || existingAtPath.asset.mimeType !== asset.mimeType
      || existingAtPath.asset.pixelWidth !== asset.pixelWidth
      || existingAtPath.asset.pixelHeight !== asset.pixelHeight
    )) {
      context.addIssue({ code: "custom", path: ["assets", index, "archivePath"], message: "Archive assets sharing a normalized path must have identical original metadata." });
    } else if (!existingAtPath) {
      assetsByPath.set(normalizedPath, { index, asset });
    }

    const existingPathForHash = archivePathsByHash.get(asset.contentHash);
    if (existingPathForHash && existingPathForHash.path !== asset.archivePath) {
      context.addIssue({ code: "custom", path: ["assets", index, "contentHash"], message: "Each archive asset content hash must map to exactly one archive path." });
    } else if (!existingPathForHash) {
      archivePathsByHash.set(asset.contentHash, { index, path: asset.archivePath });
    }

    if (!paths.has(normalizedArchivePath(asset.archivePath))) {
      context.addIssue({ code: "custom", path: ["assets", index, "archivePath"], message: "Every asset must be declared in entries." });
    }
    if (manifest.archiveType === "system" && asset.bindings.length === 0 && asset.library.reuseScope !== "owner_library") {
      context.addIssue({ code: "custom", path: ["assets", index, "library", "reuseScope"], message: "Unbound System Archive assets must be owner-library assets." });
    }
  }

  if (manifest.archiveType === "campaign") {
    if (!manifest.campaignId || !manifest.worldId || !manifest.worldVersionId) {
      context.addIssue({ code: "custom", message: "Campaign manifests require campaign, world, and world version identifiers." });
    }

    const payloadPaths = manifest.payloads.map((payload) => normalizedArchivePath(payload.path)).sort();
    const expectedPaths = [...requiredCampaignPayloads].sort();
    if (payloadPaths.length !== expectedPaths.length || payloadPaths.some((path, index) => path !== expectedPaths[index])) {
      context.addIssue({ code: "custom", path: ["payloads"], message: "Campaign manifests require exactly the version-one campaign payload set." });
    }

    for (const [assetIndex, asset] of manifest.assets.entries()) {
      if (asset.bindings.length === 0) {
        context.addIssue({ code: "custom", path: ["assets", assetIndex, "bindings"], message: "Campaign archive assets require at least one binding." });
      }
      for (const [bindingIndex, binding] of asset.bindings.entries()) {
        const path = ["assets", assetIndex, "bindings", bindingIndex];
        if ("campaignId" in binding && binding.campaignId !== null && binding.campaignId !== manifest.campaignId) {
          context.addIssue({ code: "custom", path, message: "Asset campaign bindings must remain within the manifest campaign scope." });
        }
        if ("worldId" in binding && binding.worldId !== null && binding.worldId !== manifest.worldId) {
          context.addIssue({ code: "custom", path, message: "Asset world bindings must remain within the manifest world scope." });
        }
        if ("worldVersionId" in binding && binding.worldVersionId !== null && binding.worldVersionId !== manifest.worldVersionId) {
          context.addIssue({ code: "custom", path, message: "Asset world-version bindings must remain within the manifest world-version scope." });
        }
      }
    }
  }
});

/** Version two gates the new campaign-policy payload before an old reader can apply it. */
export const archiveManifestV2Schema = z.object({
  format: z.literal("infinite-quest-archive"),
  formatVersion: z.literal(2),
  archiveType: archiveTypeSchema,
  createdAt: z.iso.datetime({ offset: true }),
  contentFingerprint: archiveSha256Schema,
  campaignId: z.uuid().optional(),
  worldId: z.uuid().optional(),
  worldVersionId: z.uuid().optional(),
  entries: z.array(archiveEntrySchema),
  payloads: z.array(archivePayloadSchema),
  assets: z.array(archiveAssetRecordSchema)
}).strict().superRefine((manifest, context) => {
  // Keep the complete v1 integrity validator. Version two changes only the
  // declared campaign payload semantics; it must not relax archive safety.
  const baseAssets = manifest.assets.map((asset) => {
    const source = asset as unknown as Record<string, unknown>;
    const { authority: _authority, bindings, ...baseAsset } = source;
    return {
      ...baseAsset,
      bindings: Array.isArray(bindings)
        ? bindings.map((binding) => {
          const sourceBinding = binding as Record<string, unknown>;
          // System Archive v2 binds specialized illustration authority to the
          // record.  Its timestamp is not part of the common v1 binding
          // grammar, but remains on the outer v2 record after this integrity
          // projection has run.
          const { authority: _bindingAuthority, createdAt: _createdAt, ...baseBinding } = sourceBinding;
          return baseBinding;
        })
        : bindings
    };
  });
  const v1Integrity = archiveManifestV1Schema.safeParse({
    format: manifest.format,
    formatVersion: 1,
    archiveType: manifest.archiveType,
    createdAt: manifest.createdAt,
    contentFingerprint: manifest.contentFingerprint,
    campaignId: manifest.campaignId,
    worldId: manifest.worldId,
    worldVersionId: manifest.worldVersionId,
    entries: manifest.entries,
    payloads: manifest.payloads,
    assets: baseAssets
  });
  if (!v1Integrity.success) {
    for (const issue of v1Integrity.error.issues) {
      context.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  }
  if (manifest.archiveType !== "campaign") return;
  if (!manifest.campaignId || !manifest.worldId || !manifest.worldVersionId) {
    context.addIssue({ code: "custom", message: "Campaign manifests require campaign, world, and world version identifiers." });
  }
  const campaignPayload = manifest.payloads.find((payload) => payload.kind === "campaign" && payload.path === "campaign.json");
  if (!campaignPayload || !CURRENT_CAMPAIGN_PAYLOAD_VERSIONS.includes(campaignPayload.formatVersion)) {
    context.addIssue({ code: "custom", path: ["payloads"], message: "Version-two campaign manifests require campaign payload version four, five, six or seven." });
  }
});

export const archiveManifestSchema = z.union([archiveManifestV2Schema, archiveManifestV1Schema]);

export function sanitizePortableMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizePortableMetadata(item));
  if (!isPlainRecord(value)) return value;

  const sanitized: PlainRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (!isExcludedPortableMetadataKey(key)) sanitized[key] = sanitizePortableMetadata(child);
  }
  return sanitized;
}

export function canonicalArchiveJson(value: unknown): string {
  const json = JSON.stringify(canonicalizeArchiveValue(value));
  if (json === undefined) throw new TypeError("Archive values must be JSON-serializable.");
  return json;
}

export const campaignArchiveDestinationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("embedded") }).strict(),
  z.object({ kind: z.literal("existing_world_version"), worldVersionId: z.uuid() }).strict()
]);

export const campaignArchiveCommitRequestSchema = z.object({
  previewToken: z.string().min(40).max(200),
  destination: campaignArchiveDestinationSchema
}).strict();

const embeddedPreviewDestinationSchema = z.object({
  kind: z.literal("embedded"),
  operation: z.enum(["create_world", "reuse_world_version"]),
  worldId: z.uuid().nullable(),
  worldVersionId: z.uuid().nullable()
}).strict().superRefine((destination, context) => {
  const identifiersAreBothPresent = destination.worldId !== null && destination.worldVersionId !== null;
  const identifiersAreBothAbsent = destination.worldId === null && destination.worldVersionId === null;
  if ((destination.operation === "create_world" && !identifiersAreBothAbsent)
    || (destination.operation === "reuse_world_version" && !identifiersAreBothPresent)) {
    context.addIssue({ code: "custom", message: "Embedded destinations must match their declared operation." });
  }
});

const campaignArchivePreviewDestinationSchema = z.discriminatedUnion("kind", [
  embeddedPreviewDestinationSchema,
  z.object({
    kind: z.literal("existing_world_version"),
    operation: z.literal("attach_existing_world_version"),
    worldId: z.uuid(),
    worldVersionId: z.uuid()
  }).strict()
]);

export const campaignArchivePreviewResponseSchema = z.object({
  valid: z.literal(true),
  archiveType: z.literal("campaign"),
  formatVersion: z.literal(1),
  contentFingerprint: archiveSha256Schema,
  campaign: z.object({
    title: z.string().trim().min(1).max(200),
    sourceCampaignId: z.uuid(),
    acceptedTurnCount: nonnegativeSafeInteger,
    activeTurnNumber: nonnegativeSafeInteger,
    selectedCharacter: z.object({
      id: z.string().trim().min(1).max(200),
      name: z.string().trim().min(1).max(300)
    }).strict().nullable()
  }).strict(),
  world: z.object({
    title: z.string().trim().min(1).max(200),
    sourceWorldId: z.uuid(),
    sourceWorldVersionId: z.uuid(),
    versionNumber: positiveSafeInteger
  }).strict(),
  chronicle: z.object({ memoryCount: nonnegativeSafeInteger, summaryCount: nonnegativeSafeInteger }).strict(),
  assets: z.object({ originalCount: nonnegativeSafeInteger, totalBytes: nonnegativeSafeInteger }).strict(),
  destination: campaignArchivePreviewDestinationSchema,
  providerDataIncluded: z.literal(false),
  warnings: boundedStringArray(1_000),
  previewToken: z.string().min(40).max(200),
  expiresAt: z.iso.datetime({ offset: true })
}).strict().superRefine((preview, context) => {
  if (preview.campaign.activeTurnNumber > preview.campaign.acceptedTurnCount) {
    context.addIssue({ code: "custom", path: ["campaign", "activeTurnNumber"], message: "Active turn number cannot exceed accepted turns." });
  }
});

export const archiveErrorCodeSchema = z.enum([
  "archive-format-unrecognized",
  "archive-version-unsupported",
  "archive-entry-unsafe",
  "archive-entry-duplicate",
  "archive-limit-exceeded",
  "archive-checksum-mismatch",
  "archive-entry-missing",
  "archive-json-invalid",
  "archive-asset-invalid",
  "archive-asset-missing",
  "archive-world-mismatch",
  "archive-owner-count-unsupported",
  "archive-destination-not-empty",
  "archive-preview-stale",
  "archive-storage-insufficient",
  "system-import-in-progress",
  "archive-import-conflict",
  "archive-export-inconsistent"
]);

export type ArchiveAssetBinding = z.infer<typeof archiveAssetBindingSchema>;
export type ArchiveAssetRecord = z.infer<typeof archiveAssetRecordSchema>;
export type ArchiveEntry = z.infer<typeof archiveEntrySchema>;
export type ArchiveErrorCode = z.infer<typeof archiveErrorCodeSchema>;
export type ArchiveManifest = z.infer<typeof archiveManifestSchema>;
export type ArchivePayload = z.infer<typeof archivePayloadSchema>;
export type ArchiveType = z.infer<typeof archiveTypeSchema>;
export type CampaignArchiveCommitRequest = z.infer<typeof campaignArchiveCommitRequestSchema>;
export type CampaignArchiveDestination = z.infer<typeof campaignArchiveDestinationSchema>;
export type CampaignArchivePreviewResponse = z.infer<typeof campaignArchivePreviewResponseSchema>;
