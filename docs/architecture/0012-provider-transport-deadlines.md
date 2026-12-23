# ADR 0012: Provider transport deadlines and diagnostics

## Status

Accepted

## Decision

Each provider profile stores an overall HTTP request deadline in milliseconds. New and migrated profiles default to 300,000 milliseconds (five minutes); the supported UI range is one to sixty minutes.

The Story Engine applies the deadline to text generation, embedding generation, image generation, and model discovery. Each request uses an abort signal for the exact overall wall-clock deadline and an Undici dispatcher whose header, body, and connection ceilings are set to the maximum supported profile deadline. This prevents an implicit transport timeout from preempting the profile deadline while the abort signal still enforces shorter configured values exactly.

Network failures are normalized as either `provider_request_timeout` or `provider_transport_error`. Safe diagnostic fields include provider type, operation, sanitized endpoint path, model, configured timeout, elapsed time, transport code, and low-level cause name/message. Prompts, request bodies, response bodies, and credentials are excluded.

The worker writes a base transport event and a job-correlated event to container standard error. Failed generation jobs also retain safe transport metadata in `recovery_metadata`, allowing the player Activity Log to identify the campaign, generation job, timeout, endpoint, and transport code while confirming that the accepted campaign turn was not changed.

## Consequences

Physical text attempts additionally retain bounded versioned HTTP/SSE/transport failure evidence: observed timestamp, statuses, finite reason/source, recognized limiter metadata, advisory retry timing and explicit response-start/output flags. A rejected HTTP request ID is distinct from successful response start; SSE failures retain actual HTTP 200. Public GET/SSE/reload diagnostics expose only the safe projection. Raw provider messages, error bodies, unrestricted headers, prompts and credentials remain prohibited in these fields and logs. Historical null evidence stays unknown. See [operator workflow](../runbooks/provider-failure-diagnostics.md).

Prepared OpenRouter Chat Completions streams also retain the first structured SSE error's documented type in the private physical-attempt ledger and correlated worker logs. The nullable column keeps that type outside the strict V1 failure evidence used for retry decisions.

- Slow local models can be given more than five minutes without being canceled by the Node HTTP client.
- Shorter deadlines can be selected independently for remote or auxiliary providers.
- Docker logs contain actionable transport causes even when the browser receives only a safe error message.
- Changing this setting affects subsequent requests only; in-flight requests retain the deadline with which they started.

## Abandoned replies and shutdown (2026-12-22)

A caller that stops reading a provider reply before its end must cancel it. The text stream reader, the bounded JSON reader, preset discovery, the LM Studio load step and image downloads do so. A reply left partly read never closes: the connection stays open with data waiting, and the request deadline no longer applies to it.

At shutdown the runtime first waits for its workers and server to stop, however long the provider requests take. What the provider transport still holds after that has no reader. The transport gives it five seconds, then ends the connections and logs `provider_transport_close_forced` with the number of provider destinations. That event means a caller abandoned a reply without cancelling it. The fix belongs in that caller.

## Manifest response diagnostics

For Manifest text profiles, the [gateway response headers](https://manifest.build/llm-gateway/docs/reference/headers) identify the model and provider that served a request. Keep the original model selection separate. With `auto`, the profile supplies the context and output limits. A reported fallback may use another model. A custom integration may replace its alias with its provider UUID while preserving the model suffix.

When Manifest answers itself, reject the reply before any content reaches a stream observer or the Story Engine. Classify the bounded assistant message locally. Keep only a safe explanation and validated routing fields. Unrecognized fields and missing headers supply no evidence.

Migration `0165_manifest_routing` adds nullable routing evidence to prepared physical attempts. Migrate before upgrading workers. Leave the column in place on binary rollback. The down migration refuses to discard recorded evidence. Legacy JSON jobs keep the routing details on the saved response or failure diagnostic. Accepted turns retain the serving identity in model metadata. Fallback indexes start at zero in storage and at one in the Story recovery panel.
