# Logs and correlation

The runtime emits structured Pino logs. Preserve JSON logs in production and index identifiers needed to trace one request across API and worker work.

The API accepts `X-Correlation-Id` or generates a UUID. Safe error responses include the correlation identifier. Also capture campaign, generation job, image job, accepted turn, provider/model, and retry identifiers where emitted.

Provider transport diagnostics may record endpoint origin, phase, timeout, status class, and latency. They must not record credentials, authorization headers, prompt bodies, private reasoning, raw rejected responses, or unnecessary story content.

When reporting a problem, include the smallest relevant structured log interval and redact private campaign text.

## Turn generation

Use `generationJobId` as the primary trace key for a turn. The worker lifecycle
events are:

- `turn_generation_claimed` — a worker has acquired the job lease.
- `turn_generation_started` — the worker has begun job execution.
- `turn_generation_provider_started` — a provider call has begun.
- `turn_generation_provider_result_received` - a provider invocation returned a result. In prepared execution this occurs before returned-identity checking and physical-attempt recording. For direct execution it occurs before applicable response-contract and cost writes.
- `turn_generation_post_response_failed` - an operation failed after provider receipt. The phase identifies returned-identity checking, physical-attempt finalization, response-contract binding or completion, or accounting. The event carries the original error code when it is allowlisted.
- `turn_generation_provider_completed` - the worker completed the provider call and its cost-recording step.
- `turn_generation_provider_failed` - the provider execution path threw. For output that predates post-response tracing, also check for a result-received event from the same invocation.
- `turn_generation_accounting_failed` — the provider returned, but writing its reported cost failed. The generation retains its existing retry or terminal behavior; this event does not imply another provider call.
- `turn_generation_stream_progress` — sampled primary-stream progress.
- `turn_generation_stream_persist_failed` — persisting a primary-stream update failed.
- `turn_generation_validation_completed` — output validation finished.
- `turn_generation_checkpoint_reused` - the active claim reused a saved result. Its `producingJobAttempt` identifies the original primary claim when the saved evidence establishes it.
- `turn_generation_scene_coverage_completed` — scene-coverage validation finished.
- `turn_generation_recovery_started` — an invalid or incomplete result is being repaired.
- `turn_generation_recoverable` — the job stopped in a retryable state.
- `turn_generation_requeued` — a retryable or failed job was placed back in the queue.
- `turn_generation_completed` — exactly one accepted turn was committed.
- `turn_generation_failure_observed` - the worker caught a terminal error and recorded its phase before attempting to save the failed job state.
- `turn_generation_failure_recording_failed` - the failed-state write did not apply or threw. Use `outcome` to distinguish the cases and `recordingErrorCode` for an allowlisted recording exception code when available.
- `turn_generation_failed` - the guarded write of the job's failed state succeeded.

The API also records one SSE lifecycle pair for each connection:

- `turn_generation_stream_connected`
- `turn_generation_stream_closed`

The principal correlation fields are:

```text
generationJobId
campaignId
workerId
jobAttempt
storyOperation
providerProfileId
providerResponseId
invocationId
physicalAttemptId
correlationId
```

`jobAttempt` identifies a durable worker claim; a requeue is followed by a new
claim with an incremented value. `storyOperation` distinguishes the primary
story call from recovery and scene-coverage work. `providerResponseId` links a
provider result where one is available. `correlationId` is the API request
identifier and is especially useful for matching one SSE connection's open and
close events; it is not a replacement for `generationJobId`.

Start with the job ID and claim attempt, then match provider events by operation
and by invocation or physical attempt ID when available. A result-received
event followed by a failure in `primary_result_checkpoint` or
`primary_preview_flush` points to an application write after provider receipt.
Use `generation_validation_record` for the initial validation evidence write,
`generation_review_checkpoint` for a review write, `turn_commit_entry` for the
transition into committing, and `turn_commit` for the accepted-turn transaction.
Check `turn_generation_completed` and the durable result turn ID to confirm an
accepted turn.

For a prepared OpenRouter SSE rejection, look for
`providerFailureOpenRouterErrorType` on the provider failure and terminal
observations. Match it to `openrouter_error_type` on the physical attempt using
`generationJobId`, `physicalAttemptId` and `providerResponseId`. The terminal
record can show `providerFailureHttpStatus: 200` and
`providerFailureUpstreamStatus: 400` together. If the type is unavailable,
use the provider response ID and observed timestamp for escalation.
See the [provider failure runbook](../runbooks/provider-failure-diagnostics.md).

`turn_generation_provider_completed` has optional fields that show the
effect of a provider's prompt cache. `inputTokens` is the whole prompt for
every provider type, cached tokens included; Anthropic reports cached tokens
apart from its input count, so its adapter adds them.

- `cachedInputTokens` is the part of `inputTokens` that the provider took from
  its cache. Zero means that the provider reported no cached tokens. A missing
  field means that it reported nothing. LM Studio native chat never reports it.
- `cacheWriteInputTokens` is the part of `inputTokens` that the provider wrote
  to its cache. Anthropic reports it; OpenRouter and OpenAI report it
  only for models with explicit caching. The same counts are stored with the
  physical attempt usage. Usage stored before this field existed has none.
- `firstOutputMs` is the time from dispatch to the first streamed story text.
  It includes queueing, prompt processing and any hidden reasoning. Calls that
  do not stream do not have it.

To compare the cached share over time, see
[Measure prompt caching](../runbooks/story-memory-rollout.md#measure-prompt-caching).

For provider calls, `streaming: true` identifies the primary browser-preview
call. Recovery provider calls report `streaming: false` and a recovery
`storyOperation`. `turn_generation_stream_progress` is sampled (rather than
emitted for every chunk) and records only `accumulatedChars` and
`narrationChars`, not story text.
