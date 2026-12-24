import { authoringFailureSchema, type AuthoringFailure, type AuthoringJobView } from "../../../packages/contracts/src/authoring.js";
import { authoringIssueMessage, projectAuthoringFailure } from "../../../packages/contracts/src/authoring-error-projection.js";

export function parseAuthoringFailure(value: unknown): AuthoringFailure | null {
  const parsed = authoringFailureSchema.safeParse(value);
  return parsed.success ? projectAuthoringFailure(parsed.data) : null;
}

/** The steps of a saved job that stopped. Only the newest generation counts: failed older ones stay stored after a retry. */
export function stoppedStages({ stages }: Pick<AuthoringJobView, "stages">): AuthoringJobView["stages"] {
  return stages.filter((stage) => (stage.status === "recoverable" || stage.status === "failed")
    && !stages.some((other) => other.key === stage.key && other.generation > stage.generation));
}

type StopText = { reason: string; /** While the job offers Retry. */ retry?: string; /** When the job has ended. */ renew?: string };

const PROVIDER_CHECK = {
  // A job keeps to the profile that it started with, so Retry cannot use a changed one.
  retry: "Check it in Settings, then choose Retry. After a change to its profile, start a new proposal instead.",
  renew: "Check it in Settings, then start a new proposal."
};
const SHORTER_REQUEST = "Start a new proposal with a shorter text, or with a text model that has a larger context window.";

/** The other codes are answers to requests. No step stores them. */
const STOP_TEXTS: Partial<Record<AuthoringFailure["code"], StopText>> = {
  authoring_provider_unavailable: { reason: "The text provider was not available, or its profile was changed.", ...PROVIDER_CHECK },
  authoring_provider_timeout: { reason: "The text provider took too long to answer." },
  authoring_provider_rejected: { reason: "The text provider refused the request.", ...PROVIDER_CHECK },
  authoring_output_limit: {
    reason: "The answer of the text model was too long.",
    retry: "Choose Retry, or raise Maximum output in the provider profile and start a new proposal."
  },
  authoring_context_exceeded: { reason: "The request was too long for the text provider.", retry: SHORTER_REQUEST, renew: SHORTER_REQUEST },
  authoring_retry_exhausted: { reason: "This step was started several times and gave no result." },
  source_coverage_incomplete: { reason: "The story could not be divided into parts without leaving text out.", retry: "Start a new proposal." },
  source_requires_larger_context: { reason: "The story needs more parts than one import can have.", retry: SHORTER_REQUEST, renew: SHORTER_REQUEST },
  source_evidence_invalid: { reason: "This import was started by another version of the application.", retry: "Start a new proposal." },
  source_review_conflict: { reason: "The saved fact selections are no longer valid.", retry: "Start a new proposal." }
};

const MORE_ROOM = "Start a new proposal with a text model that has a larger context window, or lower Maximum output in the provider profile first.";

/** The steps that a shorter text does not help, or that hold more than what the player wrote. `ofWorld`: the job writes a world. */
function stepTooLong(key: string, ofWorld: boolean): StopText | undefined {
  if (key === "source:plan") {
    // Not even the instructions fit. A long story stops with `source_requires_larger_context` instead.
    return { reason: "The text model does not have enough room for a story import.", retry: MORE_ROOM, renew: MORE_ROOM };
  }
  if (key.startsWith("character:") && ofWorld) {
    // The request holds the generated world, and not the concept that the player wrote. The job keeps what is finished.
    return { reason: "The generated world is too long for the text model to write its characters.",
      retry: `${MORE_ROOM} To use what is finished instead, choose Review available results.`, renew: MORE_ROOM };
  }
  if (key.startsWith("character:")) {
    const advice = "Start a new proposal with a shorter description, or with a text model that has a larger context window.";
    return { reason: "The description of the character and the details of the world are together too long for the text model.", retry: advice, renew: advice };
  }
  if (key === "source:synthesis" || key.startsWith("source:character:")) {
    return {
      reason: "The accepted facts are too long for the text model.",
      retry: "Accept fewer facts, save the selections, then generate the world draft again. Or start a new proposal with a text model that has a larger context window.",
      renew: "Start a new proposal and accept fewer facts, or use a text model that has a larger context window."
    };
  }
  return undefined;
}

/**
 * The code decides the text, and for a request that is too long also the step. `retryable` does not say whether Retry can
 * help: the world draft of a story import stays open when the provider refuses it, so that the reviewed facts are kept.
 * `stage` can name the wrong work: a story import that used up its tries is stored as a character.
 */
function stopText(key: string, stored: AuthoringFailure, ended: boolean, ofWorld: boolean): string {
  const failure = projectAuthoringFailure(stored), issue = failure.issues[0];
  const { reason, retry = "Choose Retry to try again.", renew = "Start a new proposal." }: StopText =
    failure.issues.some(({ code }) => code === "model_unverified")
      ? { reason: authoringIssueMessage("", "model_unverified"), retry: "Then choose Retry.", renew: "Then start a new proposal." }
      : failure.issues.some(({ code }) => code === "model_mismatch")
        ? { reason: authoringIssueMessage("", "model_mismatch"), ...PROVIDER_CHECK }
        : failure.code === "invalid_authoring_output" && issue
          ? { reason: `The answer of the text model could not be used. ${issue.message}` }
          : (failure.code === "authoring_context_exceeded" ? stepTooLong(key, ofWorld) : undefined)
            ?? STOP_TEXTS[failure.code] ?? { reason: "This step did not finish." };
  return `${reason} ${ended ? renew : retry}`;
}

/** Why a saved job stopped, and what can help. Null while no step waits for the player. */
export function stoppedJobText(job: Pick<AuthoringJobView, "status" | "stages">): string | null {
  // A job that was cancelled or applied keeps its failed steps, but nobody waits for them any more.
  if (["cancelled", "applied", "expired"].includes(job.status)) return null;
  const steps = new Map<string, string[]>(), ofWorld = job.stages.some(({ key }) => key === "world");
  for (const { key, failure } of stoppedStages(job)) {
    if (!failure) continue;
    const text = stopText(key, failure, job.status === "failed", ofWorld);
    steps.set(text, [...steps.get(text) ?? [], key]);
  }
  if (!steps.size) return null;
  // Several steps can stop for different reasons. Each reason then names its steps as their Retry buttons do.
  return steps.size === 1 ? [...steps.keys()][0]! : [...steps].map(([text, keys]) => `${keys.join(", ")}: ${text}`).join(" ");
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
