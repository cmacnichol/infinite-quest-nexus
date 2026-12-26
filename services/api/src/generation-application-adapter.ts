import type {
  GenerationRequest,
  GenerationRetryLatestRequest
} from "../../../packages/contracts/src/generation.js";
import type { GenerationResult } from "../../../packages/contracts/src/client-api.js";
import { schemaAdmissionMessage } from "../../../packages/contracts/src/text-response-format.js";
import type { GenerationReviewDecisionRequest, GenerationReviewDetail } from "../../../packages/contracts/src/generation-review.js";
import {
  GenerationApplicationError,
  type EnqueueGenerationResult,
  type GenerationApplication,
  type GenerationJob,
  type GenerationMutationResult,
  type GenerationReviewDecisionResult,
  type OwnerScope
} from "../../../packages/application/src/index.js";

export type GenerationHttpError = Error & {
  statusCode: number;
  details?: unknown;
};

export type GenerationApplicationAdapter = Readonly<{
  enqueueGeneration(ownerScope: OwnerScope, campaignId: string, request: GenerationRequest): Promise<EnqueueGenerationResult>;
  enqueueLatestReplacement(ownerScope: OwnerScope, campaignId: string, request: GenerationRetryLatestRequest): Promise<EnqueueGenerationResult>;
  getGenerationJob(ownerScope: OwnerScope, jobId: string): Promise<GenerationJob>;
  getGenerationResult(ownerScope: OwnerScope, jobId: string): Promise<GenerationResult>;
  getGenerationReview(ownerScope: OwnerScope, jobId: string): Promise<GenerationReviewDetail>;
  decideGenerationReview(ownerScope: OwnerScope, jobId: string, request: GenerationReviewDecisionRequest): Promise<GenerationReviewDecisionResult>;
  retryGeneration(ownerScope: OwnerScope, jobId: string): Promise<GenerationMutationResult>;
  cancelGeneration(ownerScope: OwnerScope, jobId: string): Promise<GenerationMutationResult>;
  discardGeneration(ownerScope: OwnerScope, jobId: string): Promise<GenerationMutationResult>;
}>;

function generationHttpError(message: string, statusCode: number, details?: unknown): GenerationHttpError {
  return Object.assign(new Error(message), {
    statusCode,
    ...(details === undefined ? {} : { details })
  });
}

export function mapGenerationApplicationError(error: GenerationApplicationError): GenerationHttpError {
  const details = error.details;
  switch (details.reason) {
    case "idempotency_mismatch":
      return generationHttpError("The idempotency key was already used for a different generation request.", 409, { code: details.reason });
    case "provider_profile_changed_refresh_required":
      return generationHttpError("The selected text provider changed while this generation was being prepared. Refresh and try again.", 409, { code: "provider_profile_changed_refresh_required" });
    case "response_schema_v2_required":
      return generationHttpError("This provider needs V2 for structured output. Set NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true and verify the model, or choose Legacy JSON in Settings > Provider Profiles > Advanced model and provider settings > Structured output.", 409, { code: "response_schema_v2_required" });
    case "required_response_schema_incompatible":
      return generationHttpError(`The strict ${details.operation} schema uses constraints that fine-tuned OpenAI models do not support. Choose a model that supports this operation, or choose Legacy JSON under Structured output in the provider profile.`, 409,
        { code: "required_response_schema_incompatible", operation: details.operation });
    case "required_response_schema_unverified":
    case "required_response_schema_unsupported":
    case "required_response_schema_inventory_unavailable": {
      const failure = { code: details.reason, operation: details.operation };
      return generationHttpError(schemaAdmissionMessage(failure) ?? "The required response schema is unavailable.", 409, failure);
    }
    case "context_window_too_small":
      return generationHttpError("The context window of the selected model leaves no room for the story beside the answer. Raise Context window or lower Maximum output in Settings > Provider Profiles > Advanced model and provider settings.", 409, { code: details.reason });
    case "native_text_execution_unavailable":
      return generationHttpError("This OpenRouter preset requires native text execution, which is unavailable. Choose a concrete Model or enable native admission.", 409, { code: "native_text_execution_unavailable" });
    case "action_only_mode":
      return generationHttpError("This campaign accepts player actions only.", 400);
    case "story_only_scene_required":
      return generationHttpError("This Story Direction campaign accepts scene input only.", 400);
    case "turn_control_style_invalid":
      return generationHttpError("Campaign turn-control style is invalid. Refresh the campaign before trying again.", 409);
    case "turn_input_classification_removed":
      return generationHttpError("Turn classification was removed. Refresh and use the campaign turn-control setting.", 410, { code: "turn_input_classification_removed" });
    case "explicit_input_mode_mismatch":
      return generationHttpError("Explicit turn input mode does not match the resolved mode.", 400);
    case "classification_id_forbidden":
      return generationHttpError("Classification IDs are valid only for Auto input.", 400);
    case "classification_missing_or_expired":
      return error.kind === "conflict"
        ? generationHttpError("The Auto classification is missing, expired, consumed, or does not match this input.", 409)
        : generationHttpError("Auto input requires a current classification.", 400);
    case "classification_mode_mismatch":
      return generationHttpError("The submitted turn mode does not match the Auto classification.", 409);
    case "selected_provider_unavailable":
      return generationHttpError("Enabled text provider profile not found.", 400, { code: details.reason });
    case "no_text_provider":
      return generationHttpError("Select a text provider for this campaign or mark a default text provider.", 409, { code: details.reason });
    case "stale_current_turn":
      return generationHttpError(`Campaign is at turn ${details.actualTurnNumber}, not ${details.expectedTurnNumber}.`, 409, { code: details.reason });
    case "missing_latest_turn":
      return generationHttpError("The latest accepted turn was not found.", 404);
    case "active_generation":
      return generationHttpError("This campaign already has an active story generation.", 409, {
        code: "active_generation_exists",
        pendingGeneration: details.pendingGeneration ?? null
      });
    case "active_illustration":
      return generationHttpError("Wait for the latest turn illustration to finish before retrying the turn.", 409, { code: details.reason });
    case "result_not_completed":
      return generationHttpError(
        ["failed", "recoverable", "cancelled", "discarded"].includes(details.generationStatus ?? "")
          ? "Generation could not be completed."
          : `Generation is ${details.generationStatus}.`,
        409
      );
    case "retry_source_state":
      return generationHttpError("Only recoverable or failed generation jobs can be retried.", 409);
    case "review_decision_required":
      return generationHttpError("This generation is waiting for a review decision. Refresh the story page and use Retry in the review panel.", 409, { code: "generation_review_required" });
    case "retry_protocol_incompatible":
      return generationHttpError("This generation uses an incompatible prompt protocol. Discard it and enqueue a new generation.", 409);
    case "response_contract_identity_mismatch":
      return generationHttpError("The saved provider settings no longer match this job. Discard this generation and submit the turn again.", 409, { code: details.reason });
    case "story_memory_capability_unavailable":
      return generationHttpError("Story Memory capability is unavailable. Update the campaign enrollment or operator capability before enqueuing.", 409);
    case "story_memory_enforce_disabled":
      return generationHttpError("Story Memory enforce mode is disabled. Update the campaign enrollment or operator configuration before enqueuing.", 409);
    case "cancel_source_state":
      return generationHttpError("Only active generation jobs can be cancelled.", 409);
    case "discard_source_state":
      return generationHttpError("Only recoverable or failed generation jobs can be discarded.", 409);
    case "pov_not_in_cast":
      return generationHttpError("That character is not part of this campaign. Choose another point of view.", 422, { code: details.reason });
    case "pov_not_eligible":
      return generationHttpError("That character is not available as point of view. Turn it on in their profile, or choose someone else.", 422, { code: details.reason });
    case "pov_character_unavailable":
      return generationHttpError("The point-of-view character was removed or merged. Choose another point of view. To replace this turn, rewind first.", 422, { code: details.reason });
    case "pov_game_mode":
      return generationHttpError("The point of view can be changed only in Storyteller campaigns.", 422, { code: details.reason });
    case "pov_context_unavailable":
      return generationHttpError("Changing the point of view needs Story Memory and character tracking. Turn them on, or continue as the Starting Character.", 422, { code: details.reason });
    default:
      if (error.kind === "not_found") {
        return generationHttpError(details.campaignId ? "Campaign not found." : "Generation job not found.", 404);
      }
      return generationHttpError("Generation command could not be completed.", 409);
  }
}

async function mapApplicationErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GenerationApplicationError) throw mapGenerationApplicationError(error);
    throw error;
  }
}

export function createGenerationApplicationAdapter(application: GenerationApplication): GenerationApplicationAdapter {
  return {
    enqueueGeneration: (ownerScope, campaignId, request) => mapApplicationErrors(() =>
      application.enqueueAppend({ ownerUserId: ownerScope.ownerUserId, campaignId }, request)
    ),
    enqueueLatestReplacement: (ownerScope, campaignId, request) => mapApplicationErrors(() =>
      application.enqueueReplacement({ ownerUserId: ownerScope.ownerUserId, campaignId }, request)
    ),
    getGenerationJob: (ownerScope, jobId) => mapApplicationErrors(() =>
      application.getJob({ ownerUserId: ownerScope.ownerUserId, jobId })
    ),
    getGenerationResult: (ownerScope, jobId) => mapApplicationErrors(() =>
      application.getResult({ ownerUserId: ownerScope.ownerUserId, jobId })
    ),
    getGenerationReview: (ownerScope, jobId) => mapApplicationErrors(() =>
      application.getReview({ ownerUserId: ownerScope.ownerUserId, jobId })
    ),
    decideGenerationReview: (ownerScope, jobId, request) => mapApplicationErrors(() =>
      application.decideReview({ ownerUserId: ownerScope.ownerUserId, jobId }, request)
    ),
    retryGeneration: (ownerScope, jobId) => mapApplicationErrors(() =>
      application.retry({ ownerUserId: ownerScope.ownerUserId, jobId })
    ),
    cancelGeneration: (ownerScope, jobId) => mapApplicationErrors(() =>
      application.cancel({ ownerUserId: ownerScope.ownerUserId, jobId })
    ),
    discardGeneration: (ownerScope, jobId) => mapApplicationErrors(() =>
      application.discard({ ownerUserId: ownerScope.ownerUserId, jobId })
    )
  };
}
