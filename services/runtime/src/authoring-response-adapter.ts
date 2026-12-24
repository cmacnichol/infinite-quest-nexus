import type { AuthoringFailure, AuthoringIssue, AuthoringStage } from "../../../packages/contracts/src/authoring.js";
import { authoringIssueMessage } from "../../../packages/contracts/src/authoring-error-projection.js";
import { projectAuthoringIssues } from "../../../packages/domain/src/authoring-output.js";
import { ProviderDestinationNotAllowedError } from "../../../packages/security/src/provider-network-policy.js";
import {
  ProviderHttpError,
  ProviderTransportError,
  type ProviderResult
} from "../../../packages/story-engine/src/providers.js";
import type { PreparedRouteTerminalError } from "../../../packages/story-engine/src/preset-route-execution.js";
import { PreparedResponseContractError } from "../../../packages/story-engine/src/provider-response-format.js";
import { ProviderResponseTooLargeError } from "../../../packages/story-engine/src/provider-response.js";

import { logger } from "../../../packages/logger/src/index.js";
import { RuntimeSourceAuthoringBudgetError } from "./source-authoring-budget.js";

export type AuthoringDiagnosticContext = Readonly<{
  authoringJobId: string;
  stageKey: string;
  stageGeneration?: number;
  stageId?: string;
}>;

const MAX_GENERATION_CALLS = 4;
const MAX_TRANSPORT_ATTEMPTS_PER_RESPONSE = 2;
const MAX_REJECTED_RESPONSE_CODE_POINTS = 16_000;
const RETRY_DELAY_MS = 1_000;
const MAX_RETRY_AFTER_MS = 10_000;

export type AuthoringAttempt = {
  repair: boolean;
  issues: AuthoringIssue[];
  rejectedResponse?: string;
};

export class AuthoringResponseError extends Error {
  readonly authoringFailure: AuthoringFailure;
  readonly expose = true;
  readonly statusCode: 413 | 502 | 503 | 504;

  constructor(authoringFailure: AuthoringFailure) {
    super(authoringFailureMessage(authoringFailure));
    this.name = "AuthoringResponseError";
    this.authoringFailure = authoringFailure;
    this.statusCode = authoringFailureStatusCode(authoringFailure);
  }
}

function authoringFailureStatusCode(failure: AuthoringFailure): 413 | 502 | 503 | 504 {
  switch (failure.code) {
    case "authoring_context_exceeded": return 413;
    case "authoring_provider_unavailable": return 503;
    case "authoring_provider_timeout": return 504;
    default: return 502;
  }
}

function authoringFailureMessage(failure: AuthoringFailure): string {
  switch (failure.code) {
    case "authoring_output_limit": return "Generated output was incomplete. Try again.";
    case "authoring_provider_unavailable": return "The text provider is temporarily unavailable. Try again.";
    case "authoring_provider_timeout": return "The text provider timed out. Try again.";
    case "authoring_context_exceeded": return "The authoring request exceeds the provider context limit.";
    case "authoring_provider_rejected": return "The text provider rejected the authoring request.";
    case "invalid_authoring_output": return "Generated content did not meet the required format.";
    case "authoring_conflict": return "The authoring proposal changed. Refresh and try again.";
    case "authoring_expired": return "This authoring proposal has expired.";
    case "authoring_cancelled": return "This authoring proposal was cancelled.";
    case "authoring_retry_exhausted": return "This stage has exhausted its retry limit. Create a new proposal.";
    case "authoring_apply_unavailable": return "Applying authoring proposals is not available yet.";
    case "source_requires_larger_context": return "Source extraction needs a larger context window.";
    case "source_coverage_incomplete": return "Source extraction did not cover the selected source boundary.";
    case "source_evidence_invalid": return "Source extraction evidence was invalid.";
    case "choose_source_facts": return "Choose source facts before continuing.";
    case "source_review_conflict": return "The source review changed. Refresh and try again.";
  }
}

function failure(stage: AuthoringStage, code: AuthoringFailure["code"], retryable: boolean, issues: AuthoringIssue[] = []): AuthoringResponseError {
  return new AuthoringResponseError({ code, stage, retryable, issues });
}

function boundedRejectedResponse(content: string): string {
  const codePoints = Array.from(content);
  if (codePoints.length <= MAX_REJECTED_RESPONSE_CODE_POINTS) return content;
  const marker = "[diagnostic truncated]";
  return `${codePoints.slice(0, MAX_REJECTED_RESPONSE_CODE_POINTS - Array.from(marker).length).join("")}${marker}`;
}

function stageFallbackPath(stage: AuthoringStage): string {
  if (stage === "character") return "generatedCharacter";
  if (stage === "organizer") return "profile";
  return "generatedWorld";
}

function stageIssues(stage: AuthoringStage, issues: AuthoringIssue[]): AuthoringIssue[] {
  return issues.map((issue) => issue.path === "generatedWorld"
    ? { ...issue, path: stageFallbackPath(stage) }
    : issue).slice(0, 20);
}

function limitedIssue(stage: AuthoringStage): AuthoringIssue {
  return {
    path: stageFallbackPath(stage),
    code: "custom",
    message: "Generated output was truncated before completion."
  };
}

type RetryDecision = Readonly<{ retry: boolean; delayMs: number; code: AuthoringFailure["code"] }>;

function retryDecision(error: unknown): RetryDecision | null {
  if (error instanceof ProviderResponseTooLargeError) {
    return { retry: false, delayMs: 0, code: "authoring_output_limit" };
  }
  if (error instanceof ProviderTransportError) {
    return { retry: true, delayMs: RETRY_DELAY_MS, code: error.code === "provider_request_timeout" ? "authoring_provider_timeout" : "authoring_provider_unavailable" };
  }
  if (error instanceof ProviderHttpError) {
    if (error.retryable === false) return { retry: false, delayMs: 0, code: "authoring_provider_rejected" };
    if (error.statusCode === 408 || error.statusCode === 504) {
      return { retry: true, delayMs: retryDelay(error.retryAfterMs), code: "authoring_provider_timeout" };
    }
    if ([429, 500, 502, 503].includes(error.statusCode)) {
      return { retry: true, delayMs: retryDelay(error.retryAfterMs), code: "authoring_provider_unavailable" };
    }
    if (error.statusCode === 413) return { retry: false, delayMs: 0, code: "authoring_context_exceeded" };
    return { retry: false, delayMs: 0, code: "authoring_provider_rejected" };
  }
  if (error instanceof ProviderDestinationNotAllowedError) {
    return { retry: false, delayMs: 0, code: "authoring_provider_rejected" };
  }
  return null;
}

function retryDelay(retryAfterMs: number | null): number {
  return retryAfterMs !== null ? Math.max(0, retryAfterMs) : RETRY_DELAY_MS;
}

function causeChain(error: Error): unknown[] {
  const chain: unknown[] = [];
  for (let cause = error.cause; cause instanceof Error && chain.length < 6; cause = cause.cause) chain.push(cause);
  return chain;
}

/**
 * Why a native text route ended, as a reason that a job can store. The route has made its own physical retries, so
 * `retryable` says only whether the same request can succeed later. Null when the claim was lost: the step belongs to
 * another worker then, and that one stores how it ends.
 */
export function preparedRouteFailure(error: PreparedRouteTerminalError): Pick<AuthoringFailure, "code" | "retryable" | "issues"> | null {
  const stop = (code: AuthoringFailure["code"], retryable: boolean, issue?: "custom" | "model_mismatch") =>
    ({ code, retryable, issues: issue ? [{ path: "", code: issue, message: authoringIssueMessage("", issue) }] : [] });
  if (error.code === "prepared_route_lease_lost") return null;
  // A worker that stopped had already sent this request. The route never sends it twice, so more starts change nothing.
  if (error.code === "prepared_route_unknown_outcome") return stop("authoring_retry_exhausted", true);
  // The profile was changed or removed just before the request.
  if (error.code === "prepared_route_preflight_failed") return stop("authoring_provider_unavailable", true);
  if (error.providerFailure?.rejection?.reason === "context") return stop("authoring_context_exceeded", false);

  const causes = causeChain(error), known = causes.map(retryDecision).find((decision) => decision !== null);
  switch (error.reason) {
    case "cancelled": return stop("authoring_cancelled", false);
    case "invalid_identity": return stop("invalid_authoring_output", true, "model_mismatch");
    case "authentication": case "model_unavailable": case "refusal": case "schema_invalid":
      return stop("authoring_provider_rejected", false);
    case "deadline":
      // A provider that asks for a longer wait than the request may take was busy, not slow.
      return stop(causes.some((cause) => cause instanceof ProviderHttpError) ? "authoring_provider_unavailable" : "authoring_provider_timeout", true);
    case "rate_limit": case "provider_unavailable": {
      // The route knows more signs of an overloaded provider than `retryDecision`, such as HTTP 529.
      const permanent = causes.some((cause) => cause instanceof ProviderHttpError && cause.retryable === false);
      return known && (permanent || known.code !== "authoring_provider_rejected") ? stop(known.code, known.retry) : stop("authoring_provider_unavailable", true);
    }
    case "ambiguous_transport": case "unknown":
      if (known) return stop(known.code, known.retry);
      // The provider did answer. The answer was empty, not JSON, or against the schema of the request.
      return causes.some((cause) => cause instanceof PreparedResponseContractError)
        ? stop("invalid_authoring_output", true, "custom") : stop("authoring_provider_unavailable", true);
  }
}

function recognizedOutputIssues(error: unknown): AuthoringIssue[] | null {
  const issues = projectAuthoringIssues(error);
  return issues.length ? issues : null;
}

export async function runAuthoringResponse<T>(options: {
  stage: AuthoringStage;
  diagnosticContext?: AuthoringDiagnosticContext;
  request(attempt: AuthoringAttempt): Promise<ProviderResult>;
  parse(content: string): T;
  /** An answer that is good enough to keep. The repair only improves it, so it is returned when the repair fails. */
  usable?(): T | undefined;
  delay(milliseconds: number): Promise<void>;
  /** Durable callers fence each paid request and accepted response to a live claim. */
  currentClaim?(): Promise<boolean>;
  /** Native route execution owns its physical retries and terminal contract failures. */
  transportRetryOwner?: "outer" | "prepared_executor";
}): Promise<T> {
  let generationCalls = 0;
  let repair = false;
  let issues: AuthoringIssue[] = [];
  let rejectedResponse: string | undefined;
  let rejectedOutputLimited = false;

  const keepUsable = async (): Promise<T | undefined> => {
    const kept = repair ? options.usable?.() : undefined;
    if (kept === undefined) return undefined;
    if (options.currentClaim && !await options.currentClaim()) {
      throw failure(options.stage, "authoring_cancelled", false);
    }
    if (options.diagnosticContext) logger.warn({ event: "authoring_usable_answer_kept", ...options.diagnosticContext, requestAttempt: generationCalls });
    return kept;
  };

  while (true) {
    let result: ProviderResult | undefined;
    let transportAttempts = 0;
    while (transportAttempts < MAX_TRANSPORT_ATTEMPTS_PER_RESPONSE && generationCalls < MAX_GENERATION_CALLS) {
      if (options.currentClaim && !await options.currentClaim()) {
        throw failure(options.stage, "authoring_cancelled", false);
      }
      generationCalls += 1;
      transportAttempts += 1;
      try {
        result = await options.request({
          repair,
          issues,
          ...(rejectedResponse === undefined ? {} : { rejectedResponse })
        });
        break;
      } catch (error) {
        const decision = retryDecision(error);
        if (!decision) {
          const kept = await keepUsable();
          if (kept !== undefined) return kept;
          // The first request fitted, and the repair only adds what was wrong with its answer. So the answer stops the
          // stage, not the length of the text, and another try can bring a better one.
          if (repair && error instanceof RuntimeSourceAuthoringBudgetError) {
            throw failure(options.stage, rejectedOutputLimited ? "authoring_output_limit" : "invalid_authoring_output", true, issues);
          }
          throw error;
        }
        if (options.transportRetryOwner === "prepared_executor" || !decision.retry || decision.delayMs > MAX_RETRY_AFTER_MS
          || transportAttempts >= MAX_TRANSPORT_ATTEMPTS_PER_RESPONSE || generationCalls >= MAX_GENERATION_CALLS) {
          const kept = await keepUsable();
          if (kept !== undefined) return kept;
          throw failure(options.stage, decision.code,
            options.transportRetryOwner === "prepared_executor" ? false : decision.retry);
        }
        if (options.diagnosticContext) logger.warn({ event: "authoring_transport_retry", ...options.diagnosticContext, requestAttempt: generationCalls, repair, code: decision.code, delayMs: decision.delayMs });
        await options.delay(decision.delayMs);
      }
    }
    if (!result) throw failure(options.stage, "authoring_provider_unavailable", true);

    try {
      const parsed = options.parse(result.content);
      if (options.currentClaim && !await options.currentClaim()) {
        throw failure(options.stage, "authoring_cancelled", false);
      }
      if (options.diagnosticContext) logger.info({ event: "authoring_validation_completed", ...options.diagnosticContext, requestAttempt: generationCalls, repair, valid: true });
      return parsed;
    } catch (error) {
      const projected = recognizedOutputIssues(error);
      if (!projected) throw error;
      const kept = await keepUsable();
      if (kept !== undefined) return kept;
      const outputIssues = result.outputLimited
        ? [...projected.slice(0, 19), limitedIssue(options.stage)]
        : projected;
      issues = stageIssues(options.stage, outputIssues);
      if (options.diagnosticContext) logger.warn({ event: "authoring_validation_completed", ...options.diagnosticContext, requestAttempt: generationCalls, repair, valid: false, outputLimited: result.outputLimited, issues });
      if (repair) {
        throw failure(options.stage, result.outputLimited ? "authoring_output_limit" : "invalid_authoring_output", true, issues);
      }
      if (options.diagnosticContext) logger.info({ event: "authoring_repair_started", ...options.diagnosticContext, requestAttempt: generationCalls });
      repair = true;
      rejectedResponse = boundedRejectedResponse(result.content);
      rejectedOutputLimited = result.outputLimited;
    }
  }
}
