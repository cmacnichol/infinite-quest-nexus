import { CampaignCastError } from "../../../packages/application/src/campaign-cast/ports.js";
import { isExplicitResponseModel } from "../../../packages/application/src/providers/response-format.js";
import { CAST_TRACKING_PROBLEM_COPY, castTrackingProblemSchema, type CastTrackingProblem } from "../../../packages/contracts/src/campaign-cast-automatic.js";
import { castFactPolicyOutputSchemaVersion } from "../../../packages/contracts/src/campaign-cast-discovery.js";
import { TRACKING_PROVIDER_TYPES } from "../../../packages/contracts/src/campaign-character-settings.js";
import { isTextExecutionRole } from "../../../packages/contracts/src/provider-roles.js";
import { openAiOutputSchemaVersions, providerOutputSchemaVersionsV2 } from "../../../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerification, SchemaVerificationV2 } from "../../../packages/contracts/src/text-response-format.js";
import type { StoredTextModelCheck, TextModelCheckRepository, TextModelCheckSubject } from "../../../packages/database/src/text-model-check-repository.js";
import { sha256, stableStringify } from "../../../packages/domain/src/text.js";
import { logger } from "../../../packages/logger/src/index.js";
import { canCheckCastModel, checkCastModel, compatibleOutputSchemaVersions, type CastModelCheckResult } from "./cast-model-check.js";
import { capabilityRouteConfigHash } from "./provider-capability-cache.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { createProviderResponseFormatCapabilities, type ProviderResponseFormatCapabilities } from "./provider-response-format-capabilities.js";

/** Character tracking cannot send requests, and why. `explanation` is safe to show. */
export class CastTrackingUnavailableError extends CampaignCastError {
  override readonly explanation: string;
  constructor(readonly problem: CastTrackingProblem, options?: ErrorOptions) {
    super("cast_discovery_unavailable");
    this.explanation = CAST_TRACKING_PROBLEM_COPY[problem];
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** Codes of the errors that preparing a tracking request can raise. */
const PREPARATION_PROBLEMS: ReadonlyMap<string, CastTrackingProblem> = new Map([
  ["cast_tracking_provider_unavailable", "provider_missing"], ["provider_unavailable", "provider_missing"],
  // Only an OpenRouter model gets this far without evidence: its evidence comes from the operator.
  ["response_contract_unverified", "manual_check_required"],
  ["required_response_schema_incompatible", "schema_rejected"], ["context_window_too_small", "context_too_small"]
]);

/** The problem behind a refused preparation. */
export function castTrackingUnavailable(error: unknown): CastTrackingUnavailableError {
  const known = error instanceof CastTrackingUnavailableError ? error : null;
  const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
  const problem: CastTrackingProblem = known?.problem ?? (typeof code === "string" && PREPARATION_PROBLEMS.has(code) ? PREPARATION_PROBLEMS.get(code)!
    : statusCode === 404 ? "provider_missing" : statusCode === 502 || statusCode === 504 ? "provider_unreachable" : "unexpected");
  return known ?? new CastTrackingUnavailableError(problem, { cause: error });
}

/** Log fields for a refusal. An error nobody expected is named, never quoted: its text may hold what a provider sent. */
export function castTrackingLogFields(error: CastTrackingUnavailableError): Readonly<Record<string, unknown>> {
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return { problem: error.problem, ...(error.problem === "unexpected" && error.cause instanceof Error ? { errorName: error.cause.name } : {}),
    ...(typeof code === "string" ? { errorCode: code } : {}) };
}

/**
 * `stored`: only what is already known, for work that must not wait for a provider. `check`: a model that was not
 * checked yet is checked now, unless the last check failed a short while ago. `recheck`: a person asked, so a failed
 * check is repeated at once.
 */
export type CastModelCheckMode = "stored" | "check" | "recheck";

/** A check waits longer after each failure. A provider that was not reached is asked again sooner than a model that gave a wrong answer. */
export function castCheckRetrySeconds(problem: CastTrackingProblem, failures: number): number {
  const notReached = problem === "provider_unreachable" || problem === "provider_not_allowed";
  return Math.min(notReached ? 3600 : 86_400, (notReached ? 120 : 1800) * 2 ** Math.min(10, failures));
}

/** A running check holds its lease by renewing it, so a check that a restart ended is free again after a minute. */
const LEASE_SECONDS = 60;
export async function withLease<T>(renew: () => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  // A missed renewal is not an error: the lease outlives two of them, and a result that comes too late is dropped.
  const timer = setInterval(() => { void renew().catch(() => undefined); }, LEASE_SECONDS * 1000 / 3);
  timer.unref();
  try { return await work(); } finally { clearInterval(timer); }
}

/**
 * Says whether the model that tracks characters has shown that it can, and finds out by itself when nobody knows yet.
 * Knowledge comes from the operator's verification file and from checks stored in the database.
 */
export function createCastModelVerification(input: {
  checks: TextModelCheckRepository;
  /** The operator's file. */
  records?: readonly (SchemaVerification | SchemaVerificationV2)[];
  registryDigest?: string;
  now?: () => number;
  check?: (execution: RuntimeTextExecution, now: () => Date) => Promise<CastModelCheckResult>;
}) {
  const now = input.now ?? Date.now, fileRecords = input.records ?? [], check = input.check ?? checkCastModel;
  const modelOf = (execution: RuntimeTextExecution) => execution.textSelection?.kind === "model" ? execution.textSelection.modelId : execution.model;
  const subjectOf = (ownerUserId: string, execution: RuntimeTextExecution): TextModelCheckSubject => ({
    ownerUserId, providerProfileId: execution.id, operation: "cast_discovery",
    checkKey: sha256(stableStringify({ providerType: execution.providerType, endpointIdentity: execution.endpointIdentity ?? "", model: modelOf(execution),
      authorityRevision: execution.authorityRevision ?? "", routeConfigHash: capabilityRouteConfigHash(execution.configuration), maxOutputTokens: execution.maxOutputTokens,
      // A release that changes the answer form asks every model again.
      schemas: providerOutputSchemaVersionsV2("cast_discovery").map(schema => schema.schemaHash) }))
  });
  // Without a stored result the evidence is the operator's file, so it keeps that file's own digest.
  const capabilitiesWith = (found: readonly SchemaVerificationV2[]) => createProviderResponseFormatCapabilities({ records: [...fileRecords, ...found], now,
    ...(!found.length && input.registryDigest ? { registryDigest: input.registryDigest } : {}) });
  const capabilitiesFor = (stored: StoredTextModelCheck | null) => capabilitiesWith(stored?.status === "passed" ? stored.records : []);
  const isVerified = (execution: RuntimeTextExecution, capabilities: ProviderResponseFormatCapabilities) => {
    if (!canCheckCastModel(execution.providerType)) return false;
    const providerType = execution.providerType;
    const forms = providerType === "openai" ? openAiOutputSchemaVersions("cast_discovery")
      : [castFactPolicyOutputSchemaVersion.outfit_v3, castFactPolicyOutputSchemaVersion.sentence_v2, castFactPolicyOutputSchemaVersion.strict].flatMap(version => compatibleOutputSchemaVersions("cast_discovery", version));
    return forms.some(schema => capabilities.eligibilityV2({ advertisement: null, providerType, endpointIdentity: execution.endpointIdentity ?? "",
      apiRootIdentity: execution.apiRootIdentity, model: modelOf(execution), routeConfigHash: capabilityRouteConfigHash(execution.configuration),
      adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery", schemaHash: schema.schemaHash, streaming: false, now: capabilities.now() }).status === "verified");
  };
  return {
    /** The evidence for this model, or a `CastTrackingUnavailableError` that says what is missing. */
    async capabilities(ownerUserId: string, execution: RuntimeTextExecution, mode: CastModelCheckMode): Promise<ProviderResponseFormatCapabilities> {
      if (!isTextExecutionRole(execution.providerRole) || !TRACKING_PROVIDER_TYPES.includes(execution.providerType)) throw new CastTrackingUnavailableError("provider_unsupported");
      // A preset fixes its own model and upstream, so it needs no check. OpenRouter evidence comes from the operator's file.
      if (!canCheckCastModel(execution.providerType)) return capabilitiesFor(null);
      if (!isExplicitResponseModel(modelOf(execution))) throw new CastTrackingUnavailableError("model_unnamed");
      const subject = subjectOf(ownerUserId, execution), stored = await input.checks.read(subject), known = capabilitiesFor(stored);
      if (isVerified(execution, known)) return known;
      if (stored?.status === "running" && stored.leaseExpiresAt && stored.leaseExpiresAt.getTime() > now()) throw new CastTrackingUnavailableError("check_running");
      const failed = stored?.status === "failed" ? castTrackingProblemSchema.catch("unexpected").parse(stored.failureCode) : null;
      if (mode === "stored" || (mode === "check" && failed && stored?.retryAt && stored.retryAt.getTime() > now())) {
        throw new CastTrackingUnavailableError(failed ?? "check_running");
      }
      const token = await input.checks.claim(subject, LEASE_SECONDS);
      if (!token) throw new CastTrackingUnavailableError("check_running");
      const startedAt = now();
      const result = await withLease(() => input.checks.renew(subject, token, LEASE_SECONDS), () => check(execution, () => new Date(now()))).catch((error: unknown): CastModelCheckResult => {
        logger.warn({ event: "cast_model_check_error", providerProfileId: execution.id, errorName: error instanceof Error ? error.name : "unknown" });
        return { records: [], problem: "unexpected" };
      });
      await input.checks.finish(subject, token, result.problem
        ? { status: "failed", failureCode: result.problem, retryAfterSeconds: castCheckRetrySeconds(result.problem, stored?.status === "passed" ? 0 : stored?.failures ?? 0) }
        : { status: "passed", records: result.records });
      logger[result.problem ? "warn" : "info"]({ event: "cast_model_check", providerProfileId: execution.id, providerType: execution.providerType,
        status: result.problem ? "failed" : "passed", problem: result.problem, durationMs: now() - startedAt });
      if (result.problem) throw new CastTrackingUnavailableError(result.problem);
      return capabilitiesWith(result.records);
    }
  };
}
export type CastModelVerification = ReturnType<typeof createCastModelVerification>;
