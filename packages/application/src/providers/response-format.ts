import type {
  ModelParameterAdvertisement,
  ResponseContractAdmission,
  ResponseContractProviderType,
  ResponseFormatEligibility,
  ResponseFormatEligibilityV2,
  ResponseSchemaOperation,
  ResponseSchemaOperationV2,
  SchemaVerification,
  SchemaVerificationV2,
  TextModelSelection,
  TextResponseFormatPolicy
} from "@infinite-quest/contracts";
import { isNamedManifestModel, modelParameterNames, openAiOutputSchemaVersions, openAiSchemaIssues, textProviderCapabilities } from "@infinite-quest/contracts";

/**
 * What a model's advertised parameters rule out before any verification record is consulted. The provider type's
 * capability declaration says whether a model list is the evidence and which parameters a model must advertise.
 */
function advertisementBlocks(providerType: ResponseContractProviderType, advertised: readonly string[] | null):
  { status: "unknown"; reason: "missing_metadata"; verification: null } | { status: "unsupported"; reason: "not_advertised"; verification: null } | null {
  const contracts = textProviderCapabilities(providerType)?.responseContracts;
  if (!contracts) return { status: "unsupported", reason: "not_advertised", verification: null };
  if (!advertised) return contracts.modelEvidence === "advertised_parameters" ? { status: "unknown", reason: "missing_metadata", verification: null } : null;
  return contracts.requiredAdvertisedParameters.every((parameter) => advertised.includes(parameter)) ? null : { status: "unsupported", reason: "not_advertised", verification: null };
}

export type ResponseFormatSelection = "legacy" | "json_object" | "json_schema" | "unavailable";
export type ResponseFormatEligibilityInput = Readonly<{
  advertisement: ModelParameterAdvertisement | null; providerType: ResponseContractProviderType;
  endpointIdentity: string; model: string; routeConfigHash: string; adapterProtocol: "text-schema-adapter-v1";
  apiRootIdentity?: string | undefined;
  operation: ResponseSchemaOperation; schemaHash: string; streaming: boolean; now: string; verifications: readonly SchemaVerification[];
  nativeOpenTrackerObjects?: boolean;
}>;

// Earlier Chat probes could accept reasoning alone. Keep probe provenance outside
// the immutable contract stored on a job, whose registry digest binds the file.
function verifiedAnswer<T extends SchemaVerification | SchemaVerificationV2>(record: T): boolean {
  if (record.providerType === "manifest") return record.version === 2 && record.visibleAnswer === true
    && isNamedManifestModel(record.model) && /^[a-f0-9]{64}$/.test(record.manifestUpstreamHash ?? "") && !record.providerRoutingSlugs.length;
  return (record.providerType !== "lmstudio" && record.providerType !== "openai_compatible") || record.visibleAnswer === true;
}

export function isExplicitResponseModel(model: string): boolean {
  return Boolean(model.trim()) && !/(^|[/:@])(auto|default|preset)(?:$|[/:@])/i.test(model.trim());
}

function matchesEndpoint(input: ResponseFormatEligibilityInput | ResponseFormatEligibilityV2Input, endpointIdentity: string): boolean {
  return endpointIdentity === input.endpointIdentity || ((input.providerType === "openai" || input.providerType === "openai_compatible" || input.providerType === "manifest")
    && endpointIdentity === input.apiRootIdentity);
}

export function resolveResponseFormatEligibility(input: ResponseFormatEligibilityInput): ResponseFormatEligibility {
  if (!isExplicitResponseModel(input.model) || !input.endpointIdentity.trim()) return { status: "unknown", reason: "unresolved_model", verification: null };
  const advertised = modelParameterNames(input.advertisement?.supportedParameters);
  const blocked = advertisementBlocks(input.providerType, advertised);
  if (blocked) return blocked;
  if (input.operation === "story" && input.nativeOpenTrackerObjects === false) return { status: "unsupported", reason: "schema_incompatible", verification: null };
  const matches = input.verifications.filter((verification) => verifiedAnswer(verification) && verification.providerType === input.providerType
    && matchesEndpoint(input, verification.endpointIdentity) && verification.model === input.model
    && verification.routeConfigHash === input.routeConfigHash && verification.adapterProtocol === input.adapterProtocol
    && verification.operation === input.operation && verification.schemaHash === input.schemaHash
    && verification.streaming === input.streaming && (input.operation !== "story" || verification.nativeOpenTrackerObjects));
  const matching = matches.find((verification) => Date.parse(verification.verifiedAt) <= Date.parse(input.now)
    && Date.parse(verification.expiresAt) > Date.parse(input.now));
  if (!matching) return { status: advertised ? "advertised" : "unknown", reason: matches.length ? "expired" : "missing_verification", verification: null };
  const { visibleAnswer: _provenance, ...verification } = matching;
  return { status: "verified", reason: "verified", verification: { ...verification, endpointIdentity: input.endpointIdentity } };
}

export function selectResponseFormat(policy: TextResponseFormatPolicy | undefined, eligibility: ResponseFormatEligibility): ResponseFormatSelection {
  if (policy === undefined || policy === "legacy") return "legacy";
  if (eligibility.status === "verified") return "json_schema";
  return policy === "required" ? "unavailable" : "json_object";
}

/**
 * Applies the product default only at a new-work boundary. Historical readers
 * continue to use selectResponseFormat(undefined, ...) and retain legacy mode.
 */
export function normalizeNewTextResponsePolicy(selection: TextModelSelection, policy: TextResponseFormatPolicy | undefined): "legacy" | "auto" | "required" {
  return selection.kind === "openrouter_preset" ? "required" : policy ?? "required";
}

/** Trusted OpenRouter preset selection intentionally has no model-inventory input. */
export function presetResponseAdmission(selection: TextModelSelection): ResponseContractAdmission {
  if (selection.kind !== "openrouter_preset") throw new Error("Preset response admission requires an OpenRouter preset selection.");
  return { mode: "json_schema", basis: "preset_trusted" };
}

export type ResponseFormatEligibilityV2Input = Readonly<{
  advertisement: ModelParameterAdvertisement | null; providerType: ResponseContractProviderType;
  endpointIdentity: string; model: string; routeConfigHash: string; adapterProtocol: "text-schema-adapter-v2";
  /** Server-derived versioned root of an OpenAI endpoint saved without its /v1 suffix. */
  apiRootIdentity?: string | undefined;
  operation: ResponseSchemaOperationV2; schemaHash: string; streaming: boolean; now: string; verifications: readonly SchemaVerificationV2[];
  nativeOpenTrackerObjects?: boolean;
}>;

/** Same exact tuple gate as v1, widened only through an explicit v2 record. */
export function resolveResponseFormatEligibilityV2(input: ResponseFormatEligibilityV2Input): ResponseFormatEligibilityV2 {
  if (input.providerType === "openai") {
    const candidate = openAiOutputSchemaVersions(input.operation).find(schema => schema.schemaHash === input.schemaHash);
    if (!candidate || openAiSchemaIssues(candidate.schema, { model: input.model }).length) {
      return { status: "unsupported", reason: "schema_incompatible", verification: null };
    }
  }
  if (!isExplicitResponseModel(input.model) || !input.endpointIdentity.trim()) return { status: "unknown", reason: "unresolved_model", verification: null };
  const advertised = modelParameterNames(input.advertisement?.supportedParameters);
  const blocked = advertisementBlocks(input.providerType, advertised);
  if (blocked) return blocked;
  if (input.operation === "story" && input.nativeOpenTrackerObjects === false) return { status: "unsupported", reason: "schema_incompatible", verification: null };
  const route = input.verifications.filter(verification => verifiedAnswer(verification) && verification.providerType === input.providerType
    && matchesEndpoint(input, verification.endpointIdentity) && verification.model === input.model
    && verification.routeConfigHash === input.routeConfigHash && verification.adapterProtocol === input.adapterProtocol);
  const current = (verification: SchemaVerificationV2) => Date.parse(verification.verifiedAt) <= Date.parse(input.now)
    && Date.parse(verification.expiresAt) > Date.parse(input.now);
  // Never compose a single required workflow from different upstreams behind one alias.
  if (input.providerType === "manifest" && new Set(route.filter(current).map(record => record.manifestUpstreamHash)).size > 1) {
    return { status: "unsupported", reason: "schema_incompatible", verification: null };
  }
  const matches = route.filter(verification => (input.operation !== "cast_discovery" || verification.castEvidence === true)
    && verification.operation === input.operation && verification.schemaHash === input.schemaHash
    && verification.streaming === input.streaming && (input.operation !== "story" || verification.nativeOpenTrackerObjects));
  const matching = matches.find(current);
  if (!matching) return { status: advertised ? "advertised" : "unknown", reason: matches.length ? "expired" : "missing_verification", verification: null };
  const { visibleAnswer: _provenance, castEvidence: _castEvidence, ...verification } = matching;
  // Keep the job bound to its configured endpoint hash, including on historical jobs.
  return { status: "verified", reason: "verified", verification: { ...verification, endpointIdentity: input.endpointIdentity } };
}

/** Selection-discriminated admission keeps preset trust separate from model evidence. */
export function resolveResponseContractAdmission(input: Readonly<{
  selection: TextModelSelection;
  advertisement?: ModelParameterAdvertisement | null;
  directEligibility?: () => ResponseFormatEligibilityV2;
}>): ResponseContractAdmission {
  if (input.selection.kind === "openrouter_preset") return presetResponseAdmission(input.selection);
  if (!input.directEligibility) throw new Error("Direct-model response admission requires capability verification.");
  const eligibility = input.directEligibility();
  if (eligibility.status !== "verified" || !eligibility.verification) throw Object.assign(new Error("The direct model does not have a verified response contract."), { code: "response_contract_unverified" });
  if (eligibility.verification.model !== input.selection.modelId) throw new Error("The direct-model verification does not match the selected model.");
  return { mode: "json_schema", basis: "model_verified", verification: { ...eligibility.verification, providerRoutingSlugs: [...eligibility.verification.providerRoutingSlugs] } };
}
