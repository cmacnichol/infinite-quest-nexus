import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { SchemaVerification, SchemaVerificationV2 } from "@infinite-quest/contracts";
import { isNamedManifestModel } from "../../../packages/contracts/src/text-response-format.js";
import { acceptsResponseContracts, acceptsResponseContractsV1, textProviderCapabilities } from "../../../packages/contracts/src/text-provider-capabilities.js";
import { providerOutputSchemaOperationV2Schema } from "../../../packages/contracts/src/provider-output-schema.js";

const MAX_BYTES = 1_048_576;
const MAX_RECORDS = 1_000;
const MAX_DURATION_MS = 30 * 86_400_000;
const MAX_MODEL_LENGTH = 256;
const MAX_ROUTING_SLUGS = 64;
const MAX_ROUTING_SLUG_LENGTH = 128;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ROUTING_SLUG = /^[a-z0-9][a-z0-9._:/-]*$/i;
const ALLOWED_RECORD_KEYS = new Set([
  "version", "providerType", "endpointIdentity", "model", "routeConfigHash", "adapterProtocol", "operation", "schemaHash",
  "manifestUpstreamHash", "castEvidence", "streaming", "verifiedAt", "expiresAt", "providerRoutingSlugs", "nativeOpenTrackerObjects"
]);
export type SchemaVerificationRecord = SchemaVerification | SchemaVerificationV2;
export type SchemaVerificationFile = Readonly<{ records: readonly SchemaVerificationRecord[]; digest: string }>;
export type SchemaVerificationFileOptions = Readonly<{ now?: () => number }>;

function invalid(): never { throw new Error("TEXT_SCHEMA_VERIFICATION_FILE is invalid."); }
function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
function isConcreteModel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_MODEL_LENGTH && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) && !/(^|[/:@])(auto|default|preset)(?:$|[/:@])/i.test(value);
}
function isSha256Digest(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}
function readBounded(path: string): Buffer {
  let descriptor: number | undefined;
  try {
    const initial = statSync(path);
    if (!initial.isFile() || initial.size > MAX_BYTES) return invalid();
    descriptor = openSync(path, "r");
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_BYTES) return invalid();
    const bytes = Buffer.alloc(stat.size);
    if (readSync(descriptor, bytes, 0, bytes.length, 0) !== bytes.length || readSync(descriptor, Buffer.alloc(1), 0, 1, bytes.length) !== 0) return invalid();
    return bytes;
  } catch {
    return invalid();
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* configuration failure is already normalized */ }
    }
  }
}
function record(value: unknown, now: number): SchemaVerificationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const item = value as Record<string, unknown>;
  if (Object.keys(item).some(key => key !== "visibleAnswer" && !ALLOWED_RECORD_KEYS.has(key))
    || ("castEvidence" in item && (item.castEvidence !== true || item.operation !== "cast_discovery" || item.streaming !== false))
    || ("visibleAnswer" in item && item.visibleAnswer !== true)) return invalid();
  const v1Operation = item.operation === "story" || item.operation === "choices" || item.operation === "continuity_review";
  const v2Operation = providerOutputSchemaOperationV2Schema.safeParse(item.operation).success;
  if ((item.version !== 1 && item.version !== 2) || typeof item.providerType !== "string" || !acceptsResponseContracts(item.providerType)
    || (item.version === 1 && (item.adapterProtocol !== "text-schema-adapter-v1" || !v1Operation || !acceptsResponseContractsV1(item.providerType)))
    || (item.version === 2 && (item.adapterProtocol !== "text-schema-adapter-v2" || !v2Operation))
    || typeof item.streaming !== "boolean" || typeof item.nativeOpenTrackerObjects !== "boolean") return invalid();
  if (!isSha256Digest(item.endpointIdentity) || !isSha256Digest(item.routeConfigHash) || !isSha256Digest(item.schemaHash) || !isConcreteModel(item.model) || !isCanonicalTimestamp(item.verifiedAt) || !isCanonicalTimestamp(item.expiresAt)) return invalid();
  if (item.providerType === "manifest"
    ? !isNamedManifestModel(item.model) || item.visibleAnswer !== true || !isSha256Digest(item.manifestUpstreamHash)
    : "manifestUpstreamHash" in item) return invalid();
  if (!Array.isArray(item.providerRoutingSlugs) || item.providerRoutingSlugs.length > MAX_ROUTING_SLUGS || item.providerRoutingSlugs.some((slug) => typeof slug !== "string" || slug.length === 0 || slug.length > MAX_ROUTING_SLUG_LENGTH || !ROUTING_SLUG.test(slug)) || new Set(item.providerRoutingSlugs).size !== item.providerRoutingSlugs.length) return invalid();
  if (textProviderCapabilities(item.providerType)?.responseContracts?.routedBySlug !== (item.providerRoutingSlugs.length !== 0)) return invalid();
  const verifiedAt = Date.parse(item.verifiedAt), expiresAt = Date.parse(item.expiresAt);
  if (expiresAt <= verifiedAt || expiresAt - verifiedAt > MAX_DURATION_MS || verifiedAt > now) return invalid();
  return Object.freeze({
    version: item.version,
    ...(item.castEvidence === true ? { castEvidence: true } : {}),
    ...(item.visibleAnswer === true ? { visibleAnswer: true } : {}),
    ...(item.providerType === "manifest" ? { manifestUpstreamHash: item.manifestUpstreamHash } : {}),
    providerType: item.providerType,
    endpointIdentity: item.endpointIdentity,
    model: item.model,
    routeConfigHash: item.routeConfigHash,
    adapterProtocol: item.adapterProtocol,
    operation: item.operation,
    schemaHash: item.schemaHash,
    streaming: item.streaming,
    verifiedAt: item.verifiedAt,
    expiresAt: item.expiresAt,
    providerRoutingSlugs: Object.freeze([...item.providerRoutingSlugs]),
    nativeOpenTrackerObjects: item.nativeOpenTrackerObjects
  }) as SchemaVerificationRecord;
}
export function loadSchemaVerificationFile(path: string | undefined, options: SchemaVerificationFileOptions = {}): SchemaVerificationFile {
  if (!path) return Object.freeze({ records: Object.freeze([]), digest: createHash("sha256").update("").digest("hex") });
  const bytes = readBounded(path);
  let parsed: unknown; try { parsed = JSON.parse(bytes.toString("utf8")); } catch { return invalid(); }
  if (!Array.isArray(parsed) || parsed.length > MAX_RECORDS) return invalid();
  const now = options.now?.() ?? Date.now();
  if (!Number.isFinite(now)) return invalid();
  return Object.freeze({ records: Object.freeze(parsed.map((value) => record(value, now))), digest: createHash("sha256").update(bytes).digest("hex") });
}
