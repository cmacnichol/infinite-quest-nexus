# Provider failure diagnostics

Capture describes the observed rejection; it does not diagnose account exhaustion from HTTP 429 alone. Inspect the failed generation and its physical attempts without submitting another generation. Old rows with null evidence remain unknown. Never backfill a source from a later successful request.

## Read-only investigation

Use the server-resolved owner UUID and exact generation job UUID. In a read-only SQL session, bind `:owner_user_id` and `:generation_job_id` to those IDs:

```sql
BEGIN READ ONLY;
SELECT j.id AS generation_job_id, j.campaign_id, j.status, j.attempts,
       j.result_turn_id, a.id AS physical_attempt_id, a.candidate_ordinal,
       a.provider_response_id, a.reserved_at, a.dispatched_at,
       a.response_started_at, a.completed_at, a.outcome, a.failure_reason,
       a.emitted_output,
       a.failure_diagnostic->>'source' AS failure_source,
       a.failure_diagnostic->>'observedAt' AS observed_at,
       a.failure_diagnostic->>'httpStatus' AS http_status,
       a.failure_diagnostic->>'upstreamStatus' AS upstream_status,
       a.openrouter_error_type, a.manifest_routing,
       a.failure_diagnostic->'rejection'->>'reason' AS rejection_reason,
       a.failure_diagnostic->'rejection'->>'type' AS rejection_type,
       a.failure_diagnostic->'rejection'->>'code' AS rejection_code,
       a.failure_diagnostic->'rejection'->>'keyword' AS schema_keyword,
       a.failure_diagnostic->>'limitSource' AS limit_source,
       a.failure_diagnostic->>'upstreamCode' AS upstream_code,
       a.failure_diagnostic->>'retryAfterMs' AS retry_after_ms,
       a.failure_diagnostic->>'retryAt' AS retry_at,
       a.failure_diagnostic->>'metadataStatus' AS metadata_status
FROM generation_jobs j
JOIN prepared_text_physical_attempts a
  ON a.owner_user_id=j.owner_user_id AND a.logical_kind='story'
 AND a.logical_reservation->>'generationJobId'=j.id::text
WHERE j.owner_user_id=:'owner_user_id'::uuid
  AND j.id=:'generation_job_id'::uuid
ORDER BY a.reserved_at,a.id;
ROLLBACK;
```

The query excludes raw request bodies, prompts, provider responses, credentials and private reasoning. Do not replace its named columns with `SELECT *` or export `orchestration_private`. Preserve the owner/job predicates when correlating logs.

`recognized` means recognized metadata was retained, not that every field is known. `absent`, `unrecognized`, `malformed` and `oversized` describe capture availability. A null column predates capture or has no supported evidence. `unknown` source cannot identify OpenRouter versus an upstream provider. Corroborated inventory identity is optional; the most recent successful provider is not evidence for a rejected request. OpenRouter header-only attribution is accepted only for a verified OpenRouter endpoint. Numeric reset-header units are undocumented and remain null.

Keep the physical attempt ID, provider response ID and observed timestamp together. An OpenRouter generation ID can identify a rejected HTTP request even when metadata lookup returns 404; it never proves successful response start. Correlate existing IDs with the provider dashboard or existing request metadata, without pressing Retry or issuing a paid probe. Confirmed platform/upstream source requires recognized explicit evidence. A streaming error retains HTTP 200 separately from its upstream error status.

On prepared OpenRouter Chat Completions streams, `openrouter_error_type` retains the documented type from the first structured error frame, such as `context_length_exceeded` or `invalid_request`. The embedded 400 can coexist with HTTP 200 before any output. A null type leaves the specific cause unknown. For an unresolved failure, use the provider response ID and observed timestamp when escalating to OpenRouter. [OpenRouter error handling](https://openrouter.ai/docs/api_reference/errors-and-debugging#typed-error-codes)

## Understanding provider rejections

The editor's model checks, smoke command failure lines and correlated worker logs use local explanations of up to 180 characters. A server reporting an unimplemented `uniqueItems` constraint can identify that keyword. Unrecognized prose, HTML, authorization headers and echoed input are discarded. A generic status can still be useful when a server does not identify the cause. HTTP 429 alone does not establish that a credit limit was reached.

New private V1 evidence may include `rejection` with a fixed reason and recognized type, code or keyword. Generation activity and job streams omit this object. A provider request ID such as `x-request-id` stays separate from a generated response ID. Neither a safe explanation nor an ID authorizes a retry. No database migration or backfill is required. Older strict validators may decline to retry a new attempt after rollback.

## Player recovery

GET, SSE and campaign reload expose a bounded projection: statuses, source/reason, limiter source and retry timing. Provider identity, counters, upstream codes and OpenRouter error types remain operator evidence. The story shows one cause and one next step. The attempt ID, the recorded failure code, the provider's HTTP status and context notes are under **Technical details**, which is closed at first. Suggested retry time is advisory; an elapsed wait does not mean the provider is healthy. No clock, status read or reload sends a request.

Explicit Retry creates a new logical attempt. For a failed primary with validated, matching durable non-2xx HTTP rejection, no response start and no output, it sends the story request again without changing the old physical row. Owner, job, invocation, request hash/body and claim-attempt proofs must match. Plain requests, which run without a text execution plan, leave no physical row. For them the proof is the `lastFailureDiagnostic` that the worker saved when it marked the job failed: it must belong to the story request of the latest attempt. Ambiguous, stale, malformed, SSE or post-output evidence keeps the interrupted-output fence. Current Story presets still send one `@preset/<slug>` candidate per authorized logical invocation. Automatic retries require a separate policy design.

## Rollout and rollback

1. Take and verify the normal database backup.
2. Apply the additive `0140_prepared_text_openrouter_error_type` migration through the API or migrate role before starting the new worker.
3. Roll out compatible API and workers, then the frontend.
4. Only when authorized, inspect a naturally occurring failure or use a copied campaign for a canary. Do not generate merely to identify a past limiter.
5. Inspect safe evidence and confirm no accepted turn/state/Chronicle mutation on rejection.

Retain the additive column, captured attempts and costs on application rollback. The strict V1 `failure_diagnostic` JSON shape remains compatible with older retry readers. The down migration refuses to drop captured OpenRouter evidence. See [deployment](deployment.md), [transport diagnostics](../architecture/0012-provider-transport-deadlines.md), and [verification](../review/provider-failure-diagnostics-verification.md).
