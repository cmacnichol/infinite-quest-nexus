import type { GenerationJobStatus, PointOfViewErrorCode, ResponseSchemaOperationV2 } from "@infinite-quest/contracts";

export type GenerationApplicationErrorKind =
  | "not_found"
  | "conflict"
  | "invalid_state"
  | "stale_turn"
  | "provider_required"
  | "active_job";

export type GenerationApplicationErrorReason =
  | "idempotency_mismatch"
  | "provider_profile_changed_refresh_required"
  | "response_schema_v2_required"
  | "context_window_too_small"
  | "required_response_schema_unverified"
  | "required_response_schema_unsupported"
  | "required_response_schema_inventory_unavailable"
  | "required_response_schema_incompatible"
  | "native_text_execution_unavailable"
  | "action_only_mode"
  | "explicit_input_mode_mismatch"
  | "classification_id_forbidden"
  | "classification_missing_or_expired"
  | "classification_mode_mismatch"
  | "turn_input_classification_removed"
  | "story_only_scene_required"
  | "turn_control_style_invalid"
  | "selected_provider_unavailable"
  | "no_text_provider"
  | "stale_current_turn"
  | "missing_latest_turn"
  | "active_generation"
  | "active_illustration"
  | "result_not_completed"
  | "retry_protocol_incompatible"
  | "response_contract_identity_mismatch"
  | "story_memory_capability_unavailable"
  | "story_memory_enforce_disabled"
  | "review_decision_required"
  | "retry_source_state"
  | "cancel_source_state"
  | "discard_source_state"
  | PointOfViewErrorCode;

export type PendingGeneration = Readonly<{
  id: string;
  status: GenerationJobStatus["status"];
  action: string;
  operationKind: "append" | "replace_latest";
  expectedTurnNumber: number;
}>;

export type GenerationApplicationErrorDetails = Readonly<{
  campaignId?: string;
  reason?: GenerationApplicationErrorReason;
  operation?: ResponseSchemaOperationV2;
  expectedTurnNumber?: number;
  actualTurnNumber?: number;
  generationStatus?: GenerationJobStatus["status"];
  jobId?: string;
  pendingGeneration?: PendingGeneration | null;
  providerProfileId?: string;
  replacementTurnId?: string;
}>;

export class GenerationApplicationError extends Error {
  readonly kind: GenerationApplicationErrorKind;
  readonly details: GenerationApplicationErrorDetails;

  constructor(kind: GenerationApplicationErrorKind, details: GenerationApplicationErrorDetails = {}) {
    super(kind);
    this.name = "GenerationApplicationError";
    this.kind = kind;
    this.details = details;
  }
}
