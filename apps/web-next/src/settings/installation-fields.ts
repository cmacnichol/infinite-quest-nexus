import type { SettingsFieldDescriptor } from "@infinite-quest/contracts";
import { readableRangeValue } from "./instance-editor.js";

const LABELS: Readonly<Record<string, string>> = {
  workerPollIntervalMs: "Queue polling interval", textProviderConcurrency: "Text provider capacity", workerGenerationConcurrency: "Story generation capacity",
  archivePreviewTtlSeconds: "Import preview retention", systemArchiveArtifactTtlSeconds: "Archive download retention", systemArchiveUploadTtlSeconds: "Archive upload retention", systemArchiveChunkBytes: "Archive transfer chunk size",
  aiAuthoringJobsEnabled: "AI authoring jobs", aiStorySourceAuthoringEnabled: "Story source authoring", castEditingEnabled: "Character editing", castLifecycleEnabled: "Character merging", castDiscoveryEnabled: "Character discovery", castAutoMatchEnabled: "Automatic character matching", castContextEnabled: "Character context", castPresetsEnabled: "Character presets", castContextWithoutDiscoveryEnabled: "Character context without discovery", castBackfillEnabled: "Character history backfill",
  worldSharingEnabled: "World share links", systemArchiveEnabled: "System Archive", apiDefaultBodyLimitBytes: "Standard request size", apiImportBodyLimitBytes: "Import request size", apiAssetBodyLimitBytes: "Artwork request size", apiRateLimitWindowSeconds: "Request rate window", apiRateLimitProviderRequests: "Provider requests per window", apiRateLimitGenerationRequests: "Story requests per window", apiRateLimitImportRequests: "Import requests per window", apiConcurrencyProviderRequests: "Concurrent provider requests", apiConcurrencyImportRequests: "Concurrent imports"
};
const ARCHIVE_LABELS: Readonly<Record<string, string>> = {
  maxCompressedBytes: "Compressed size limit", maxUncompressedBytes: "Expanded size limit", maxEntries: "File count limit", maxExpansionRatio: "Expansion ratio limit", maxManifestBytes: "Manifest size limit", maxJsonEntryBytes: "JSON file size limit", maxOriginalImageBytes: "Original image size limit"
};
const EXPLANATIONS: Readonly<Record<string, string>> = {
  castLifecycleEnabled: "Requires Character editing. Allows merging and undoing merges, removing and restoring cast members, and promoting characters to a world draft.",
  workerPollIntervalMs: "How often workers look for queued jobs. Shorter intervals increase database polling.",
  textProviderConcurrency: "Shared text-provider slots used when character discovery is enabled. This lane is separate from per-worker story-generation capacity.",
  workerGenerationConcurrency: "Story jobs admitted simultaneously by each worker. More slots increase provider and database load.",
  apiRateLimitWindowSeconds: "Counts below apply together within this window. The complete rate tuple must be approved by deployment policy.",
  apiDefaultBodyLimitBytes: "Maximum standard API request payload; larger requests are rejected.",
  apiImportBodyLimitBytes: "Maximum import request payload. Archive expansion limits still apply independently.",
  apiAssetBodyLimitBytes: "Maximum artwork upload payload; does not select an image provider.",
  apiRateLimitProviderRequests: "Provider operations permitted per request-rate window.",
  apiRateLimitGenerationRequests: "Story-generation requests permitted per request-rate window.",
  apiRateLimitImportRequests: "Import requests permitted per request-rate window.",
  apiConcurrencyProviderRequests: "Provider API operations allowed in flight at once.",
  apiConcurrencyImportRequests: "Import API operations allowed in flight at once.",
  archivePreviewTtlSeconds: "How long an import preview remains available for confirmation.",
  systemArchiveArtifactTtlSeconds: "How long a completed System Archive download remains available.",
  systemArchiveUploadTtlSeconds: "How long a pending System Archive upload remains available.",
  systemArchiveChunkBytes: "Size of each archive transfer chunk. Larger chunks require more request memory.",
  logLevel: "Diagnostic verbosity after restart. More detailed logging increases output volume."
};

export function fieldLabel(field: SettingsFieldDescriptor): string {
  const [group, child] = field.key.split(".");
  return child ? `${group === "campaignArchiveLimits" ? "Campaign archive" : "System Archive"} · ${ARCHIVE_LABELS[child]}` : LABELS[field.key] ?? field.label;
}

export function fieldHelp(field: SettingsFieldDescriptor): string {
  const limit = field.lockReason === "deployment_disabled" ? "Blocked by deployment policy. Settings cannot enable this capability."
    : field.lockReason === "dependency_disabled" ? "Currently blocked by a disabled dependency. A saved preference will not bypass that dependency."
      : field.kind === "integer" && field.permittedRange ? `Permitted: ${readableRangeValue(field, field.permittedRange.min)} – ${readableRangeValue(field, field.permittedRange.max)}.` : "";
  return [EXPLANATIONS[field.key], limit].filter(Boolean).join(" ");
}
