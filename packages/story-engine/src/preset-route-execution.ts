import { manifestModelMatches, type ManifestRouting } from "../../contracts/src/manifest-routing.js";
import type { TextRouteCandidate } from "../../contracts/src/text-execution-plan.js";
import { openRouterErrorTypeSchema, projectProviderFailureEvidence, type OpenRouterErrorType, type ProviderFailureEvidenceV1 } from "../../contracts/src/provider-failure.js";
import { PreparedResponseContractError } from "./provider-response-format.js";
import { matchesOpenAiModel } from "./providers/text/openai-model.js";
import type { ReportedProviderCost } from "./providers.js";

export type LogicalReservation =
  | Readonly<{ kind: "cast_discovery"; ownerUserId: string; jobId: string; chunkOrdinal: number; claimAttempt: number; retryGeneration?: number; leaseToken: string }>
  | Readonly<{ kind: "story"; ownerUserId: string; generationJobId: string; invocationId: string; workerId: string }>
  | Readonly<{ kind: "authoring"; ownerUserId: string; jobId: string; stageId: string; jobGeneration: number; stageGeneration: number; leaseToken: string; operation: "initial" | "repair";
    /** Only for a request to the Auxiliary model. The story model can follow in the same claim. */
    providerProfileId?: string }>
  | Readonly<{ kind: "illustration"; ownerUserId: string; promptJobId: string; claimAttempt: number; leaseOwner: string; operation: "initial" | "repair";
    /** Only for a request to the Auxiliary model, because the job names the story model. */
    providerProfileId?: string }>
  | Readonly<{ kind: "direct"; ownerUserId: string; requestScopeId: string; invocationId: string; operation: "initial" | "repair";
    /** The campaign that this call's cost belongs to, and the turn job when the call is a part of one. */
    campaign?: Readonly<{ campaignId: string; providerProfileId: string; operation: string; generationJobId?: string }>;
    /** At most one request may ever be dispatched for `requestScopeId`. */
    singleDispatch?: true }>;

export type PreparedPhysicalRequest = Readonly<{ body: string; payloadHash: string }>;

export type PhysicalAttemptPlanProvenance = Readonly<{
  planHash: string;
  preset: Readonly<{ slug: string; versionId: string; configHash: string }> | null;
}>;

export type PhysicalAttemptStatus = "reserved" | "dispatched" | "completed";

export type PhysicalAttemptRecord = Readonly<{
  id: string;
  status: PhysicalAttemptStatus;
  logicalReservation: LogicalReservation;
  planProvenance: PhysicalAttemptPlanProvenance;
  candidateOrdinal: number;
  candidate: TextRouteCandidate;
  request: PreparedPhysicalRequest;
  responseStarted?: boolean;
  manifestRouting?: ManifestRouting;
  failureDiagnostic?: ProviderFailureEvidenceV1 | null;
  openRouterErrorType?: OpenRouterErrorType | null;
  providerResponseId?: string | null;
  returnedModel?: string | null;
  returnedProviderRoute?: string | null;
  emittedOutput: boolean;
}>;

/**
 * `inputTokens` is the whole prompt for every provider type. `cachedInputTokens` is the part of it the provider read
 * from its prompt cache and `cacheWriteInputTokens` the part it wrote to the cache. Absent means not reported; usage
 * stored before cache writes were recorded has no `cacheWriteInputTokens`.
 */
export type PhysicalAttemptUsage = Readonly<{
  inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedInputTokens?: number; cacheWriteInputTokens?: number;
}> | null;
export type PhysicalAttemptAccountingScope =
  | Readonly<{ kind: "logical"; reservation: LogicalReservation }>
  | Readonly<{ kind: "job"; ownerUserId: string; logicalKind: LogicalReservation["kind"]; scopeId: string }>;
export type PhysicalAttemptAccountingSummary = Readonly<{
  attemptCount: number;
  completedCount: number;
  observedUsage: Readonly<{ inputTokens: number | null; outputTokens: number | null; totalTokens: number | null }>;
  usageCoverage: Readonly<{ inputTokens: number; outputTokens: number; totalTokens: number }>;
  reportedCosts: readonly ReportedProviderCost[];
}>;

function observedUsage(value: unknown): PhysicalAttemptUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const usage = Object.fromEntries((["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens"] as const).flatMap((key) => {
    const tokens = source[key];
    return Number.isSafeInteger(tokens) && Number(tokens) >= 0 ? [[key, tokens]] : [];
  }));
  return Object.keys(usage).length ? usage : null;
}

function observedCost(value: unknown): ReportedProviderCost | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  return typeof source.amount === "string" && source.amount.length <= 64 && /^\d+(?:\.\d+)?$/u.test(source.amount)
    && typeof source.currency === "string" && /^[A-Z]{3}$/u.test(source.currency)
    ? { amount: source.amount, currency: source.currency } : null;
}

export type PhysicalAttemptRepository = Readonly<{
  summarize(scope: PhysicalAttemptAccountingScope): Promise<PhysicalAttemptAccountingSummary>;
  reserve(input: Readonly<{
    logicalReservation: LogicalReservation;
    planProvenance: PhysicalAttemptPlanProvenance;
    candidateOrdinal: number;
    candidate: TextRouteCandidate;
    request: PreparedPhysicalRequest;
  }>): Promise<PhysicalAttemptRecord | null>;
  markDispatched(reservation: LogicalReservation, attemptId: string, expectedPayloadHash: string): Promise<PhysicalAttemptRecord | null>;
  recordResponseStart(reservation: LogicalReservation, attemptId: string, evidence: Readonly<{
    providerResponseId: string | null;
    returnedModel?: string | null;
    returnedProviderRoute?: string | null;
  }>): Promise<PhysicalAttemptRecord | null>;
  recordOutput(reservation: LogicalReservation, attemptId: string): Promise<PhysicalAttemptRecord | null>;
  complete(reservation: LogicalReservation, attemptId: string, completion: Readonly<({
    outcome: "succeeded";
    failureReason?: never;
    failureDiagnostic?: never;
    openRouterErrorType?: never;
  } | {
    outcome: "failed";
    failureReason: PresetRouteFailureReason;
    failureDiagnostic?: ProviderFailureEvidenceV1 | null;
    openRouterErrorType?: OpenRouterErrorType | null;
  }) & {
    providerResponseId: string | null;
    returnedModel: string | null;
    returnedProviderRoute: string | null;
    manifestRouting?: ManifestRouting;
    emittedOutput: boolean;
    usage: PhysicalAttemptUsage;
    reportedCost: ReportedProviderCost | null;
  }>): Promise<PhysicalAttemptRecord | null>;
}>;

export type PresetRouteFailureReason =
  | "rate_limit"
  | "provider_unavailable"
  | "model_unavailable"
  | "authentication"
  | "schema_invalid"
  | "refusal"
  | "cancelled"
  | "deadline"
  | "ambiguous_transport"
  | "invalid_identity"
  | "unknown";

export type PresetRouteFailure = Readonly<{
  reason: PresetRouteFailureReason;
  emittedOutput: boolean;
  responseStarted: boolean;
}>;

const SAFE_PRE_OUTPUT_FAILURES = new Set<PresetRouteFailureReason>([
  "rate_limit",
  "provider_unavailable",
  "model_unavailable"
]);

export function shouldAdvancePresetRoute(failure: PresetRouteFailure): boolean {
  return !failure.emittedOutput && !failure.responseStarted && SAFE_PRE_OUTPUT_FAILURES.has(failure.reason);
}

export function parseRetryAfterMilliseconds(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const fromSeconds = Math.round(seconds * 1_000);
  if (Number.isSafeInteger(fromSeconds) && fromSeconds >= 0) return fromSeconds;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  const delay = Math.max(0, at - now);
  return Number.isSafeInteger(delay) ? delay : null;
}

export class PreparedRouteTerminalError extends Error {
  readonly code: string;
  readonly reason: PresetRouteFailureReason;
  readonly attemptId: string | null;
  readonly providerResponseId: string | null;
  readonly providerFailure: ProviderFailureEvidenceV1 | null;
  readonly openRouterErrorType: OpenRouterErrorType | null;
  readonly returnedModel: string | null;
  readonly returnedProviderRoute: string | null;
  physicalAccounting: PhysicalAttemptAccountingSummary | null = null;

  constructor(code: string, reason: PresetRouteFailureReason, message: string, attemptId: string | null = null, options?: ErrorOptions,
    identity?: Readonly<{
      returnedModel?: string | null; returnedProviderRoute?: string | null; providerResponseId?: string | null;
      providerFailure?: unknown; openRouterErrorType?: OpenRouterErrorType | null;
    }>) {
    super(message, options);
    this.name = "PreparedRouteTerminalError";
    this.code = code;
    this.reason = reason;
    this.attemptId = attemptId;
    this.providerResponseId = safeIdentity(identity?.providerResponseId);
    this.providerFailure = safeProviderFailure(identity?.providerFailure);
    this.openRouterErrorType = openRouterErrorTypeSchema.safeParse(identity?.openRouterErrorType).data ?? null;
    this.returnedModel = identity?.returnedModel ?? null;
    this.returnedProviderRoute = identity?.returnedProviderRoute ?? null;
  }
}

type RouteFailureCarrier = Readonly<{
  providerFailure?: unknown;
  providerResponseId?: unknown;
  routeFailureReason?: unknown;
  reason?: unknown;
  retryAfterMs?: unknown;
  responseId?: unknown;
  returnedModel?: unknown;
  returnedProviderRoute?: unknown;
  manifestRouting?: ManifestRouting;
  partialContent?: unknown;
  diagnosticCode?: unknown;
}>;

function safeIdentity(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= 256 ? value : null;
}

function safeProviderFailure(value: unknown): ProviderFailureEvidenceV1 | null {
  try {
    return projectProviderFailureEvidence(value);
  } catch {
    // Invalid provider evidence must never mask the original route failure.
    return null;
  }
}

export function classifyPresetRouteFailure(error: unknown): Readonly<PresetRouteFailure & {
  providerFailure: ProviderFailureEvidenceV1 | null;
  retryAfterMs: number | null;
  providerResponseId: string | null;
  returnedModel: string | null;
  returnedProviderRoute: string | null;
}> {
  const source = error && typeof error === "object" ? error as RouteFailureCarrier & { statusCode?: unknown; code?: unknown; name?: unknown } : {};
  const providerFailure = safeProviderFailure(source.providerFailure);
  const suppliedReason = source.routeFailureReason ?? source.reason
    ?? (providerFailure?.reason === "unknown" ? undefined : providerFailure?.reason);
  const supplied = typeof suppliedReason === "string" && [
    "rate_limit", "provider_unavailable", "model_unavailable", "authentication", "schema_invalid", "refusal",
    "cancelled", "deadline", "ambiguous_transport", "invalid_identity", "unknown"
  ].includes(suppliedReason) ? suppliedReason as PresetRouteFailureReason : null;
  const statusCode = Number(source.statusCode);
  const code = String(source.code ?? "");
  const diagnosticCode = String(source.diagnosticCode ?? "");
  const name = String(source.name ?? "");
  const reason = supplied
    ?? (/provider_request_timeout|provider_transport_error/i.test(code) ? "ambiguous_transport"
      : /provider_refusal/i.test(diagnosticCode) ? "refusal"
        : /provider_schema|response_format|schema/i.test(diagnosticCode) ? "schema_invalid"
          : /provider_route_unavailable/i.test(diagnosticCode) ? "provider_unavailable"
      : statusCode === 429 ? "rate_limit"
      : statusCode === 401 || statusCode === 403 ? "authentication"
        : statusCode === 404 ? "model_unavailable"
          : statusCode === 502 || statusCode === 503 ? "provider_unavailable"
            : /refusal|content_filter/i.test(code) ? "refusal"
              : /schema|response_contract|structured/i.test(code) ? "schema_invalid"
                : /AbortError|cancel/i.test(`${name} ${code}`) ? "cancelled"
                  : /timeout|transport/i.test(`${name} ${code}`) ? "ambiguous_transport" : "unknown");
  return {
    reason,
    providerFailure,
    emittedOutput: Boolean(providerFailure?.emittedOutput) || (typeof source.partialContent === "string" && source.partialContent.length > 0),
    // Only explicit HTTP rejection proves a pre-response outcome. Streaming and
    // transport failures, or missing legacy evidence, remain conservative.
    responseStarted: providerFailure?.source === "http_error" ? providerFailure.successfulResponseStarted : true,
    retryAfterMs: Number.isSafeInteger(source.retryAfterMs) && Number(source.retryAfterMs) >= 0
      ? Number(source.retryAfterMs) : providerFailure?.retryAfterMs ?? null,
    providerResponseId: safeIdentity(source.providerResponseId ?? source.responseId),
    returnedModel: safeIdentity(source.returnedModel),
    returnedProviderRoute: safeIdentity(source.returnedProviderRoute)
  };
}

type DispatchIdentity = Readonly<{ providerType: string; endpointIdentity?: string }>;

function assertReturnedIdentity(
  candidate: TextRouteCandidate, value: Readonly<{ manifestRouting?: ManifestRouting; returnedModel?: string | null; returnedProviderRoute?: string | null }>,
  identity: DispatchIdentity | void
): void {
  const matches = identity?.providerType === "openai" || identity?.providerType === "openai_compatible"
    ? matchesOpenAiModel(identity.endpointIdentity, candidate.modelId, value.returnedModel)
    : identity?.providerType === "manifest"
      ? manifestModelMatches(candidate.modelId, value.returnedModel, value.manifestRouting)
      : !value.returnedModel || value.returnedModel === candidate.modelId;
  if (!matches) {
    throw new PreparedRouteTerminalError("prepared_route_identity_mismatch", "invalid_identity", "The provider returned a model outside the frozen route candidate.", null, undefined, value);
  }
  const provider = value.returnedProviderRoute;
  if (!provider) return;
  const matchesProvider = (route: string) => route.toLowerCase() === provider.toLowerCase();
  if (candidate.providerPolicy.only && !candidate.providerPolicy.only.some(matchesProvider)) {
    throw new PreparedRouteTerminalError("prepared_route_identity_mismatch", "invalid_identity", "The provider returned a route outside the frozen provider policy.", null, undefined, value);
  }
  if (candidate.providerPolicy.ignore?.some(matchesProvider)) {
    throw new PreparedRouteTerminalError("prepared_route_identity_mismatch", "invalid_identity", "The provider returned an ignored route.", null, undefined, value);
  }
}

function abortFailureReason(signal: AbortSignal | undefined): "deadline" | "cancelled" {
  return classifyPresetRouteFailure(signal?.reason).reason === "deadline" ? "deadline" : "cancelled";
}

function routeAbortError(signal: AbortSignal | undefined, attemptId: string | null = null): PreparedRouteTerminalError {
  const reason = abortFailureReason(signal);
  return new PreparedRouteTerminalError(reason === "deadline" ? "prepared_route_deadline_exceeded" : "prepared_route_cancelled",
    reason, reason === "deadline" ? "The prepared route deadline elapsed." : "The prepared route was cancelled.", attemptId, { cause: signal?.reason });
}

/** `remainingMs` null: no deadline is applied, and only the caller's signal aborts. */
function routeAbortSignal(signal: AbortSignal | undefined, remainingMs: number | null): Readonly<{
  signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}> {
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(routeAbortError(signal));
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timer = remainingMs === null ? undefined : setTimeout(() => {
    timedOut = true;
    controller.abort(new PreparedRouteTerminalError(
      "prepared_route_deadline_exceeded", "deadline", "The prepared route deadline elapsed."
    ));
  }, Math.max(1, remainingMs));
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  };
}

export type PhysicalAttemptResultEvidence = Readonly<{
  physicalAttemptId: string;
  providerResponseId: string | null;
}>;

export type PhysicalAttemptFinalizationFailure = PhysicalAttemptResultEvidence & Readonly<{
  phase: "provider_returned_identity" | "provider_attempt_finalization";
}>;

export async function executePresetRoutes<T extends Readonly<{
  providerResponseId?: string | null;
  responseId?: string | null;
  returnedModel?: string | null;
  returnedProviderRoute?: string | null;
  manifestRouting?: ManifestRouting;
  usage?: PhysicalAttemptUsage;
  observedUsage?: PhysicalAttemptUsage;
  reportedCost?: ReportedProviderCost | null;
  usageReported?: boolean;
}>>(input: Readonly<{
  candidates: readonly TextRouteCandidate[];
  planProvenance: PhysicalAttemptPlanProvenance;
  logicalReservation: LogicalReservation;
  attempts: PhysicalAttemptRepository;
  prepareCandidate(candidate: TextRouteCandidate, candidateOrdinal: number): PreparedPhysicalRequest;
  beforeDispatch?(candidate: TextRouteCandidate, candidateOrdinal: number): Promise<DispatchIdentity | void>;
  observeResult?(evidence: PhysicalAttemptResultEvidence): void;
  observeFinalizationFailure?(evidence: PhysicalAttemptFinalizationFailure, error: unknown): void;
  invoke(request: Readonly<{
    candidate: TextRouteCandidate;
    candidateOrdinal: number;
    preparedRequest: PreparedPhysicalRequest;
    signal: AbortSignal;
    onResponseStart(evidence: Readonly<{ providerResponseId: string | null; returnedModel?: string | null; returnedProviderRoute?: string | null }>): Promise<void>;
    onOutput(delta: string): Promise<void>;
  }>): Promise<T>;
  totalDeadlineMs: number;
  /**
   * The invocation is a streamed request, which ends itself when nothing arrives for its request timeout. The
   * deadline then decides whether a candidate may still be dispatched, and no longer ends a response in flight.
   */
  streamed?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}>): Promise<Readonly<{ value: T; attemptId: string; candidateOrdinal: number }>> {
  if (!input.candidates.length) throw new PreparedRouteTerminalError("prepared_route_exhausted", "unknown", "The frozen route has no candidates.");
  if (!Number.isSafeInteger(input.totalDeadlineMs) || input.totalDeadlineMs <= 0) {
    throw new PreparedRouteTerminalError("prepared_route_deadline_invalid", "deadline", "The prepared route deadline is invalid.");
  }
  const now = input.now ?? Date.now;
  const startedAt = now();
  const sleep = input.sleep ?? ((milliseconds: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }));
  let lastFailure: PresetRouteFailureReason = "unknown";
  for (let candidateOrdinal = 0; candidateOrdinal < input.candidates.length; candidateOrdinal += 1) {
    const candidate = input.candidates[candidateOrdinal]!;
    const remaining = input.totalDeadlineMs - (now() - startedAt);
    if (remaining <= 0) throw new PreparedRouteTerminalError("prepared_route_deadline_exceeded", "deadline", "The prepared route deadline elapsed.");
    if (input.signal?.aborted) throw routeAbortError(input.signal);
    const preparedRequest = input.prepareCandidate(candidate, candidateOrdinal);
    const attempt = await input.attempts.reserve({
      logicalReservation: input.logicalReservation, planProvenance: input.planProvenance,
      candidateOrdinal, candidate, request: preparedRequest
    });
    if (!attempt) throw new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "The logical reservation no longer has a live claim.");
    if (attempt.status !== "reserved") {
      throw new PreparedRouteTerminalError("prepared_route_unknown_outcome", "ambiguous_transport", "A dispatched physical attempt cannot be resent or advanced.", attempt.id);
    }
    let identity: DispatchIdentity | void;
    try {
      identity = await input.beforeDispatch?.(candidate, candidateOrdinal);
    } catch (error) {
      const failure = classifyPresetRouteFailure(error);
      throw new PreparedRouteTerminalError("prepared_route_preflight_failed", failure.reason,
        "The prepared route failed current dispatch authority checks.", attempt.id, { cause: error });
    }
    const dispatchRemaining = input.totalDeadlineMs - (now() - startedAt);
    if (dispatchRemaining <= 0) {
      throw new PreparedRouteTerminalError("prepared_route_deadline_exceeded", "deadline", "The prepared route deadline elapsed before dispatch.", attempt.id);
    }
    if (input.signal?.aborted) {
      throw routeAbortError(input.signal, attempt.id);
    }
    const dispatched = await input.attempts.markDispatched(input.logicalReservation, attempt.id, preparedRequest.payloadHash);
    if (!dispatched || dispatched.status !== "dispatched") {
      throw new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "The physical attempt lost its dispatch claim.", attempt.id);
    }
    let emittedOutput = false;
    let responseStarted = false;
    let responseEvidence: { providerResponseId: string | null; returnedModel: string | null; returnedProviderRoute: string | null } = {
      providerResponseId: null, returnedModel: null, returnedProviderRoute: null
    };
    const wireRemaining = input.totalDeadlineMs - (now() - startedAt);
    const routeAbort = routeAbortSignal(input.signal, input.streamed ? null : wireRemaining);
    let receivedValue: T | null = null;
    let finalizationPhase: PhysicalAttemptFinalizationFailure["phase"] = "provider_returned_identity";
    try {
      if (wireRemaining <= 0) {
        throw Object.assign(new Error("The prepared route deadline elapsed after dispatch."), { routeFailureReason: "deadline" });
      }
      if (input.signal?.aborted) {
        throw routeAbortError(input.signal, attempt.id);
      }
      const value = await input.invoke({
        candidate, candidateOrdinal, preparedRequest, signal: routeAbort.signal,
        async onOutput(delta) {
          if (!delta.length || emittedOutput) return;
          emittedOutput = true;
          const recorded = await input.attempts.recordOutput(input.logicalReservation, attempt.id);
          if (!recorded) throw new PreparedRouteTerminalError(
            "prepared_route_lease_lost", "cancelled", "The output evidence lost its logical lease.", attempt.id
          );
        },
        async onResponseStart(evidence) {
          responseStarted = true;
          responseEvidence = {
            providerResponseId: evidence.providerResponseId,
            returnedModel: evidence.returnedModel ?? null,
            returnedProviderRoute: evidence.returnedProviderRoute ?? null
          };
          const recorded = await input.attempts.recordResponseStart(input.logicalReservation, attempt.id, responseEvidence);
          if (!recorded) throw new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "The response-start evidence lost its logical lease.", attempt.id);
        }
      });
      receivedValue = value;
      try {
        input.observeResult?.({
          physicalAttemptId: attempt.id,
          providerResponseId: value.providerResponseId ?? value.responseId ?? responseEvidence.providerResponseId
        });
      } catch {
        // Observability does not participate in attempt completion or routing.
      }
      // A preset-reference request delegates model/provider choice to OpenRouter.
      // A concrete route uses the endpoint authorized before dispatch.
      const remotePreset = input.candidates.length === 1 && input.planProvenance.preset
        && candidate.modelId === `@preset/${input.planProvenance.preset.slug}`;
      if (!remotePreset) assertReturnedIdentity(candidate, value, identity);
      finalizationPhase = "provider_attempt_finalization";
      const providerResponseId = value.providerResponseId ?? value.responseId ?? responseEvidence.providerResponseId;
      const completed = await input.attempts.complete(input.logicalReservation, attempt.id, {
        outcome: "succeeded", providerResponseId: providerResponseId ?? null,
        returnedModel: value.returnedModel ?? responseEvidence.returnedModel,
        returnedProviderRoute: value.returnedProviderRoute ?? responseEvidence.returnedProviderRoute,
        ...(identity?.providerType === "manifest" && value.manifestRouting ? { manifestRouting: value.manifestRouting } : {}),
        emittedOutput,
        usage: observedUsage(value.observedUsage ?? (value.usageReported === false ? null : value.usage)),
        reportedCost: observedCost(value.reportedCost)
      });
      if (!completed) throw new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "The physical attempt completion lost its logical lease.", attempt.id);
      routeAbort.dispose();
      return { value, attemptId: attempt.id, candidateOrdinal };
    } catch (error) {
      routeAbort.dispose();
      if (receivedValue !== null) {
        try {
          input.observeFinalizationFailure?.({
            phase: finalizationPhase,
            physicalAttemptId: attempt.id,
            providerResponseId: receivedValue.providerResponseId ?? receivedValue.responseId ?? responseEvidence.providerResponseId
          }, error);
        } catch {
          // Logging must preserve the original error and existing attempt handling.
        }
      }
      if (error instanceof PreparedRouteTerminalError && error.code === "prepared_route_lease_lost") throw error;
      const classified = classifyPresetRouteFailure(error);
      const failure = routeAbort.timedOut()
        ? { ...classified, reason: "deadline" as const }
        : input.signal?.aborted ? { ...classified, reason: abortFailureReason(input.signal) } : classified;
      const observed = {
        ...failure,
        emittedOutput: emittedOutput || failure.emittedOutput,
        responseStarted: responseStarted || failure.responseStarted
      };
      const source = receivedValue ?? (error && typeof error === "object" ? error as RouteFailureCarrier : {});
      const accounting = source as { observedUsage?: unknown; usage?: unknown; usageReported?: unknown; observedReportedCost?: unknown; reportedCost?: unknown; responseId?: unknown; providerResponseId?: unknown };
      const providerFailure = failure.providerFailure ? {
        ...failure.providerFailure,
        successfulResponseStarted: responseStarted || failure.providerFailure.successfulResponseStarted,
        emittedOutput: observed.emittedOutput
      } : null;
      const failureIdentity = {
        providerResponseId: failure.providerResponseId ?? safeIdentity(accounting.providerResponseId ?? accounting.responseId) ?? responseEvidence.providerResponseId,
        returnedModel: failure.returnedModel ?? responseEvidence.returnedModel,
        returnedProviderRoute: failure.returnedProviderRoute ?? responseEvidence.returnedProviderRoute,
        providerFailure,
        openRouterErrorType: error instanceof PreparedResponseContractError ? error.openRouterErrorType : null
      };
      if (!responseStarted && providerFailure?.successfulResponseStarted) {
        const recorded = await input.attempts.recordResponseStart(input.logicalReservation, attempt.id, failureIdentity);
        if (!recorded) throw new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled",
          "The response-start evidence lost its logical lease.", attempt.id, { cause: error }, failureIdentity);
      }
      lastFailure = observed.reason;
      const failed = await input.attempts.complete(input.logicalReservation, attempt.id, {
        outcome: "failed", failureReason: observed.reason, failureDiagnostic: providerFailure,
        openRouterErrorType: failureIdentity.openRouterErrorType,
        providerResponseId: failureIdentity.providerResponseId,
        returnedModel: failureIdentity.returnedModel,
        returnedProviderRoute: failureIdentity.returnedProviderRoute,
        ...(identity?.providerType === "manifest" && source.manifestRouting ? { manifestRouting: source.manifestRouting } : {}),
        emittedOutput: observed.emittedOutput,
        usage: observedUsage(accounting.observedUsage ?? (accounting.usageReported === false ? null : accounting.usage)),
        reportedCost: observedCost(accounting.observedReportedCost ?? accounting.reportedCost)
      });
      if (!failed) {
        throw new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "The failed physical attempt lost its logical lease.", attempt.id, { cause: error }, failureIdentity);
      }
      if (!shouldAdvancePresetRoute(observed) || candidateOrdinal === input.candidates.length - 1) {
        const code = observed.reason === "cancelled" ? "prepared_route_cancelled"
          : observed.reason === "deadline" ? "prepared_route_deadline_exceeded"
            : candidateOrdinal === input.candidates.length - 1 && shouldAdvancePresetRoute(observed) ? "prepared_route_exhausted"
              : "prepared_route_terminal";
        throw new PreparedRouteTerminalError(code, observed.reason, "The prepared route sequence ended without a safe next candidate.", attempt.id, { cause: error }, failureIdentity);
      }
      const delay = failure.retryAfterMs ?? 0;
      const afterFailureRemaining = input.totalDeadlineMs - (now() - startedAt);
      if (delay >= afterFailureRemaining) {
        throw new PreparedRouteTerminalError("prepared_route_deadline_exceeded", "deadline", "Retry-After exceeds the prepared route deadline.", attempt.id, { cause: error }, failureIdentity);
      }
      if (delay > 0) {
        const waitAbort = routeAbortSignal(input.signal, afterFailureRemaining);
        try {
          await sleep(delay, waitAbort.signal);
        } catch (waitError) {
          const waitFailure = waitAbort.timedOut() ? "deadline" : input.signal?.aborted ? abortFailureReason(input.signal) : classifyPresetRouteFailure(waitError).reason;
          const code = waitFailure === "deadline" ? "prepared_route_deadline_exceeded"
            : waitFailure === "cancelled" ? "prepared_route_cancelled" : "prepared_route_terminal";
          throw new PreparedRouteTerminalError(code, waitFailure,
            "The prepared route wait ended before the next candidate could dispatch.", attempt.id, { cause: waitError }, failureIdentity);
        } finally {
          waitAbort.dispose();
        }
      }
    }
  }
  throw new PreparedRouteTerminalError("prepared_route_exhausted", lastFailure, "The prepared route candidates were exhausted.");
}
