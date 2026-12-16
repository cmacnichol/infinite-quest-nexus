# OpenAI API reference for an HTTP text-generation adapter (raw fetch)

Date: 2026-12-12

## Live Responses observations on 2026-12-15

The [#285 account check](https://github.com/cmacnichol/infinite-quest-nexus/issues/285#issuecomment-7758935047) at `d1199f34` used synthetic inputs. OpenAI returned `gpt-4.1-mini-2025-04-14` for `gpt-4.1-mini`. Plain turns and strict `story-native-v3-openai-wire-v2` passed whole and streamed.

Two isolated PostgreSQL workers used saved Required profiles, live probe records and a test credential replaced at outbound transport. The profiles set streaming to false and true respectively. Each duplicate enqueue returned the original job. Each job sent one live Story request with `store: false` and a 64-character cache key, completed and added exactly one accepted turn. On this build, omitting the streaming setting produced a different verification hash from explicit false.

A deliberately invalid outbound schema produced HTTP 400 and a persisted `provider_schema_unsupported` diagnostic with zero accepted turns. A duplicate choice injected into a live Storyteller response left the turn pending review. Explicit retry used live `choices-v2` and committed one turn. The Game control skipped this Storyteller review. Some successful runs also logged `provider_execution_failed`. Their cause remained unresolved.

A temporary smoke variant put shared synthetic world context in `input` and varied the final action. The immediate pair missed. A fresh pair with a short pause reported 0 then 6,912 cached tokens out of 7,030. A separate direct Responses pair reported 0 then 3,968 out of 4,189. The repository script at that commit repeated identical requests, so these measurements apply only to the modified probe and direct control.

The [#344 strict schema checks](https://github.com/cmacnichol/infinite-quest-nexus/issues/344#issuecomment-7758924198) returned HTTP 400 `invalid_json_schema` for a missing `type` at `properties.version` in both `cast-discovery-v1` and `cast-discovery-v2`, and at the nested finding basis kind in `continuity-review-v2-openai-wire`. Adding explicit types to untyped literal constraints in isolated probes (three nodes per cast schema and ten for continuity) yielded completed HTTP 200 responses. These variants established endpoint acceptance only and produced no verification records. The original `source-extraction-v1` passed. The failures were specific to the tested constraints.

## Live Responses observations on 2026-12-16

The follow-up used synthetic requests to the first-party Responses API with dialect revision 6 and `store: false`. The findings apply to the tested account, model, configuration and operations only.

The live checks covered [prompt caching (#339)](https://github.com/cmacnichol/infinite-quest-nexus/issues/339), [typed schemas (#344)](https://github.com/cmacnichol/infinite-quest-nexus/issues/344) and [character tracking (#365)](https://github.com/cmacnichol/infinite-quest-nexus/issues/365). Local PostgreSQL fixtures also verify parent scan completion and the exact quote, paragraph and turn for both tracking schemas.

### Whole and streamed output, strict schemas and implicit caching

At `49fe5800`, the repository's `runOpenAiSmoke` ran with `gpt-4.1-mini`, Required policy and `profileStreaming: true`. All nine requests passed and returned `gpt-4.1-mini-2025-04-14`. The five strict requests passed the application checks and produced five verification records.

| Request | Delivery | Input tokens per call | Output tokens per call |
| --- | --- | ---: | ---: |
| Plain turn | Whole and streamed (seven chunks) | 25 | 8 |
| Shared prefix, two questions | Whole | 7,027 | 15 |
| `story-native-v3-openai-wire-v2` | Whole and streamed | 568 | 175 |
| `cast-discovery-v1-openai-typed-v1` | Whole | 364 | 53 |
| `cast-discovery-v2-openai-typed-v1` | Whole | 447 | 86 |
| `continuity-review-v2-openai-typed-v1` | Whole | 436 | 21 |

The cache pair used the same 64-character key, identical developer instructions and stable user context, and different user questions about waypoints 12 and 13. OpenAI reported zero cached input tokens on the first call and 6,016 on the immediate second call. Both counts were present. The second call measured a hit without a delayed retry.

### Character tracking with saved profiles

A temporary PostgreSQL integration test used synthetic one-turn campaigns, saved Required profiles with streaming enabled and a placeholder credential replaced only at outbound transport. The first test transport blocked model discovery, so both previews stopped before generation. After allowing the first-party model list, the harness repeated only the cast schema checks with the smoke script's validation loop. Each run passed the matching live record directly to the API and worker. The model, endpoint, route configuration hash, schema hash and whole delivery matched. No production registry changed.

Both previews selected the intended profile without a generation request. Each job made one strict, nonstreaming call to the same model snapshot. Each stored request body matched the bytes sent. Both jobs completed, recorded one Observation with the expected field and value, and left the single accepted turn and its narration unchanged.

| Character tracking provider | Wire schema | Input / output tokens | Scan result |
| --- | --- | ---: | --- |
| Explicit profile | `cast-discovery-v2-openai-typed-v1` | 1,014 / 86 | Job complete. Parent scan still running at the last read. The test checked the wrong property for the quote, so exact quote equality remains unverified here. |
| Inherited Story profile | `cast-discovery-v1-openai-typed-v1` | 709 / 89 | Initially queued in the shared fixture. An isolated rerun with a fresh v1 record and a scheduler step after publication completed the scan with one completed turn. The stored quote, paragraph and source turn matched. |

In total, the `gpt-4.1-mini` checks used 14 Responses requests (nine smoke requests, three repeat cast probes and two worker calls) and two model list reads. The saved-profile Story generation and failure controls above are from December 15.

### Explicit prompt caching and reasoning settings

On a local test merge of #402 and #403 with the same executable code as `49fe5800`, a plain request for `gpt-5-mini` returned HTTP 404. That model was absent from the account's list. The result does not establish retirement. The following check used the listed `gpt-6.2-sol`, which both responses returned.

Two calls through `callTextProvider` used native defaults of 40,960 context tokens and 25,000 output tokens with a per-request output cap of 512, `reasoning.effort` set to `low` and no summary requested. They ran about three seconds apart with the same key, identical developer instructions and stable user prefix, and different final questions. Both used explicit mode and placed the cache breakpoint on the stable user block.

| Request | Input tokens | Output tokens | Cache writes | Cache reads | Reasoning tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| First | 1,642 | 5 | 1,620 | 0 | 0 |
| Second | 1,642 | 5 | 0 | 1,620 | 0 |

Both calls returned the correct visible answer. The second measured reuse of the marked prefix for #339. The API accepted the reasoning setting and reported zero reasoning tokens. Neither response reported an explicit charge and no model price was configured. No billed amount was verified. Partial usage and cost ledger checks used fixtures only.

## Pages read

All pages are official OpenAI developer documentation. Source URLs are given per fact below. No page failed to load. Several large reference pages were read in chunks; where a chunk did not contain a field, the field is marked "not found in the docs".

- https://developers.openai.com/api/docs (index)
- https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create (Chat Completions create)
- https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/ (Chat streaming chunk)
- https://developers.openai.com/api/reference/resources/responses/methods/create (Responses create, read in 6 chunks)
- https://developers.openai.com/api/reference/resources/responses/streaming-events/ (read only the first 200,000 of about 1.9M characters; payloads not reached)
- https://developers.openai.com/api/reference/overview (headers)
- https://developers.openai.com/api/docs/guides/streaming-responses.md
- https://developers.openai.com/api/docs/guides/prompt-caching.md
- https://developers.openai.com/api/docs/guides/structured-outputs.md (first 100,000 of about 155,000 characters)
- https://developers.openai.com/api/docs/guides/reasoning.md
- https://developers.openai.com/api/docs/guides/migrate-to-responses.md
- https://developers.openai.com/api/docs/models.md
- https://developers.openai.com/api/docs/guides/error-codes.md
- https://developers.openai.com/api/docs/guides/rate-limits.md
- https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics.md (listed in the index; not read)

### Pages read on 2026-12-13 (open details, issue 281)

Facts marked "(2026-12-13)" below come from these pages. The streaming-events reference was read in full this time, as its Markdown form, and searched by section.

- https://developers.openai.com/api/reference/resources/responses/streaming-events.md (full page, about 1.9M characters)
- https://developers.openai.com/api/reference/resources/responses/methods/create.md (`temperature` and `top_p` entries)
- https://developers.openai.com/api/reference/resources/models/methods/list
- https://developers.openai.com/api/docs/guides/streaming-responses.md
- https://developers.openai.com/api/docs/guides/reasoning.md
- https://developers.openai.com/api/docs/guides/error-codes.md
- https://developers.openai.com/api/docs/guides/rate-limits.md
- https://developers.openai.com/api/docs/guides/latest-model.md
- https://developers.openai.com/api/docs/models/gpt-6.3-astra.md, https://developers.openai.com/api/docs/models/gpt-6-sol.md, https://developers.openai.com/api/docs/models/gpt-5.5.md
- https://developers.openai.com/api/reference/overview.md
- https://developers.openai.com/llms.txt (docs index)
- https://github.com/openai/openai-openapi/blob/main/openapi.yaml (official OpenAPI spec, branch `main`, last pushed 2026-12-12). Cited below as "spec" with the schema or path name.
- Secondary evidence, official SDK source: https://github.com/openai/openai-python/blob/main/src/openai/_streaming.py and the `types/responses/` event classes (`response_text_delta_event.py`, `response_completed_event.py`, `response_error_event.py`).
- For the `prompt_cache_key` entry (issue 290): https://developers.openai.com/api/reference/resources/responses/methods/create.md (body parameters) and https://github.com/openai/openai-python/blob/main/src/openai/types/responses/response_create_params.py. Nexus sends a 64-character hexadecimal key; a live account has not confirmed whether the API enforces a shorter limit.

### Page read on 2026-12-13 (structured output, issue 284)

Facts marked "(2026-12-13, issue 284)" below come from this page, read in full (both halves of about 155,000 characters).

- https://developers.openai.com/api/docs/guides/structured-outputs.md (sections "Supported schemas" and the streaming example)

## 1. Base URL, auth, headers

| Item | Value | Source |
|---|---|---|
| Base URL | `https://api.openai.com/v1` (inferred from the examples; the docs do not state it as a single sentence) | models.md, error-codes.md examples |
| Auth | `Authorization: Bearer <API key or short-lived access token>` | models.md |
| Key handling | Keys are secrets; load them server-side from an env var or KMS. Revoked keys stop working within a few seconds. | models.md |
| `OpenAI-Organization` (request) | Selects the organization. Recommended when the caller belongs to several organizations or uses a legacy user key. | overview |
| `OpenAI-Project` (request) | Selects the project; same rules as above. | overview |
| `x-request-id` (response) | Server-generated unique request ID. Docs recommend logging it. | overview |
| `X-Client-Request-Id` (request) | Optional caller-supplied ID; ASCII, max 512 characters, otherwise HTTP 400. Not added automatically. | overview |
| `openai-organization` (response) | Organization associated with the response. Distinct from the request header. | overview |
| `OpenAI-Beta` | not found in the docs | overview |
| `Idempotency-Key` | not found in the docs | overview |
| `Content-Type` | not stated on the pages read (JSON bodies are shown in examples) | - |

## 2. Chat Completions (`POST /v1/chat/completions`)

Source: Chat Completions create reference.

**Required:** `messages` (array, min 1; roles `developer`, `system`, `user`, `assistant`, `tool`, `function`), `model` (string).

| Field | Type / default | Notes from docs |
|---|---|---|
| `max_completion_tokens` | integer or null | Caps visible output plus reasoning tokens. |
| `max_tokens` | integer or null | "Deprecated in favor of `max_completion_tokens`. Not compatible with o-series models." |
| `reasoning_effort` | string or null, default `medium` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Support varies by model. |
| `verbosity` | `low`/`medium`/`high`/null, default `medium` | Response length. |
| `temperature` | number or null, default `1` | Range 0 to 2. Docs recommend changing this or `top_p`, not both. Per-model rejection: not found in the docs. |
| `top_p` | number or null, default `1` | Range 0 to 1. |
| `frequency_penalty` / `presence_penalty` | number or null, default `0` | Range -2 to 2. |
| `seed` | integer or null | Beta; determinism not guaranteed. |
| `stop` | string or array (max 4) or null | "Not supported with `o3` or `o4-mini`." |
| `logit_bias` | map or null | Range -100 to 100. |
| `logprobs` / `top_logprobs` | boolean / integer 0 to 20 | `top_logprobs` requires `logprobs: true`. |
| `n` | integer or null, default `1` | Newer models reject an explicit `n`, even `1`. Billed for all choices. |
| `response_format` | `text` (default), `json_schema` (preferred), `json_object` (older JSON mode) | Structured Outputs use `json_schema`. |
| `modalities`, `audio`, `prediction` | see reference | Audio output and Predicted Outputs. |
| `tools`, `tool_choice`, `parallel_tool_calls` | `parallel_tool_calls` default `true` | `functions`/`function_call` are deprecated in favor of `tools`/`tool_choice`. |
| `stream` | boolean or null, default `false` | SSE. |
| `stream_options` | object or null | Only with `stream: true`. Contains `include_usage` and `include_obfuscation`. |
| `store` | boolean or null, default `false` | Stores output for distillation or evals. |
| `metadata` | object or null | Up to 16 pairs; keys max 64 chars, values max 512. |
| `prompt_cache_key` | string or null | Replaces `user` for caching. |
| `prompt_cache_options` | object, default `mode: implicit`, `ttl: "30m"` | GPT-5.6 and later only. `mode`: `implicit` or `explicit`. `ttl` currently only `30m`. |
| `prompt_cache_retention` | `in_memory`, `24h`, or null | **Deprecated**; use `prompt_cache_options.ttl`. For GPT-5.5, GPT-5.5 Pro and later only `24h`. |
| `user` | string or null | Being replaced by `safety_identifier` and `prompt_cache_key`. |
| `safety_identifier` | string or null, max 128 chars | Stable per-user ID, ideally hashed. |
| `service_tier` | `auto` (default), `default`, `flex`, `scale`, `priority`, `fast`, or null | `auto` uses the project setting (default `default`). |

**Roles.** Both `developer` and `system` are listed. The fetched pages do not say `system` is legacy. The migration guide maps standing rules to a first `developer` message in Responses `input`, or to top-level `instructions`.

**`max_tokens` vs `max_completion_tokens` by model.** The docs mark `max_tokens` deprecated and say it is not compatible with o-series models. Which other models require which: not found in the docs.

**Response (`chat.completion`).** `id`, `object` (`"chat.completion"`), `created`, `model`, `choices[]` (`index`, `finish_reason`, `logprobs`, `message`), optional `usage`, `service_tier`, `system_fingerprint`, `metadata`, `moderation`.
- `message`: `role` (`"assistant"`), `content` (string or null), `refusal`, `tool_calls`, `annotations`, `audio`, deprecated `function_call`.
- `finish_reason` values: `stop`, `length`, `tool_calls`, `content_filter`, `function_call` (deprecated).

## 3. Responses API (`POST /v1/responses`)

Sources: Responses create reference; migrate-to-responses.md.

**Recommendation.** Migrate guide: "While Chat Completions remains supported, Responses is recommended for all new projects." and "We recommend migrating all flows to the Responses API over time." Chat Completions is not called legacy or deprecated. The Assistants API is described as "officially sunset on August 26, 2026."

**Field mapping (from migrate guide).**
- `messages[]` becomes `input` (string or array of items).
- Standing rules: a first `developer` message in `input`, or top-level `instructions` for a single turn.
- `choices` becomes `output` (array of items).
- `response_format` becomes `text.format`.
- `n`: not supported; Responses returns one generation.
- Function definitions are internally tagged; `strict` defaults differ.
- `max_tokens` / `max_completion_tokens` map to `max_output_tokens`, per the reference (the migrate page does not state this).

**Request fields (Responses create).**

| Field | Type / default | Notes |
|---|---|---|
| `input` | string, or array of input items | Items: messages with role `user`, `assistant`, `system`, `developer`; `input_text`, `input_image`, `input_file`, `input_audio`; tool call and output items. |
| `instructions` | string or null | System or developer message. |
| `text` | object | `text.format` (`type`: `text`, `json_schema`, `json_object`), `text.verbosity` (`low`/`medium`/`high`/null, default `medium`). |
| `text.format` for JSON schema | `type: "json_schema"`, `name` (required, max 64 chars, letters/digits/underscore/dash), `schema` (required), `description`, `strict` (default `false`) | From the reasoning guide's configuration_update section and the structured-outputs guide. |
| `max_output_tokens` | integer or null, min 16 | Caps visible output and reasoning tokens. |
| `store` | boolean or null, default `true` | Chat Completions default is `false`; Responses default is `true`. |
| `previous_response_id` | string or null | Chains responses. "All previous input tokens for responses in the chain are billed as input tokens." |
| `temperature` | number or null, default `1`, range 0 to 2 | Reference: change this or `top_p`, not both. No model is named as rejecting it (2026-12-13). See section 9. |
| `top_p` | number or null, default `1`, range 0 to 1 | Same as `temperature`. |
| `reasoning` | object or null | `effort` (default `medium`; `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `summary` (e.g. `auto`), `context` (`auto`, `current_turn`, `all_turns`), `mode`, `experimental`; `generate_summary` deprecated. |
| `prompt_cache_key` | string or null, optional | Top-level body field, between `prompt` and `prompt_cache_options` in the reference. "Used by OpenAI to cache responses for similar requests to optimize your cache hit rates. Replaces the `user` field." No length limit is stated in the reference or in the official Python SDK's `response_create_params.py`, which do state limits for `metadata` and `safety_identifier` (2026-12-13; sources below). |
| `prompt_cache_retention` | `in_memory`, `24h`, or null | **Deprecated**; use `prompt_cache_options.ttl`. |
| `prompt_cache_options` | object: `mode` (`implicit`/`explicit`), `ttl` (`"30m"` or `"12h"`), `prewarm` (boolean), `comparison_response_id` | `12h` is Responses only. |
| `service_tier` | `auto` (default), `default`, `flex`, `scale`, `priority`, `fast`, `ultrafast` | |
| `stream` | boolean or null, default `false` | |
| `stream_options` | object `{ include_obfuscation }` or null | |
| `tools`, `tool_choice` (`none`, `auto`, `required`, or object forms), `parallel_tool_calls` (default `true`) | | |
| `truncation` | `"auto"` / `"disabled"` / null, default `"disabled"` | |
| `background` | boolean, default `false` | |
| `include` | array | e.g. `reasoning.encrypted_content`, `message.output_text.logprobs`. |
| `user` | string or null | Deprecated; docs point to `safety_identifier` and `prompt_cache_key`. |
| `safety_identifier` | string or null, max 128 chars | |
| `metadata` | object or null | Up to 16 pairs; keys max 64 chars, values max 512. |

**Response object.** `id`, `created_at` (Unix seconds), `error` (object or null), `incomplete_details` (`{ reason }` or null), `instructions`, `model`, `output`, `status`, `usage`, and more.
- `status` values: `completed`, `failed`, `in_progress`, `cancelled`, `queued`, `incomplete`.
- `incomplete_details.reason` values: `max_output_tokens`, `max_messages`, `content_filter`, `steered`, `reasoning_deadline_exceeded`.
- Reasoning output items: `status` (`in_progress`, `completed`, `incomplete`) is item-level, not response-level.

## 4. Streaming

**Chat Completions.** Source: Chat streaming-events reference.
- Each chunk is a `chat.completion.chunk` object. `id` is the same on every chunk. `created` is the same on every chunk.
- `choices[]` has `delta`, `index`, `finish_reason`, `logprobs`.
- `delta` fields: `role` (`developer`, `system`, `user`, `assistant`, `tool`), `content` (string or null), `refusal` (string or null), `tool_calls` (array with `index`, `id`, `function` {`name`, `arguments`}, `type: "function"`).
- `finish_reason` is null while streaming. Values: `stop`, `length`, `tool_calls`, `content_filter`, `function_call` (deprecated).
- Usage: with `stream_options: {"include_usage": true}`, the last chunk has an empty `choices` array and carries `usage` for the whole request. It is null on other chunks. The final usage chunk may not arrive if the stream is interrupted or cancelled.
- Wire framing: chunks are data-only SSE frames. On normal completion the last frame is `data: [DONE]`. `[DONE]` is literal text, not JSON, and has no `event:` line (spec, `POST /chat/completions` 200 description; read 2026-12-13). The `stream` field description says the same: the stream is "terminated by a `data: [DONE]` message".
- Mid-stream errors: if a failure occurs after streaming starts, a data frame may hold a JSON object with an `error` field instead of a chunk. An interrupted stream may end without `[DONE]` (spec, same description; read 2026-12-13).

**Responses API.** Sources: streaming-responses.md; Responses streaming-events reference (read in full on 2026-12-13); spec.
- Enable with `stream: true`. Transport is SSE. WebSocket mode is a separate transport.
- Event names named in the guide: `response.created`, `response.output_text.delta`, `response.output_text.done`, `response.completed`, `response.incomplete`, `response.failed`, `error`.
- Events carry a `type` property and a `sequence_number` (integer).
- `response.output_text.done` finalizes one text part, not the whole response.
- Treat streamed text as provisional until `response.completed` arrives.
- The guide warns the iterator "can return without an exception even when the response is unfinished." Check for a completed, failed, or incomplete event.
- Background + streaming: resume from the last saved event cursor (cursor format not stated).

**Responses wire framing (2026-12-13).** The spec's streaming example for `POST /responses` (path `/responses`, example "Streaming") shows each event as an `event: <type>` line followed by a `data: <json>` line and a blank line. The JSON `type` matches the `event:` name. The example also shows an SSE comment line (`: Intermediate response events omitted.`). The 200 response lists `text/event-stream` with schema `ResponseStreamEvent`.

**`[DONE]` on Responses (2026-12-13).** Not stated. No Responses page or spec entry mentions `[DONE]`. The spec example stream ends at `event: response.completed` with no `[DONE]` line after it. The streaming-events reference documents no `[DONE]` or `done` event. The official Python SDK stops reading on a `[DONE]` data line in its shared stream loop for all endpoints (`_streaming.py`), so that does not show that Responses sends one. Adapter rule that follows from this: treat `response.completed`, `response.incomplete` or `response.failed` as the end; ignore a `[DONE]` line if one arrives; treat a stream that closes without one of those three events as broken.

**Where usage arrives (2026-12-13).** Usage is inside the `response` object of the terminal event, at `response.usage` (`ResponseUsage`). The streaming-events reference shows it in the `response.completed` example. Shape: `input_tokens`, `input_tokens_details` {`cached_tokens`, `cache_write_tokens`, optional `cache_write_tokens_details` {`ttl_30m_tokens`, `ttl_12h_tokens`}}, `output_tokens`, `output_tokens_details` {`reasoning_tokens`}, `total_tokens`. On `response.failed` and `response.incomplete` the field is typed `optional ResponseUsage or null`, and both examples show `"usage": null`. The docs do not say whether usage is filled in on those two events in practice. The delta events carry no usage.

**Event payloads (2026-12-13).** Source: streaming-events reference, one section per event; the spec schemas match. Examples below are shortened (`...` marks removed fields).

`response.output_text.delta` (`ResponseTextDeltaEvent`). Fields: `type`, `item_id` (string), `output_index` (integer), `content_index` (integer), `delta` (string), `logprobs` (array of `{ token, logprob, top_logprobs? }`), `sequence_number`. Example from the page:

```json
{"type":"response.output_text.delta","item_id":"msg_123","output_index":0,"content_index":0,"delta":"In","sequence_number":1,"logprobs":[]}
```

`response.completed` (`ResponseCompletedEvent`). Fields: `type`, `response` (the full Response object), `sequence_number`. Example (shortened):

```json
{"type":"response.completed","sequence_number":1,"response":{"id":"resp_123","object":"response","status":"completed","completed_at":1740855870,"error":null,"incomplete_details":null,"model":"gpt-6.3-astra","store":false,"output":[{"id":"msg_123","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"In a shimmering forest ...","annotations":[],"logprobs":[]}]}],"usage":{"input_tokens":0,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"output_tokens":0,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":0}, "...": "..."}}
```

`response.incomplete` (`ResponseIncompleteEvent`). Same three fields. In the example `response.status` is `"incomplete"`, `incomplete_details` is `{"reason":"max_output_tokens"}`, `error` is null, `output` is `[]`, `usage` is null.

```json
{"type":"response.incomplete","sequence_number":1,"response":{"id":"resp_123","status":"incomplete","completed_at":null,"error":null,"incomplete_details":{"reason":"max_output_tokens"},"output":[],"usage":null, "...": "..."}}
```

`response.failed` (`ResponseFailedEvent`). Same three fields. `response.status` is `"failed"` and `response.error` is a `ResponseError`: `code` (enum), `message` (string), optional `misalignment` object. Listed `code` values include `server_error`, `rate_limit_exceeded`, `invalid_prompt`, `data_residency_mismatch`, `bio_policy`, `misalignment_policy_violation`, `vector_store_timeout`, and image errors (`invalid_image`, `image_too_large`, and others; 21 in all).

```json
{"type":"response.failed","sequence_number":1,"response":{"id":"resp_123","status":"failed","completed_at":null,"error":{"code":"server_error","message":"The model failed to generate a response."},"incomplete_details":null,"output":[],"usage":null, "...": "..."}}
```

`error` (`ResponseErrorEvent`). Fields, all required: `type` (always `"error"`), `code` (string or null), `message` (string), `param` (string or null), `sequence_number`. The fields sit at the top level; there is no nested `error` object and no error `type` such as `server_error`. Example from the page:

```json
{"type":"error","code":"ERR_SOMETHING","message":"Something went wrong","param":null,"sequence_number":1}
```

Whether a `response.failed` event follows an `error` event, or the stream simply ends: not stated.

## 5. Prompt caching

Source: prompt-caching.md.

**2026-12-16 implementation check.** The [prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) describes models that append top-level instructions after eligible breakpoints. Native Responses revision 6 instead starts `input` with developer instructions, then separates stable user rules and canon from the changing action. For recognized models supporting explicit mode, Nexus marks that stable user block. The [Responses reference](https://developers.openai.com/api/reference/resources/responses/methods/create) defines the message roles, breakpoint and reasoning fields. A repeated campaign key alone cannot demonstrate prefix reuse.

- **Trigger.** Automatic: "enabled by default for supported OpenAI models." On GPT-5.6 and later, `prompt_cache_options.mode` is `implicit` (default; OpenAI picks breakpoints) or `explicit` (caller sets `prompt_cache_breakpoint`). Earlier models support implicit only.
- **Minimum size.** GPT-5.6 and later: 1,024 visible input tokens minimum cacheable prefix; hidden system content does not count. Earlier models: the minimum varies with tools, images, output schemas, reasoning effort, and verbosity.
- **Start of prompt.** The cacheable prefix is the unchanged leading tokens: instructions, developer messages, tool definitions, conversation history. The whole rendered prefix must match; a change before a breakpoint prevents a match.
- **`prompt_cache_key`.** Before GPT-5.6: a stable key that influences routing; it does not guarantee a hit; about 15 requests per minute per key suggested for busy groups. GPT-5.6 and later: optional; used for separate cache accounting (for example per customer).
- **Retention.** GPT-5.6 and later: `prompt_cache_options.ttl` is `"30m"` (default) or `"12h"` (Responses only); per-breakpoint override via `prompt_cache_breakpoint.ttl`. Earlier models: `prompt_cache_retention` is `in_memory` or `24h`. For GPT-5.5 and GPT-5.5 Pro only `24h`. Orgs without Zero Data Retention default to `24h`; orgs with ZDR default to `in_memory`.
- **Deprecation.** The guide says, for GPT-5.6 and later, "Replace `prompt_cache_retention` with `prompt_cache_options.ttl`."
- **Usage fields.**
  - Responses: `usage.input_tokens_details.cached_tokens`; writes at `usage.input_tokens_details.cache_write_tokens`, with `cache_write_tokens_details` (`ttl_30m_tokens`, `ttl_12h_tokens`).
  - Chat Completions: the prompt-caching guide does not cover this. The Chat reference usage object lists `prompt_tokens_details.cached_tokens` and `prompt_tokens_details.cache_write_tokens`.

## 6. Usage objects

**Responses** (`usage`, source: Responses create reference): `input_tokens`, `input_tokens_details` {`cached_tokens`, `cache_write_tokens`, `cache_write_tokens_details`}, `output_tokens`, `output_tokens_details` {`reasoning_tokens`}, `total_tokens`. In a stream the same object arrives as `response.usage` inside the terminal event; see section 4 (2026-12-13).

**Chat Completions** (`usage`, source: Chat create reference): `prompt_tokens`, `completion_tokens`, `total_tokens` (each default 0); `prompt_tokens_details` {`cached_tokens`, `cache_write_tokens`, `audio_tokens`, `image_tokens`, `text_tokens`}; `completion_tokens_details` {`reasoning_tokens`, `audio_tokens`, `accepted_prediction_tokens`, `rejected_prediction_tokens`, `text_tokens`}.

Reasoning tokens are not visible through the API; they use context and are billed as output (reasoning guide).

## 7. Refusals, finish reasons, incomplete statuses

- **Chat Completions:** `finish_reason` `stop`, `length`, `tool_calls`, `content_filter`, `function_call` (deprecated). Refusals appear in `message.refusal`.
- **Responses:** refusals appear as a content item with `type == "refusal"` and a `refusal` value (structured-outputs guide). Incomplete: `status == "incomplete"` with `incomplete_details.reason == "max_output_tokens"` (also `content_filter` and others per the reference). The guide does not define a `finish_reason` for Responses.
- The structured-outputs guide says the schema constrains "completed, non-refusal model output."

## 8. Structured outputs

Source: structured-outputs.md (first 100,000 characters only).
- Responses: `text: { format: { type: "json_schema", name, schema, strict: true } }`. `description` is optional.
- Chat: `response_format: { type: "json_schema", json_schema: {...} }`. The guide says Responses is the focus; the exact Chat `json_schema` wrapper keys were not confirmed in the chunk read.
- JSON mode: `text.format.type: "json_object"` (Responses) or `response_format: {type: "json_object"}` (Chat). Listed compatible models include `gpt-3.5-turbo`, `gpt-4-*`, `gpt-4o-*`, and compatible GPT-5 models. A requirement to mention JSON in the messages: not found in the docs as read.
- Schema practice in examples: `"additionalProperties": false`; all properties in `required`; nullable types as `["string", "null"]`; recursion via `$ref`/`$defs`.

**Supported schemas (2026-12-13, issue 284).** Source: structured-outputs.md, section "Supported schemas".
- Supported types: `string`, `number`, `boolean`, `integer`, `object`, `array`, `enum`, `anyOf`.
- Supported keywords: strings `minLength`, `maxLength`, `pattern`, `format`; numbers `multipleOf`, `maximum`, `exclusiveMaximum`, `minimum`, `exclusiveMinimum`; arrays `minItems`, `maxItems`. Fine-tuned models do not support these string, number and array keywords, nor `patternProperties`.
- Unsupported composition: `allOf`, `not`, `dependentRequired`, `dependentSchemas`, `if`, `then`, `else`.
- `oneOf` and `uniqueItems` are not mentioned. `const` is not listed as a keyword, but `const` values count toward the size limit below, so they are accepted in a schema.
- The root must be an object and must not be `anyOf`.
- "`additionalProperties: false` must always be set in objects."
- "All fields or function parameters must be specified as `required`." An optional value stays in `required` and allows `null`.
- For `anyOf`, each nested schema must itself be valid under this subset.
- Definitions (`$defs` with `$ref`) and recursive schemas (`#` for root recursion) are supported.
- Limits: up to 5000 object properties in total and up to 10 levels of nesting; up to 1000 enum values across all enum properties; for one string enum with more than 250 values, at most 15,000 characters in all; the total length of all property names, definition names, enum values and `const` values at most 120,000 characters.
- An unsupported schema with `strict: true` returns an error. The guide's root-union examples check for HTTP 400 with code `invalid_json_schema`.
- Streaming: a refusal streams as `response.refusal.delta` events (the guide's example). The refusal also appears as a `refusal` content part of the message in the final response.

## 9. Reasoning models

Source: reasoning.md; Chat and Responses references.
- Rejected parameters: the guide does not say which parameters reasoning models reject. The only documented rejection: effort `none` is refused by GPT-6 Astra, GPT-6.2 Astra and GPT-6.2 Sol. GPT-6 Astra returns HTTP 400 for `none`. GPT-6.1 Sol rejects `none` and `minimal`.
- Sampling parameters (`temperature`, `top_p`), checked again on 2026-12-13: **not stated.** The Responses create reference gives only the range and default and says to change one or the other, not both. The reasoning guide does not mention `temperature` or `top_p`. The model pages read (GPT-6.3 Astra, GPT-6 Sol, GPT-5.5) list modalities, limits and prices but no supported-parameter list. The spec's Chat Completions create description says parameter support "can differ" for reasoning models and points to the reasoning guide for "the current state of unsupported parameters", but that guide has no such list. Whether these parameters are rejected (and with what error) or ignored is not documented. Forum posts report HTTP 400 "Unsupported parameter" errors, but forum posts are not official and are not used here.
- The documented 400 body shape for an invalid request is the general error body in section 11. A specific error `code` for an unsupported parameter is not documented on the pages read.
- Defaults: GPT-6 Sol, GPT-6 Luna, GPT-5.5, GPT-5.6 default to `medium`. Per-model defaults for others: not stated.
- Recommendation: Responses for reasoning models; Chat Completions "still supported" but Responses is preferred. Chat uses `reasoning_effort`; Responses uses `reasoning.effort`. Function calling with GPT-6 Astra and GPT-6.1 Sol requires Responses (as stated in the guide).
- Reasoning summaries appear in `reasoning` output items only when requested. Raw reasoning text is not returned. In stateless mode (`store: false` or ZDR), reasoning items include `encrypted_content` by default.

## 10. Models list

Sources: models.md; models list reference and spec `ListModelsResponse` / `Model` (read 2026-12-13).
- `GET /v1/models` returns `{ "object": "list", "data": [Model, ...] }`. Both fields are required.
- Each `Model`: `id` (string), `object` (always `"model"`), `created` (Unix seconds), `owned_by` (string), and `shutdown_date` (`YYYY-MM-DD` date, or null if no shutdown is announced). `id`, `object`, `created`, `owned_by` are required; `shutdown_date` is optional.
- Spec example of one model: `{"id":"gpt-4o-2024-05-13","object":"model","created":1686935002,"owned_by":"openai","shutdown_date":"2026-10-23"}`.
- Paging: none. No `after`, `limit` or `has_more` parameter or field is documented; the request takes no query parameters. A 403 is documented when the credential may not list models.
- Context window, max output tokens and prices are **not in the list response**. They appear only on the per-model doc pages, for example the GPT-6.3 Astra page lists a 1,050,000 context window, 922,000 maximum input tokens, 128,000 max output tokens and per-1M-token prices. An adapter must keep these limits in its own configuration.
- The page says the latest models support "text and image input, text output, multilingual capabilities, and vision."

### Compatible gateway context limits (2026-12-16)

The [native OpenAI Models contract](https://developers.openai.com/api/reference/resources/models/methods/list) does not specify a context limit. Use the saved profile cap when no usable limit is supplied. Compatible listings can provide additional fields.

- [oMLX](https://github.com/jundot/omlx/blob/main/omlx/server.py) and [vLLM](https://docs.vllm.ai/en/v0.20.1/api/vllm/entrypoints/openai/models/serving/) report `max_model_len`.
- [LM Studio](https://lmstudio.ai/docs/developer/rest/list) reports `loaded_instances[].config.context_length` and the model's `max_context_length`. Prefer the actual loaded instance limit. Retain compatibility with flat `loaded_context_length` and `context_length` listings.

Nexus accepts positive, safe integer token counts. Invalid fields cannot mask a later valid field. Inventory may narrow a saved cap during execution and cannot raise it automatically. The compatible smoke script reports the named model's context length or marks it as unstated.

## 11. Errors

Sources: error-codes.md; rate-limits.md.
- **Body (2026-12-13, spec `ErrorResponse` and `Error`):** `{ "error": { "message", "type", "param", "code" } }`. All four are required. `message` and `type` are strings. `param` and `code` are string or null. An optional `misalignment` object may also appear. The `/responses` path uses this body for 400, 404, 429 and 503. Spec example for 429:

  ```json
  {"error":{"message":"Your request rate increased too quickly. Please reduce the request rate and gradually increase it again.","type":"rate_limit_error","param":null,"code":"slow_down"}}
  ```

  The error-codes guide gives one more worked case: a 400 `invalid_request_error` with `error.param` set to `service_tier` for a disallowed service tier.
- **Responses 400:** described in the spec as "Invalid response request or incompatible request parameters."
- **Status codes (error-codes.md):** 400 (invalid `service_tier`, etc.), 401 (invalid or missing auth; wrong org; IP not authorized), 403 (region not supported), 404 (not found; `model_not_found`), 409 (not in the page's HTTP list; SDK ConflictError), 413 and 422 (not in the HTTP list; SDK UnprocessableEntityError), 429 (rate limit, `slow_down`, or spend/quota), 500 (server error), 503 (`server_is_overloaded`).
- **Codes seen:** `model_not_found`, `slow_down`, `server_is_overloaded`, `rate_limit_exceeded`, `credit_balance_exhausted`, `project_spend_limit_exceeded`, `organization_spend_limit_exceeded`, `previous_response_not_found`, `websocket_connection_limit_reached`.
- **Types seen:** `rate_limit_error`, `service_unavailable_error`, `invalid_request_error`, `insufficient_quota`. The spec examples also use `server_error`. No complete list of `type` values is published on the pages read.
- **Retry guidance:** honor `Retry-After` when present (wait at least that long). Without it: exponential backoff with jitter. Bound attempts and total time. Billing/spend/quota errors are not fixed by retrying. Avoid stacking SDK retries with your own. Official SDKs default to 2 retries (.NET 3).
- **Other:** ramp traffic no more than 50% every 15 minutes once above 1M input TPM.

## 12. Rate limits

Source: rate-limits.md.

`Retry-After` (2026-12-13): an integer number of seconds, minimum 1, the minimum wait before retrying (spec `InferenceRateLimited` and `InferenceServiceUnavailable`; rate-limits.md example value `56`). It may be present on a 429 from a temporary rate limit and on a 503 from model overload, and may be omitted. It does not mean quota or billing errors can be fixed by retrying. The `x-ratelimit-reset-*` headers are durations such as `1s`, `3s` or `6m0s` (rate-limits.md header table). The Java and Ruby SDKs can cap the retry delay at 8 seconds even when `Retry-After` is larger.

Headers: `Retry-After`, `x-ratelimit-limit-requests`, `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-requests`, `x-ratelimit-reset-tokens`, plus project-scoped `x-ratelimit-limit-project-tokens`, `x-ratelimit-remaining-project-tokens`, `x-ratelimit-reset-project-tokens` (only when a project token limit applies).

Limit types: RPM, RPD, TPM, TPD, IPM, audio minutes per minute, and batch/background queued-token limits. Limits apply per organization and project, vary by model, and the first metric hit applies.

Tiers: Free ($100 monthly), Build ($500, after $5 credit purchases), Launch ($5,000, after $100), Grow ($200,000, after $500). Example limits quoted: Build 5,000 RPM and 1,000,000 TPM; Grow 15,000 RPM and 40,000,000 TPM for listed models. Exact per-model limits are on the org Limits page (not read).

## Deprecated or legacy (as marked in the docs)

- `max_tokens` (Chat): deprecated; use `max_completion_tokens`.
- `functions` / `function_call` (Chat): deprecated; use `tools` / `tool_choice`.
- `prompt_cache_retention`: deprecated for GPT-5.6+; use `prompt_cache_options.ttl`.
- `user`: being replaced by `safety_identifier` and `prompt_cache_key`.
- `reasoning.generate_summary` (Responses): deprecated.
- `connector_id` on MCP tools: deprecated for models released after September 1, 2026.
- `gpt-image-1`: shut down October 23, 2026 (image model, not text).
- Chat `function_call` finish reason: deprecated.
- Assistants API: sunset August 26, 2026.

## Verification pass (2026-12-12)

A second read confirmed or corrected these points:

- Chat Completions streaming ends with `data: [DONE]`; the usage chunk is sent before it (streaming-events reference).
- Responses streaming: handle `response.incomplete`, `response.failed` and `error` separately from `response.completed`. Usage and `[DONE]` were resolved on 2026-12-13; see section 4.
- `prompt_cache_retention` is deprecated on Chat Completions in favour of `prompt_cache_options.ttl` (from a summarized read, not verbatim).
- "While Chat Completions remains supported, Responses is recommended for all new projects." `store: false` disables storage in either API.

The HTTP error body shape was resolved on 2026-12-13 (section 11).

## Still unstated (as of 2026-12-13)

Pages searched for these are listed under "Pages read on 2026-12-13" above.

- Which models reject or ignore `temperature` and `top_p` on the Responses API, and the exact error if rejected. Searched: Responses create reference, reasoning guide, three model pages, latest-model guide, error-codes guide, spec.
- Whether Responses streams ever send `[DONE]`. No page says so, and the spec example ends without one.
- Whether usage is filled in on `response.failed` and `response.incomplete` (typed optional or null; examples show null).
- What follows an `error` stream event (a `response.failed` event, or the end of the stream).
- A specific error `code` for an unsupported parameter, and a full list of error `type` values.
- Which models require `max_completion_tokens` (Chat Completions only; not needed for the Responses adapter).
- `OpenAI-Beta` and `Idempotency-Key` headers.
- Developer vs system role preference (only the migrate guide's mapping).
- Whether `oneOf` and `uniqueItems` are accepted in a strict schema (not mentioned), and the JSON-mode message requirement.

## Chat stream policy decisions and Responses phases (2026-12-16)

[Issue 351 investigation](https://github.com/cmacnichol/infinite-quest-nexus/issues/351#issuecomment-7760585890) used synthetic streams, without live provider calls. A Chat stream error with `code: content_filter` reached the outer authoring retry as a 502 both before and after a text delta. The prepared path classified it as a refusal. Both paths now stop on explicit policy signals. A message, parameter name or HTTP status alone cannot establish a refusal.

| Source | Evidence |
| --- | --- |
| [OpenAI Chat streaming](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events) | The stream may include `delta.refusal` or end with `finish_reason: content_filter`. A separate error event with that string code and its timing relative to text are unconfirmed. |
| [OpenRouter errors](https://openrouter.ai/docs/api-reference/errors) and [streaming](https://openrouter.ai/docs/api/reference/streaming) | Chat can report a top-level error after text under HTTP 200. `error.metadata.error_type` distinguishes 403 `content_policy_violation` and `refusal` from permission errors. The reference does not guarantee preceding text. Payment errors and provider outages remain separate. |
| [LM Studio compatible Chat](https://lmstudio.ai/docs/developer/openai-compat/chat-completions) | No policy code or event timing documented. The [native error event](https://lmstudio.ai/docs/developer/rest/streaming-events) belongs to a different endpoint. |
| [oMLX server source](https://github.com/jundot/omlx/blob/919aaa4af59bd9fbaf21a928c268cccfd7879c0a/omlx/server.py) | `stream_chat_completion` can send errors after deltas. `_streaming_error_payload` uses `error.type: server_error` for generic failures and handles memory errors separately. No explicit policy signal found there. |

[OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) lists `bio_policy` and `misalignment_policy_violation` among response errors. The optional assistant message `phase` distinguishes `commentary` from `final_answer`. When any message has a phase, only final answers contribute text. The [stream events](https://developers.openai.com/api/reference/resources/responses/streaming-events) associate text deltas with an item ID, output index and content index. Nexus streams explicitly identified final answers immediately when no earlier delta awaits classification. Until the terminal response, an unlabelled delta could still belong to a commentary item or precede a phased message. Nexus checks the completed response against each streamed item and content part, then releases deferred answer deltas immediately, before the connection closes. An entirely unphased response retains the same text and callback boundaries with this delay. A completed response containing only commentary fails as `empty_output`.
