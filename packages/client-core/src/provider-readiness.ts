import type { ModelContextLimits, SafeProviderProfileView } from "@infinite-quest/contracts";
import { LEGACY_RESPONSE_FORMAT_IDENTITIES, effectiveSchemaPolicy, providerStreamingEnabled, findProviderOutputSchemaV2, responseFormatCapabilitySchema } from "@infinite-quest/contracts";

export type ProviderTimestampParser = (value: string) => number;

export type ProviderReadinessRole = "text" | "image" | "embedding";
export type ProviderInventoryStatus = "unknown" | "checking" | "available" | "unavailable";

export interface ProviderInventoryObservation {
  readonly profileId: string;
  readonly profileUpdatedAt?: string;
  readonly registryDigest?: string | null;
  readonly role: ProviderReadinessRole;
  readonly providerType: SafeProviderProfileView["providerType"];
  readonly baseUrl: string;
  readonly modelId: string;
  readonly status: ProviderInventoryStatus;
  readonly modelIds: readonly string[];
  readonly checkedAt: string | null;
  readonly responseFormatCapability?: SafeProviderProfileView["responseFormatCapability"];
  /** What the list said about the context of `modelId`. */
  readonly contextLimits?: ModelContextLimits;
}

export type ProviderReadinessState = "not-configured" | "checking" | "ready" | "unavailable";
export type ProviderReadinessCapabilityState = "not-applicable" | "unknown" | "advertised" | "expired" | "malformed" | "identity-mismatch" | "partial" | "unsupported" | "verified";

export interface ProviderReadinessResult {
  readonly role: ProviderReadinessRole;
  readonly state: ProviderReadinessState;
  readonly profileId: string | null;
  readonly health: "not-configured" | "unknown" | "healthy" | "unavailable";
  readonly inventory: "not-configured" | "unknown" | "checking" | "available" | "unavailable";
  readonly capability: ProviderReadinessCapabilityState;
}

function validTimestamp(value: unknown, parseTimestamp: ProviderTimestampParser): number | null {
  if (typeof value !== "string") return null;
  const timestamp = parseTimestamp(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

type Operation = NonNullable<SafeProviderProfileView["responseFormatCapability"]>["operations"][number];
type SchemaState = ProviderReadinessCapabilityState;
type SchemaCoverage = Readonly<{
  state: SchemaState;
  game: SchemaState;
  storyteller: SchemaState;
  operations: readonly (Operation & { state: SchemaState })[];
}>;

function operationState(
  row: Operation, advertisedAt: unknown, now: number, parseTimestamp: ProviderTimestampParser
): SchemaState {
  if (row.status === "unsupported") return "unsupported";
  if (row.reason === "expired") return "expired";
  if (row.status !== "verified") {
    const discovered = validTimestamp(advertisedAt, parseTimestamp);
    return discovered !== null && discovered <= now ? "advertised" : "unknown";
  }
  const schema = findProviderOutputSchemaV2(row.operation, row.schemaVersion);
  if (schema ? row.schemaHash !== schema.schemaHash : !matchesLegacySchema(row)) return "identity-mismatch";
  const verifiedAt = validTimestamp(row.verifiedAt, parseTimestamp);
  const expiresAt = validTimestamp(row.expiresAt, parseTimestamp);
  if (verifiedAt === null || expiresAt === null || verifiedAt > now || expiresAt <= verifiedAt) return "malformed";
  return expiresAt <= now ? "expired" : "verified";
}

function matchesLegacySchema(row: Operation): boolean {
  if (row.operation !== "story" && row.operation !== "choices" && row.operation !== "continuity_review") return false;
  const expected = LEGACY_RESPONSE_FORMAT_IDENTITIES[row.operation];
  return row.schemaVersion === expected.schemaVersion && row.schemaHash === expected.schemaHash;
}

/** Settings has no selected campaign. Assess each possible Play Mode against the server's enqueue requirements. */
export function assessProviderSchemas(
  capability: unknown, model: string, streaming: boolean, now: number, parseTimestamp: ProviderTimestampParser
): SchemaCoverage {
  const unavailable = (state: SchemaState): SchemaCoverage => ({ state, game: state, storyteller: state, operations: [] });
  if (capability == null) return unavailable("unknown");
  const parsed = responseFormatCapabilitySchema.safeParse(capability);
  if (!parsed.success || !Number.isFinite(now)) return unavailable("malformed");
  const value = parsed.data;
  if (value.model !== model) return unavailable("identity-mismatch");
  const operations = value.operations.map(row => ({
    ...row, state: operationState(row, value.advertisedAt, now, parseTimestamp)
  }));
  const story = operations.filter(row => row.operation === "story");
  if (!story.some(row => row.streaming === streaming)) return unavailable(story.length ? "identity-mismatch" : "unknown");
  const byKey = new Map(operations.map(row => [row.operation + (row.streaming ? ":stream" : ":nonstream"), row]));
  if (byKey.size !== operations.length) return unavailable("malformed");
  // Pre-existing V1 cards carried only the selected Story row. An older V2 card cannot prove full coverage.
  if (!value.requirements) {
    const row = story.find(item => item.streaming === streaming)!;
    const state = row.state === "verified" && !matchesLegacySchema(row) ? "partial" : row.state;
    return { state, game: state, storyteller: state, operations };
  }
  const forMode = (keys: readonly string[]): SchemaState => {
    if (!keys.includes("story:nonstream") || keys.includes("story:stream") !== streaming) return "identity-mismatch";
    const states = keys.map(key => byKey.get(key)?.state ?? "unknown");
    for (const state of ["malformed", "identity-mismatch", "unsupported", "expired", "unknown", "advertised"] as const) {
      if (states.includes(state)) return state;
    }
    if (streaming && byKey.get("story:stream")?.schemaHash !== byKey.get("story:nonstream")?.schemaHash) return "unknown";
    return "verified";
  };
  const game = forMode(value.requirements.game);
  const storyteller = forMode(value.requirements.storyteller);
  return { game, storyteller, state: game === storyteller ? game : "partial", operations };
}

export function matchingInventory(profile: SafeProviderProfileView, inventories: readonly ProviderInventoryObservation[]): ProviderInventoryObservation | undefined {
  // Observations are ordered oldest-to-newest; the last matching refresh is authoritative.
  for (let index = inventories.length - 1; index >= 0; index -= 1) {
    const item = inventories[index];
    if (item?.profileId === profile.id
      && (item.profileUpdatedAt === undefined || item.profileUpdatedAt === profile.updatedAt)
      && (item.registryDigest === undefined || item.registryDigest === (profile.responseFormatCapability?.expectedRegistryDigest ?? null))
      && item.role === profile.providerRole
      && item.providerType === profile.providerType
      && item.baseUrl === profile.baseUrl
      && item.modelId === profile.defaultModel) return item;
  }
  return undefined;
}

export function providerReadinessForRole(
  role: ProviderReadinessRole,
  profiles: readonly SafeProviderProfileView[],
  inventories: readonly ProviderInventoryObservation[],
  now: number,
  parseTimestamp: ProviderTimestampParser
): ProviderReadinessResult {
  if (!Number.isFinite(now)) return { role, state: "unavailable", profileId: null, health: "unknown", inventory: "unknown", capability: role === "text" ? "unknown" : "not-applicable" };
  const configured = profiles.filter((profile) => profile.providerRole === role);
  if (!configured.length) return { role, state: "not-configured", profileId: null, health: "not-configured", inventory: "not-configured", capability: role === "text" ? "unknown" : "not-applicable" };
  const profile = configured.find((candidate) => candidate.enabled && candidate.isDefault) || configured.find((candidate) => candidate.enabled);
  if (!profile) return { role, state: "unavailable", profileId: configured[0]?.id ?? null, health: "unavailable", inventory: "unavailable", capability: role === "text" ? "unknown" : "not-applicable" };

  const healthCheckedAt = profile.healthStatus === "healthy" ? validTimestamp(profile.lastHealthCheckAt, parseTimestamp) : null;
  const health = profile.healthStatus === "healthy" && healthCheckedAt !== null && healthCheckedAt <= now
    ? "healthy"
    : profile.healthStatus === "unavailable" || profile.healthStatus === "degraded" ? "unavailable" : "unknown";
  const inventory = matchingInventory(profile, inventories);
  let inventoryState: ProviderReadinessResult["inventory"] = "unknown";
  if (!profile.defaultModel.trim()) inventoryState = "unavailable";
  else if (inventory?.status === "checking") inventoryState = "checking";
  else if (inventory?.status === "unavailable") inventoryState = "unavailable";
  else if (inventory?.status === "available") {
    const checkedAt = validTimestamp(inventory.checkedAt, parseTimestamp);
    inventoryState = checkedAt !== null && checkedAt <= now && inventory.modelIds.includes(profile.defaultModel) ? "available" : "unavailable";
  }
  // Legacy JSON sends no schema, so there is nothing to verify.
  const needsSchemas = role === "text" && effectiveSchemaPolicy(profile.configuration) !== "legacy";
  const capability = !needsSchemas ? "not-applicable" : assessProviderSchemas(
    inventory?.responseFormatCapability ?? profile.responseFormatCapability, profile.defaultModel,
    providerStreamingEnabled(profile.configuration), now, parseTimestamp
  ).state;
  const capabilityReady = !needsSchemas || capability === "verified";
  const allReady = health === "healthy" && inventoryState === "available" && capabilityReady;
  const hasFailure = health === "unavailable" || inventoryState === "unavailable" || (role === "text" && ["advertised", "expired", "malformed", "identity-mismatch", "unsupported"].includes(capability));
  const state: ProviderReadinessState = allReady ? "ready" : !hasFailure && inventoryState === "checking" ? "checking" : "unavailable";
  return { role, state, profileId: profile.id, health, inventory: inventoryState, capability };
}
