import { z } from "zod";
import type { ResponseContractProviderType, ResponseContractV1ProviderType } from "./text-provider-capabilities.js";
import { findProviderOutputSchemaV2, getProviderOutputSchemaV2, providerOutputSchemaOperationV2Schema, stableJsonHash } from "./provider-output-schema.js";

export type TextResponseFormatPolicy = "legacy" | "auto" | "required";
export type ResponseSchemaOperation = "story" | "choices" | "continuity_review";
export type ModelParameterAdvertisement = Readonly<{ supportedParameters: readonly string[] | null; discoveredAt: string }>;
/** A malformed or absent gateway extension is unknown. An empty list explicitly advertises no parameters. */
export function modelParameterNames(value: unknown): string[] | null {
  return Array.isArray(value) && value.length <= 128
    && value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 128)
    ? [...new Set<string>(value)] : null;
}

export type SchemaVerification = Readonly<{
  version: 1; providerType: ResponseContractV1ProviderType; endpointIdentity: string; model: string;
  routeConfigHash: string; adapterProtocol: "text-schema-adapter-v1"; operation: ResponseSchemaOperation;
  schemaHash: string; streaming: boolean; verifiedAt: string; expiresAt: string;
  providerRoutingSlugs: readonly string[]; nativeOpenTrackerObjects: boolean;
  /** Probe provenance only, excluded from the frozen contract. */
  visibleAnswer?: true;
}>;
export type ResponseFormatEligibility = Readonly<{
  status: "verified" | "advertised" | "unsupported" | "unknown";
  reason: "verified" | "missing_metadata" | "not_advertised" | "missing_verification" | "expired" | "schema_incompatible" | "unresolved_model" | "discovery_unavailable";
  verification: SchemaVerification | null;
}>;

/** The configured model may be an alias. Pin both gateway response headers for the concrete route. */
export function manifestUpstreamHash(provider: string, model: string): string {
  return stableJsonHash({ provider, model });
}

export function isNamedManifestModel(model: string): boolean {
  return /^[a-z0-9_.:-]+\/[a-z0-9_./:-]+$/i.test(model) && !/(^|[/:@])(auto|default|preset)(?:$|[/:@])/i.test(model);
}

export function manifestSchemaPolicyIssue(model: string, policy: unknown): string | undefined {
  if (policy === "auto") return "Choose Legacy JSON or a verified named Manifest model with Required schemas.";
  if (policy === "required" && !isNamedManifestModel(model)) return "Manifest automatic routing requires Legacy JSON. Select a named provider/model for Required schemas.";
  return undefined;
}

/** Provider types that accept a version 2 response contract. */
export const responseContractProviderTypeSchema = z.enum(["openrouter", "openai_compatible", "lmstudio", "anthropic", "openai", "manifest"]) satisfies z.ZodType<ResponseContractProviderType>;

/** New-work admission is intentionally distinct from model verification evidence. */
export const responseContractAdmissionSchema = z.discriminatedUnion("basis", [
  z.object({ mode: z.literal("json_schema"), basis: z.literal("model_verified"), verification: z.object({
    version: z.literal(2), providerType: responseContractProviderTypeSchema, endpointIdentity: z.string().min(1),
    model: z.string().min(1), routeConfigHash: z.string().regex(/^[a-f0-9]{64}$/), adapterProtocol: z.literal("text-schema-adapter-v2"),
    operation: providerOutputSchemaOperationV2Schema, schemaHash: z.string().regex(/^[a-f0-9]{64}$/), streaming: z.boolean(),
    manifestUpstreamHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    verifiedAt: z.iso.datetime(), expiresAt: z.iso.datetime(), providerRoutingSlugs: z.array(z.string().min(1)).max(64), nativeOpenTrackerObjects: z.boolean()
  }).strict().refine(record => record.providerType === "manifest"
    ? !!record.manifestUpstreamHash && isNamedManifestModel(record.model) && !record.providerRoutingSlugs.length
    : record.manifestUpstreamHash === undefined) }).strict(),
  z.object({ mode: z.literal("json_schema"), basis: z.literal("preset_trusted") }).strict()
]);
export type ResponseContractAdmission = Readonly<z.infer<typeof responseContractAdmissionSchema>>;

export type ResponseSchemaOperationV2 = z.infer<typeof providerOutputSchemaOperationV2Schema>;

const schemaAdmissionFailure = z.object({
  code: z.enum(["required_response_schema_unverified", "required_response_schema_unsupported", "required_response_schema_inventory_unavailable"]),
  operation: providerOutputSchemaOperationV2Schema.optional()
});

/** Only known operations and static guidance can appear in the Story player. */
export function schemaAdmissionMessage(details: unknown): string | null {
  const result = schemaAdmissionFailure.safeParse(details);
  if (!result.success) return null;
  const operation = result.data.operation?.replaceAll("_", " ") ?? "this operation";
  switch (result.data.code) {
    case "required_response_schema_unverified":
      return `The selected model lacks current schema verification for ${operation} in the required delivery mode. Load matching records through TEXT_SCHEMA_VERIFICATION_FILE and restart the app, choose a verified model, or choose Legacy JSON under Structured output in the provider profile.`;
    case "required_response_schema_unsupported":
      return `The selected OpenRouter model does not advertise the structured output support required for ${operation}. Choose a verified model that supports structured output, or choose Legacy JSON under Structured output in the provider profile.`;
    case "required_response_schema_inventory_unavailable":
      return `OpenRouter model support for ${operation} could not be confirmed. Refresh the endpoint and select a listed model with verified structured output, or choose Legacy JSON under Structured output in the provider profile.`;
  }
}
export type SchemaVerificationV2 = Readonly<{
  manifestUpstreamHash?: string | undefined;
  version: 2; providerType: ResponseContractProviderType; endpointIdentity: string; model: string;
  routeConfigHash: string; adapterProtocol: "text-schema-adapter-v2"; operation: ResponseSchemaOperationV2;
  schemaHash: string; streaming: boolean; verifiedAt: string; expiresAt: string;
  providerRoutingSlugs: readonly string[]; nativeOpenTrackerObjects: boolean;
  /** Probe provenance only, excluded from the frozen contract. */
  visibleAnswer?: true;
  /** A synthetic cast result passed the identity, quotation, paragraph and observation checks. */
  castEvidence?: true;
}>;
export type ResponseFormatEligibilityV2 = Readonly<{
  status: "verified" | "advertised" | "unsupported" | "unknown";
  reason: "verified" | "missing_metadata" | "not_advertised" | "missing_verification" | "expired" | "schema_incompatible" | "unresolved_model" | "discovery_unavailable";
  verification: SchemaVerificationV2 | null;
}>;

export type ModelVerifiedResponseContractAuthority = Readonly<{
  providerType: ResponseContractProviderType;
  endpointIdentity: string;
  model: string;
  routeConfigHash: string;
}>;

/** Shared v2 evidence guard for queued policies and prepared invocation contracts. */
export function assertModelVerifiedResponseContractEvidence(input: Readonly<{
  verification: SchemaVerificationV2;
  authority: ModelVerifiedResponseContractAuthority;
  operation: ResponseSchemaOperationV2;
  streaming: boolean;
  schemaVersion: string;
}>): void {
  const { verification, authority, operation, streaming } = input;
  const catalog = getProviderOutputSchemaV2(operation, input.schemaVersion);
  if (verification.providerType !== authority.providerType || verification.endpointIdentity !== authority.endpointIdentity
    || verification.model !== authority.model || verification.routeConfigHash !== authority.routeConfigHash
    || verification.operation !== operation || verification.schemaHash !== catalog.schemaHash || verification.streaming !== streaming
    || (operation === "story" && !verification.nativeOpenTrackerObjects)) {
    throw new Error("Model verification does not bind the exact v2 response-contract authority and schema.");
  }
}

export const responseSchemaOperationSchema = z.enum(["story", "choices", "continuity_review"]);
export const responseInvocationKeySchema = z.enum([
  "story:stream", "story:nonstream", "choices:nonstream", "continuity_review:nonstream"
]);
export type ResponseInvocationKey = z.infer<typeof responseInvocationKeySchema>;
export const responseInvocationKeyV2Schema = z.enum([
  "story:stream", "story:nonstream", "choices:nonstream", "continuity_review:nonstream", "rpg_assessment:nonstream",
  "event_trigger_before:nonstream", "event_trigger_after:nonstream", "scene_coverage:nonstream", "event_coverage:nonstream",
  "cast_suggestion:nonstream", "cast_draft:nonstream", "supporting_character:nonstream", "world_outline:nonstream", "world_seed_character:nonstream", "standalone_character:nonstream", "character_organizer:nonstream",
  "source_extraction:nonstream", "source_synthesis:nonstream", "source_character:nonstream", "illustration_prompt_refinement:nonstream", "cast_discovery:nonstream"
]);
export type ResponseInvocationKeyV2 = z.infer<typeof responseInvocationKeyV2Schema>;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const protocolSchema = z.literal("text-schema-adapter-v1");
const commonPreparedContractSchema = z.object({
  version: z.literal(1), operation: responseSchemaOperationSchema, streaming: z.boolean(),
  forbidFormatFallback: z.literal(true)
});
export const preparedResponseContractSchema = z.discriminatedUnion("mode", [
  commonPreparedContractSchema.extend({ mode: z.literal("json_object") }).strict(),
  commonPreparedContractSchema.extend({
    mode: z.literal("json_schema"), schemaVersion: z.string().min(1).max(200), schemaHash: sha256Schema,
    schemaName: z.string().min(1).max(200), schema: z.record(z.string(), z.unknown()),
    providerRoutingSlugs: z.array(z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._/-]*$/i)).max(64), routeConfigHash: sha256Schema,
    adapterProtocol: protocolSchema
  }).strict()
]);
export type PreparedResponseContract = Readonly<z.infer<typeof preparedResponseContractSchema>>;
const preparedResponseContractV2SchemaShape = z.object({
  version: z.literal(2), mode: z.literal("json_schema"), admission: responseContractAdmissionSchema,
  operation: providerOutputSchemaOperationV2Schema, streaming: z.boolean(), forbidFormatFallback: z.literal(true),
  schemaVersion: z.string().min(1).max(200), schemaHash: sha256Schema, schemaName: z.string().min(1).max(200), schema: z.record(z.string(), z.unknown()),
  authority: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("model_verified"), providerProfileId: z.uuid(), providerType: responseContractProviderTypeSchema, endpointIdentity: z.string().min(1), model: z.string().min(1), providerConfigurationHash: sha256Schema, routeConfigHash: sha256Schema, verificationRegistryHash: sha256Schema }).strict(),
    z.object({ kind: z.literal("preset_trusted"), routeBasisHash: sha256Schema, planHash: sha256Schema }).strict()
  ])
}).strict();
export const preparedResponseContractV2Schema = preparedResponseContractV2SchemaShape.superRefine((value, context) => {
  if (value.admission.basis !== value.authority.kind) context.addIssue({ code: "custom", path: ["authority"], message: "Response-contract admission and authority must agree." });
  const catalog = findProviderOutputSchemaV2(value.operation, value.schemaVersion);
  if (!catalog || value.schemaName !== catalog.name || value.schemaHash !== catalog.schemaHash
    || value.schemaHash !== stableJsonHash(value.schema)) {
    context.addIssue({ code: "custom", path: ["schema"], message: "Prepared v2 contract must use the exact catalog schema." });
  }
  if (value.admission.basis === "model_verified" && value.authority.kind === "model_verified") {
    try {
      assertModelVerifiedResponseContractEvidence({
        verification: value.admission.verification,
        authority: value.authority,
        operation: value.operation,
        streaming: value.streaming,
        schemaVersion: value.schemaVersion
      });
    } catch {
      context.addIssue({ code: "custom", path: ["admission", "verification"], message: "Model verification must bind the exact v2 contract authority and schema." });
    }
  }
});
export type PreparedResponseContractV2 = Readonly<z.infer<typeof preparedResponseContractV2Schema>>;
export const responseFormatDiagnosticCodeSchema = z.enum([
  "provider_schema_unsupported", "provider_schema_invalid", "provider_route_unavailable", "provider_refusal"
]);
export type ResponseFormatDiagnosticCode = z.infer<typeof responseFormatDiagnosticCodeSchema>;
