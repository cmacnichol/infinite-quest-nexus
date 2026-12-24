import { authoringFailureSchema, type AuthoringFailure, type AuthoringJobView } from "../../../packages/contracts/src/authoring.js";
import { authoringIssueMessage, projectAuthoringFailure } from "../../../packages/contracts/src/authoring-error-projection.js";

export function parseAuthoringFailure(value: unknown): AuthoringFailure | null {
  const parsed = authoringFailureSchema.safeParse(value);
  return parsed.success ? projectAuthoringFailure(parsed.data) : null;
}

/** What to change before Retry can help a saved job whose profile requires a verified model. Null when it does not wait for that. */
export function unverifiedModelText({ stages }: Pick<AuthoringJobView, "stages">): string | null {
  const waits = stages.some((stage) => stage.status === "recoverable"
    && stage.failure?.issues.some((issue) => issue.code === "model_unverified")
    && !stages.some((other) => other.key === stage.key && other.generation > stage.generation));
  return waits ? `${authoringIssueMessage("", "model_unverified")} Then choose Retry.` : null;
}

export function authoringFailureText(failure: AuthoringFailure): string {
  const stage = failure.stage === "world" ? "world" : failure.stage === "character" ? "character" : "character organization";
  const issueText = failure.issues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join(" ");
  const recovery = failure.retryable ? " You can retry." : " Review the request before trying again.";
  const correlation = failure.correlationId ? ` Correlation ID: ${failure.correlationId}.` : "";
  if (failure.code === "authoring_provider_unavailable" || failure.code === "authoring_provider_timeout") {
    return `The text provider is unavailable while generating this ${stage}.${recovery}${correlation}`;
  }
  return `Generated ${stage} content needs review.${issueText ? ` ${issueText}` : ""}${recovery}${correlation}`;
}
