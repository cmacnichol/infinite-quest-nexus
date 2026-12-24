import { manifestRoutingSchema, type ManifestRouting } from "../../contracts/src/manifest-routing.js";
import { projectProviderFailureEvidence, openRouterErrorTypeSchema, type OpenRouterErrorType, type ProviderFailureEvidenceV1 } from "../../contracts/src/provider-failure.js";
import {
  preparedResponseContractSchema,
  preparedResponseContractV2Schema,
  type PreparedResponseContract,
  type PreparedResponseContractV2,
  type ResponseFormatDiagnosticCode
} from "../../contracts/src/text-response-format.js";
import { Ajv } from "ajv";
import { decodeOpenAiWireOutput, getProviderOutputSchemaV2, isOpenAiWireSchemaVersion, originalProviderSchemaVersion } from "../../contracts/src/provider-output-schema.js";
import { permanentProviderRejection, rejectionSummary } from "./provider-failure-diagnostics.js";
import { getProviderOutputSchema } from "./provider-output-schema.js";
import type { PhysicalAttemptUsage } from "./preset-route-execution.js";
import { sha256, stableStringify } from "../../domain/src/text.js";

export type AnyPreparedResponseContract = PreparedResponseContract | PreparedResponseContractV2;
export { type PreparedResponseContract, type PreparedResponseContractV2, type ResponseFormatDiagnosticCode };

// Compile only immutable catalog schemas. Ajv caches validators by schema identity.
const openAiValidator = new Ajv({ strict: false, strictNumbers: true, ownProperties: true });

/** Shared by Chat Completions and Responses, only after a complete, non-refused answer. */
export function openAiContractContent(contract: AnyPreparedResponseContract | undefined, content: string): string {
  if (contract?.version !== 2) return content;
  const native = contract.authority.kind === "model_verified" && contract.authority.providerType === "openai";
  if (!native && !isOpenAiWireSchemaVersion(contract.schemaVersion)) return content;
  const { operation, schemaVersion } = contract;
  const wire = getProviderOutputSchemaV2(operation, schemaVersion);
  const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(schemaVersion));
  let value: unknown;
  try { value = JSON.parse(content); } catch { throw new Error("The strict response is not JSON."); }
  // The decoder bounds recursion and rejects repeated keys before validation.
  const decoded = decodeOpenAiWireOutput(operation, schemaVersion, value);
  if (!openAiValidator.validate(wire.schema, value) || !openAiValidator.validate(original.schema, decoded)) {
    throw new Error("The strict response violates its wire or original schema.");
  }
  return JSON.stringify(decoded);
}

/**
 * The server answered, and said that it did not enforce the schema. The stored diagnostic of such a response is
 * `provider_schema_unsupported`, because the database accepts a closed list. This code carries the reason itself.
 */
export const SCHEMA_NOT_ENFORCED_CODE = "provider_schema_not_enforced";

/** Private transport evidence for durable recovery; the message never contains provider text. */
export class PreparedResponseContractError extends Error {
  readonly manifestRouting?: ManifestRouting;
  readonly providerFailure?: ProviderFailureEvidenceV1;
  readonly openRouterErrorType: OpenRouterErrorType | null;
  readonly preparedRequest: Readonly<{ body: string; payloadHash: string }>;
  readonly responseId: string | null;
  readonly returnedModel: string | null;
  readonly returnedProviderRoute: string | null;
  readonly partialContent: string;
  readonly diagnosticCode: ResponseFormatDiagnosticCode | null;
  readonly observedUsage: PhysicalAttemptUsage;
  readonly observedReportedCost: Readonly<{ amount: string; currency: string }> | null;

  constructor(error: unknown, preparedRequest: Readonly<{ body: string; payloadHash: string }>, details: {
    responseId?: string | null; returnedModel?: string | null; returnedProviderRoute?: string | null;
    partialContent?: string; diagnosticCode?: ResponseFormatDiagnosticCode | null;
    providerFailure?: ProviderFailureEvidenceV1;
    openRouterErrorType?: OpenRouterErrorType | null;
    observedUsage?: PhysicalAttemptUsage;
    observedReportedCost?: Readonly<{ amount: string; currency: string }> | null;
  } = {}) {
    const providerFailure = projectProviderFailureEvidence(details.providerFailure ?? (error as { providerFailure?: unknown } | null)?.providerFailure);
    super(providerFailure?.rejection ? rejectionSummary(providerFailure) : "The provider response could not be used for the prepared response contract.");
    this.name = "PreparedResponseContractError";
    const manifestRouting = manifestRoutingSchema.safeParse((error as { manifestRouting?: unknown } | null)?.manifestRouting).data;
    if (manifestRouting) this.manifestRouting = manifestRouting;
    if (providerFailure) this.providerFailure = providerFailure;
    this.openRouterErrorType = openRouterErrorTypeSchema.safeParse(details.openRouterErrorType).data ?? null;
    Object.assign(this, error && typeof error === "object" ? {
      code: (error as any).code, statusCode: (error as any).statusCode, retryAfterMs: (error as any).retryAfterMs,
      ...((error as any).invalidPricingCounts === true ? { invalidPricingCounts: true } : {}),
      transport: (error as any).transport, routeFailureReason: (error as any).routeFailureReason,
      providerRequestId: (error as any).providerRequestId, retryable: (error as any).retryable
    } : {});
    Object.defineProperty(this, "cause", { value: error, configurable: true });
    this.preparedRequest = preparedRequest;
    this.responseId = details.responseId ?? null;
    this.returnedModel = details.returnedModel ?? null;
    this.returnedProviderRoute = details.returnedProviderRoute ?? null;
    this.partialContent = details.partialContent ?? "";
    this.diagnosticCode = details.diagnosticCode ?? (error as any)?.responseFormatDiagnosticCode ?? null;
    this.observedUsage = details.observedUsage ?? null;
    this.observedReportedCost = details.observedReportedCost ?? null;
  }
}

function freezeDeep<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
  }
  return value;
}

export function prepareResponseContract(value: unknown): AnyPreparedResponseContract {
  const contract = (value && typeof value === "object" && (value as { version?: unknown }).version === 2
    ? preparedResponseContractV2Schema : preparedResponseContractSchema).parse(value);
  if (contract.mode === "json_schema") {
    const source = contract.version === 2 ? getProviderOutputSchemaV2(contract.operation, contract.schemaVersion) : getProviderOutputSchema(contract.operation);
    if (contract.schemaHash !== source.schemaHash || contract.schemaVersion !== source.version || contract.schemaName !== source.name) {
      throw new Error("Prepared response contract does not match the registered schema identity.");
    }
    if (sha256(stableStringify(contract.schema)) !== contract.schemaHash || stableStringify(contract.schema) !== stableStringify(source.schema)) {
      throw new Error("Prepared response contract schema body was tampered.");
    }
  }
  return freezeDeep({ ...contract, ...(contract.mode === "json_schema" ? {
    schema: JSON.parse(stableStringify(contract.schema)) as Record<string, unknown>,
    ...(contract.version === 1 ? { providerRoutingSlugs: [...contract.providerRoutingSlugs] } : {})
  } : {}) });
}

export function classifyResponseFormatFailure(status: number, value: unknown): ResponseFormatDiagnosticCode | null {
  const error = value && typeof value === "object" ? (value as { error?: unknown }).error ?? value : {};
  const code = typeof (error as any).code === "string" ? (error as any).code.toLowerCase() : "";
  const type = typeof (error as any).type === "string" ? (error as any).type.toLowerCase() : "";
  const param = typeof (error as any).param === "string" ? (error as any).param.toLowerCase() : "";
  const signal = `${code} ${type} ${param}`;
  if (permanentProviderRejection(value)?.code === "provider_refusal") return "provider_refusal";
  if (/route|provider.*unavailable|no_endpoint/.test(signal) || (status === 404 && /provider|route/.test(signal))) return "provider_route_unavailable";
  if (/schema|response_format|structured/.test(signal)) return /invalid|malformed/.test(signal) ? "provider_schema_invalid" : "provider_schema_unsupported";
  return null;
}
