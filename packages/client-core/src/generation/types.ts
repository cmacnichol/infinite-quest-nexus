import type {
  GenerationActionResponse,
  GenerationResult,
  GenerationReviewDecisionRequest,
  GenerationReviewDetail,
  GenerationStreamSnapshot
} from "@infinite-quest/contracts";
import type { AbortSignalLike, Clock, PendingGenerationSubmission, PendingSubmissionStore } from "../ports.js";

export type GenerationSourceEvent =
  | { kind: "snapshot"; snapshot: GenerationStreamSnapshot }
  | { kind: "degraded"; reason: "stream_lost" | "poll_failed" | "invalid_snapshot"; consecutiveFailures: number };

export interface GenerationSnapshotSource {
  watch(jobId: string, signal: AbortSignalLike): AsyncIterable<GenerationSourceEvent>;
}

export type GenerationEvent =
  | { type: "status"; snapshot: GenerationStreamSnapshot }
  | { type: "narration"; text: string }
  | { type: "degraded"; reason: "stream_lost" | "poll_failed" | "invalid_snapshot"; consecutiveFailures: number }
  | { type: "detached"; jobId: string }
  | { type: "result_unavailable"; jobId: string; error: Error }
  | { type: "settled"; outcome: "completed"; result: GenerationResult }
  | { type: "settled"; outcome: "failed" | "cancelled" | "discarded" | "unrecoverable"; error: Error };

export type GenerationWorkflowProtocolErrorKind =
  | "watch_already_active"
  | "invalid_snapshot"
  | "source_ended_before_terminal"
  | "action_response_mismatch";

export class GenerationWorkflowProtocolError extends Error {
  readonly kind: GenerationWorkflowProtocolErrorKind;

  constructor(kind: GenerationWorkflowProtocolErrorKind, options: { cause?: unknown } = {}) {
    if (options.cause === undefined) {
      super(kind);
    } else {
      super(kind, { cause: options.cause });
    }
    this.name = "GenerationWorkflowProtocolError";
    this.kind = kind;
  }
}

export interface GenerationApiPort {
  enqueue(campaignId: string, request: import("@infinite-quest/contracts").GenerationRequest): Promise<import("@infinite-quest/contracts").GenerationEnqueueResponse>;
  enqueueReplacement(campaignId: string, request: import("@infinite-quest/contracts").GenerationRetryLatestRequest): Promise<import("@infinite-quest/contracts").GenerationEnqueueResponse>;
  syncStatus(campaignId: string): Promise<import("@infinite-quest/contracts").CampaignSyncStatus>;
  result(jobId: string): Promise<GenerationResult>;
  getReview(jobId: string): Promise<GenerationReviewDetail>;
  decideReview(jobId: string, request: GenerationReviewDecisionRequest): Promise<GenerationActionResponse>;
  retry(jobId: string): Promise<GenerationActionResponse>;
  cancel(jobId: string): Promise<GenerationActionResponse>;
  discard(jobId: string): Promise<GenerationActionResponse>;
}

type StoredAppendGenerationSubmission = Extract<PendingGenerationSubmission, { operationKind: "append" }> & {
  jobId?: string;
};

type StoredReplacementGenerationSubmission = Extract<PendingGenerationSubmission, { operationKind: "replace_latest" }> & (
  /** Until the server has confirmed the turn, this is the turn that the player wanted to replace. */
  | { jobId?: undefined; replacementTurnId?: string }
  | { jobId: string; replacementTurnId: string }
);

export type StoredGenerationSubmission =
  | StoredAppendGenerationSubmission
  | StoredReplacementGenerationSubmission;

type AppendGenerationSubmissionInput = Omit<
  Extract<StoredGenerationSubmission, { operationKind: "append" }>,
  "createdAt" | "jobId"
>;

type ReplaceLatestGenerationSubmissionInput = Omit<
  Extract<StoredGenerationSubmission, { operationKind: "replace_latest" }>,
  "createdAt" | "jobId" | "expectedTurnNumber"
>;

export type GenerationSubmissionInput =
  | AppendGenerationSubmissionInput
  | ReplaceLatestGenerationSubmissionInput;

interface GenerationRunBase {
  readonly campaignId: string;
  readonly jobId: string;
  watch(signal: AbortSignalLike): AsyncIterable<GenerationEvent>;
  retryGeneration(signal: AbortSignalLike): AsyncIterable<GenerationEvent>;
  getReview(): Promise<GenerationReviewDetail>;
  decideReview(request: GenerationReviewDecisionRequest): Promise<GenerationActionResponse>;
  cancelGeneration(): Promise<GenerationActionResponse>;
  discardGeneration(): Promise<GenerationActionResponse>;
  fetchResult(): Promise<
    | Extract<GenerationEvent, { type: "settled"; outcome: "completed" }>
    | Extract<GenerationEvent, { type: "result_unavailable" }>
  >;
}

export type GenerationRun = GenerationRunBase & (
  | { readonly operationKind: "append"; readonly replacementTurnId: null }
  | { readonly operationKind: "replace_latest"; readonly replacementTurnId: string }
);

export interface GenerationWorkflow {
  submit(campaignId: string, submission: GenerationSubmissionInput): Promise<GenerationRun>;
  /** Finds the turn that the server has for this campaign. It never sends one. */
  resume(campaignId: string): Promise<GenerationRun | null>;
}

export interface GenerationWorkflowDependencies {
  api: GenerationApiPort;
  source: GenerationSnapshotSource;
  clock: Clock;
  pendingSubmissions: PendingSubmissionStore;
}
