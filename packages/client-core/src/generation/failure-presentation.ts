import {
  projectSafeGenerationDiagnostic, providerFailureProjectionSchema,
  type GenerationFailureDiagnosticProjection, type GenerationResponseFormatProjection, type ProviderFailureProjectionV1, type SafeGenerationDiagnostic
} from "@infinite-quest/contracts";
import { NexusApiError } from "../errors.js";

/** The page with the setting that has to change. */
export type FailureSettingPlace = "providers" | "prompts" | "campaign_story" | "campaign_state";

export type GenerationFailurePresentation = Readonly<{
  /** What happened, as far as it is known. */
  cause: string;
  /** The one thing to do next. */
  nextStep: string;
  /** False when the same attempt cannot succeed any more. */
  retryable: boolean;
  setting: FailureSettingPlace | null;
  /** Replaces the discard button's own label. */
  discardLabel?: string;
}>;

const RESTART = "Discard this attempt, then start the turn again.";
const again = (cause: string, nextStep = "Try again."): GenerationFailurePresentation => ({ cause, nextStep, retryable: true, setting: null });
const restart = (cause: string, nextStep = RESTART): GenerationFailurePresentation => ({ cause, nextStep, retryable: false, setting: null });
/** An attempt keeps the settings that it started with, so a corrected one needs a new attempt. */
const change = (cause: string, step: string, setting: FailureSettingPlace): GenerationFailurePresentation =>
  ({ cause, nextStep: `${step}, discard this attempt, then start the turn again.`, retryable: false, setting });

const UNKNOWN = again("The turn stopped before it was finished. The reason is not known.");

type FailureCode = GenerationFailureDiagnosticProjection["code"];

const byCode: Readonly<Record<Exclude<FailureCode, "generation_failed">, GenerationFailurePresentation>> = {
  provider_account_limit: again("The account at the text provider has reached a credit or spending limit.", "Raise the limit at the provider, then try again."),
  provider_invalid_prompt: restart("The text provider did not accept the text of this turn.", "Discard this attempt, change your text, then start the turn again."),
  provider_rate_limited: again("The text provider has received too many requests.", "Wait a minute, then try again."),
  provider_authentication_failed: change("The text provider did not accept the API key, or the key may not use this model.", "Check the API key in the provider settings", "providers"),
  provider_route_unavailable: again("The text provider is not available right now.", "Wait a minute, then try again."),
  provider_model_unavailable: change("The text provider does not offer the selected model.", "Choose another model in the provider settings", "providers"),
  provider_refusal: restart("The text provider refused to write this turn.", "Discard this attempt, change your text, then start the turn again."),
  provider_schema_invalid: change("The text provider did not accept the required answer format.", "Change Structured output in the provider settings", "providers"),
  provider_schema_unsupported: change("The selected model does not support the required answer format.", "Change Structured output in the provider settings", "providers"),
  provider_schema_not_enforced: change("The text provider ignored the required answer format.", "Change Structured output in the provider settings", "providers"),
  provider_request_timeout: again("The text provider took too long to answer."),
  provider_transport_error: again("The connection to the text provider failed.", "Make sure that the provider is running, then try again."),
  empty_output: again("The model answered without any story text."),
  output_limit: again("The model's answer ended before the turn was complete.")
};

/** The provider's own answer says more than the general code. */
function byProviderAnswer(failure: ProviderFailureProjectionV1): GenerationFailurePresentation | null {
  if (failure.httpStatus === 402 || failure.limitSource === "openrouter_credits" || failure.limitSource === "openrouter_key_limit") return byCode.provider_account_limit;
  switch (failure.reason) {
    case "rate_limit": return byCode.provider_rate_limited;
    case "provider_unavailable": return byCode.provider_route_unavailable;
    case "model_unavailable": return byCode.provider_model_unavailable;
    case "authentication": return byCode.provider_authentication_failed;
    case "schema_invalid": return byCode.provider_schema_invalid;
    case "refusal": return byCode.provider_refusal;
    case "deadline": return byCode.provider_request_timeout;
    case "ambiguous_transport": return byCode.provider_transport_error;
    default:
      if (failure.source !== "http_error" || failure.httpStatus === null) return null;
      return failure.httpStatus >= 500 ? again("The text provider reported an error of its own.", "Wait a minute, then try again.")
        : failure.httpStatus >= 400 ? change("The text provider rejected the request.", "Check the model and the connection in the provider settings", "providers") : null;
  }
}

function byContext(diagnostic: SafeGenerationDiagnostic): GenerationFailurePresentation | null {
  switch (diagnostic.code) {
    case "context_budget_invalid":
    case "context_budget_exceeded":
      if (diagnostic.scope === "provider_request") return byContext({ ...diagnostic, code: "provider_context_overflow" });
      return change("The parts of the story that every turn needs do not fit into the space for them.", "Raise Story context in the campaign settings", "campaign_story");
    case "continuity_output_budget_exceeded":
      return change("The campaign's saved state is too long for the model's maximum answer.", "Raise Maximum output in the provider settings", "providers");
    case "provider_context_overflow":
      return change("The request for this turn is larger than the model can read.", "Check Context window in the provider settings", "providers");
    case "authoritative_context_invalid":
    case "tracker_update_identity_invalid":
    case "source_validation_failed":
      return change("The campaign's saved state has an entry that could not be used safely.", "Correct the campaign state", "campaign_state");
    case "prompt_override_incompatible":
      return change("A customized prompt does not work with this version.", "Update or reset the prompt", "prompts");
    case "extension_narration_limit_exceeded":
      return restart("The turn became longer than a turn may be.", "Discard this attempt, then start the turn again with a shorter length.");
    case "event_coverage_failed": return again("The answer left out an event that had to happen.");
    case "continuity_review_conflict": return restart("The new text contradicts the story so far.");
    case "continuity_review_unavailable": return restart("The new text could not be checked against the story so far.");
    case "prompt_protocol_upgrade_required": return restart("This attempt belongs to an earlier version or to earlier settings and cannot continue.");
    case "pov_character_unavailable":
      return { ...restart("The chosen point-of-view character can no longer lead this turn.", "Discard this attempt, then choose again."), discardLabel: "Discard and choose again" };
    // Both describe a turn that could go on, so neither is the reason for the stop.
    case "context_evidence_omitted":
    case "context_ready": return null;
  }
}

/**
 * Says in plain words why an attempt stopped and what to do next. It reads only closed public vocabularies, so no
 * provider text, prompt or key can appear, and it does not guess: without a known cause it says so.
 */
export function generationFailurePresentation(failure: Readonly<{
  status: string | null;
  failureDiagnostic?: GenerationFailureDiagnosticProjection | null | undefined;
  diagnostic?: unknown;
  responseFormat?: Pick<GenerationResponseFormatProjection, "preflight"> | null | undefined;
  /** The status of the server's answer to a retry that it did not start. */
  retryRefusal?: number | null;
}>, nowMs: number, time: Readonly<{ parseTimestamp(value: string): number; formatTimestamp(value: string): string }>): GenerationFailurePresentation {
  if (failure.responseFormat?.preflight === "identity_mismatch") return restart("The settings of the text provider changed after this attempt began.");
  const diagnostic = projectSafeGenerationDiagnostic(failure.diagnostic);
  const context = diagnostic ? byContext(diagnostic) : null;
  // A paused attempt can still carry the failure of an earlier try, and a failed one the context note of its start.
  const recorded = failure.status === "recoverable" ? null : failure.failureDiagnostic ?? null;
  const provider = providerFailureProjectionSchema.safeParse(recorded?.providerFailure).data;
  const known = recorded === null ? context
    : recorded.code === "generation_failed" ? (provider ? byProviderAnswer(provider) : null) : byCode[recorded.code];
  if (failure.retryRefusal) {
    // These answers come before the server looks at the attempt, so it can still go on later.
    if (failure.retryRefusal === 429) return again("The server has received too many requests.", "Wait a minute, then try again.");
    if (failure.retryRefusal === 408 || failure.retryRefusal >= 500) return again("The server could not start this attempt again.", "Wait a minute, then try again.");
    return known && !known.retryable ? known : restart("This attempt cannot be continued.");
  }
  if (known === null) return failure.responseFormat?.preflight === "unavailable"
    ? change("The text provider could not confirm the required answer format.", "Check Structured output in the provider settings", "providers") : UNKNOWN;
  if (known === byCode.provider_rate_limited && provider?.retryAt) {
    return { ...known, nextStep: time.parseTimestamp(provider.retryAt) > nowMs ? `Wait until ${time.formatTimestamp(provider.retryAt)}, then try again.` : "The suggested wait is over. Try again." };
  }
  return known;
}

export type GenerationStartFailurePresentation = Readonly<{
  cause: string;
  nextStep: string;
  setting: FailureSettingPlace | null;
  /** The server may have this turn after all. */
  outcomeUnknown: boolean;
  details: readonly string[];
}>;

const SEND_AGAIN = "then send the turn again.";
type StartCause = readonly [cause: string, nextStep: string, setting?: FailureSettingPlace];
const formatRefused: StartCause = ["The selected model cannot give the answer format that its provider profile requires.",
  `Choose another model or change Structured output in the provider settings, ${SEND_AGAIN}`, "providers"];
const pointOfViewRefused: StartCause = ["The chosen character cannot lead this turn.", `Choose another point of view, ${SEND_AGAIN}`];

const byRefusal: ReadonlyMap<string, StartCause> = new Map([
  ["required_response_schema_unverified", formatRefused],
  ["required_response_schema_unsupported", formatRefused],
  ["required_response_schema_incompatible", formatRefused],
  ["required_response_schema_inventory_unavailable", formatRefused],
  ["response_schema_v2_required", formatRefused],
  ["context_window_too_small", ["The model's context window leaves no room for the story beside the answer.",
    `Raise Context window or lower Maximum output in the provider settings, ${SEND_AGAIN}`, "providers"]],
  ["native_text_execution_unavailable", ["This server cannot use OpenRouter presets.", `Choose a model instead of a preset in the provider settings, ${SEND_AGAIN}`, "providers"]],
  ["no_text_provider", ["This campaign has no text provider.", `Set one up in the provider settings, ${SEND_AGAIN}`, "providers"]],
  ["selected_provider_unavailable", ["The text provider of this campaign is turned off or was removed.", `Choose another Text provider in the campaign settings, ${SEND_AGAIN}`, "campaign_story"]],
  ["provider_profile_changed_refresh_required", ["The settings of the text provider changed while the turn was being prepared.", "Send the turn again."]],
  ["idempotency_mismatch", ["The text that you sent before did reach the server, and its turn began.", `Reload the page to see that turn, ${SEND_AGAIN}`]],
  ["active_generation_exists", ["Another turn of this campaign is still being written.", "Reload the page to follow it."]],
  ["active_illustration", ["The picture of the latest turn is still being made.", `Wait until it is finished, ${SEND_AGAIN}`]],
  ["stale_current_turn", ["The story has gone on in another window.", `Reload the page, ${SEND_AGAIN}`]],
  ["pov_not_in_cast", pointOfViewRefused],
  ["pov_not_eligible", pointOfViewRefused],
  ["pov_character_unavailable", pointOfViewRefused],
  ["pov_game_mode", pointOfViewRefused],
  ["pov_context_unavailable", ["Another point of view needs Story Memory and character tracking.", `Choose the Starting Character, ${SEND_AGAIN}`]]
]);

/** The server decided against this request, so nothing of it is left there. A missing or broken answer proves nothing. */
export function isDefiniteStartRefusal(error: unknown): boolean {
  return error instanceof NexusApiError && error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 408;
}

/** Says why a turn did not start. Only the server's own coded refusals are quoted, and only as a detail. */
export function generationStartFailurePresentation(error: unknown): GenerationStartFailurePresentation {
  const answer = error instanceof NexusApiError ? error : null;
  const code = (answer?.details as { code?: unknown } | null | undefined)?.code;
  const details = answer === null ? [] : [
    ...(typeof code === "string" && isDefiniteStartRefusal(error) ? [answer.message] : []),
    `Answer of the server: HTTP ${answer.statusCode}.`,
    ...(answer.correlationId ? [`Correlation ID: ${answer.correlationId}`] : [])
  ];
  if (!isDefiniteStartRefusal(error)) return {
    cause: "The server did not confirm this turn, so it is not known whether it began.",
    nextStep: "Send the turn again. It will not be written twice.",
    setting: null, outcomeUnknown: true, details
  };
  const [cause, nextStep, setting]: StartCause = (typeof code === "string" ? byRefusal.get(code) : undefined)
    ?? (answer!.statusCode === 429 ? ["The server has received too many requests.", `Wait a minute, ${SEND_AGAIN}`]
      : answer!.statusCode === 404 ? ["The server did not find this campaign.", "Open it again from Campaigns."]
      : ["The server did not accept this turn.", `Reload the page, ${SEND_AGAIN}`]);
  return { cause, nextStep, setting: setting ?? null, outcomeUnknown: false, details };
}
