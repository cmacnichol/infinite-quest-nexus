# OpenAI API reference for an HTTP text-generation adapter (raw fetch)

Date: 2026-12-12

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
| `temperature` | number or null, default `1`, range 0 to 2 | |
| `top_p` | number or null, default `1`, range 0 to 1 | |
| `reasoning` | object or null | `effort` (default `medium`; `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `summary` (e.g. `auto`), `context` (`auto`, `current_turn`, `all_turns`), `mode`, `experimental`; `generate_summary` deprecated. |
| `prompt_cache_key` | string or null | |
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
- Wire framing: the streaming guide says "server-sent events"; the chunk example shows bare JSON. The `data: ` prefix and the `[DONE]` terminator were **not found in the docs as read**. A search result also did not confirm `[DONE]`.
- Mid-stream errors: not found in the docs for Chat streaming.

**Responses API.** Sources: streaming-responses.md; Responses streaming-events reference (partially read).
- Enable with `stream: true`. Transport is SSE. WebSocket mode is a separate transport.
- Event names named in the guide: `response.created`, `response.output_text.delta`, `response.output_text.done`, `response.completed`, `response.incomplete`, `response.failed`, `error`.
- Events carry a `type` property.
- `response.output_text.done` finalizes one text part, not the whole response.
- Treat streamed text as provisional until `response.completed` arrives.
- The guide warns the iterator "can return without an exception even when the response is unfinished." Check for a completed, failed, or incomplete event.
- Raw SSE framing (`event:` / `data:` lines), `[DONE]` presence, and the payload schemas for `response.output_text.delta` and `error` were **not found in the docs as read**. The streaming-events reference is about 1.9M characters and was read only to 200,000.
- Background + streaming: resume from the last saved event cursor (cursor format not stated).

## 5. Prompt caching

Source: prompt-caching.md.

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

**Responses** (`usage`, source: Responses create reference): `input_tokens`, `input_tokens_details` {`cached_tokens`, `cache_write_tokens`, `cache_write_tokens_details`}, `output_tokens`, `output_tokens_details` {`reasoning_tokens`}, `total_tokens`.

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
- Schema practice in examples: `"additionalProperties": false`; all properties in `required`; nullable types as `["string", "null"]`; recursion via `$ref`/`$defs`. The full list of supported schema keywords: not found in the docs as read.

## 9. Reasoning models

Source: reasoning.md; Chat and Responses references.
- Rejected parameters: the guide does not say which parameters reasoning models reject. The only documented rejection: effort `none` is refused by GPT-6 Astra, GPT-6.2 Astra and GPT-6.2 Sol. GPT-6 Astra returns HTTP 400 for `none`. GPT-6.1 Sol rejects `none` and `minimal`.
- Defaults: GPT-6 Sol, GPT-6 Luna, GPT-5.5, GPT-5.6 default to `medium`. Per-model defaults for others: not stated.
- Recommendation: Responses for reasoning models; Chat Completions "still supported" but Responses is preferred. Chat uses `reasoning_effort`; Responses uses `reasoning.effort`. Function calling with GPT-6 Astra and GPT-6.1 Sol requires Responses (as stated in the guide).
- Reasoning summaries appear in `reasoning` output items only when requested. Raw reasoning text is not returned. In stateless mode (`store: false` or ZDR), reasoning items include `encrypted_content` by default.

## 10. Models list

Source: models.md.
- `GET /v1/models` is shown in the examples. Response fields `id`, `object`, `created`, `owned_by`: not found in the docs as read.
- Context window, max output tokens, pricing, capability flags, supported parameters: **not found in the docs** on the models page. The page links to all-models and pricing pages (not read).
- The page says the latest models support "text and image input, text output, multilingual capabilities, and vision."

## 11. Errors

Sources: error-codes.md; rate-limits.md.
- **Body:** `error.code`, `error.type`, `error.param` are named. `error.message` appears only in SDK examples; the full body shape is not documented on this page.
- **Status codes (error-codes.md):** 400 (invalid `service_tier`, etc.), 401 (invalid or missing auth; wrong org; IP not authorized), 403 (region not supported), 404 (not found; `model_not_found`), 409 (not in the page's HTTP list; SDK ConflictError), 413 and 422 (not in the HTTP list; SDK UnprocessableEntityError), 429 (rate limit, `slow_down`, or spend/quota), 500 (server error), 503 (`server_is_overloaded`).
- **Codes seen:** `model_not_found`, `slow_down`, `server_is_overloaded`, `rate_limit_exceeded`, `credit_balance_exhausted`, `project_spend_limit_exceeded`, `organization_spend_limit_exceeded`, `previous_response_not_found`, `websocket_connection_limit_reached`.
- **Types seen:** `rate_limit_error`, `service_unavailable_error`, `invalid_request_error`, `insufficient_quota`.
- **Retry guidance:** honor `Retry-After` when present (wait at least that long). Without it: exponential backoff with jitter. Bound attempts and total time. Billing/spend/quota errors are not fixed by retrying. Avoid stacking SDK retries with your own. Official SDKs default to 2 retries (.NET 3).
- **Other:** ramp traffic no more than 50% every 15 minutes once above 1M input TPM.

## 12. Rate limits

Source: rate-limits.md.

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

## Not confirmed / not found in the docs

- Chat streaming `data:` framing and `[DONE]` terminator.
- Responses SSE framing, `event:` names as exact wire lines, and payload schemas for `response.output_text.delta` and `error` (streaming-events reference not read past 200,000 of about 1.9M characters).
- Mid-stream error shape for either API.
- Which models require `max_completion_tokens` and which reject `temperature` / `top_p` / `n`.
- Chat Completions cache fields confirmed only by the Chat reference, not the caching guide.
- Models list response fields and any capability or pricing data.
- Error body `error.message` as a documented field; full error envelope.
- `OpenAI-Beta` and `Idempotency-Key`.
- Developer vs system role preference (only the migrate guide's mapping).
- Full structured-output schema keyword list and JSON-mode message requirement.

## Verification pass (2026-12-12)

A second read confirmed or corrected these points:

- Chat Completions streaming ends with `data: [DONE]`; the usage chunk is sent before it (streaming-events reference).
- Responses streaming: handle `response.incomplete`, `response.failed` and `error` separately from `response.completed`. Whether a `[DONE]` line exists, and where usage arrives, is still not stated in the pages read.
- `prompt_cache_retention` is deprecated on Chat Completions in favour of `prompt_cache_options.ttl` (from a summarized read, not verbatim).
- "While Chat Completions remains supported, Responses is recommended for all new projects." `store: false` disables storage in either API.

Still open: which models reject `temperature` or `top_p`, which require `max_completion_tokens`, and the HTTP error body shape. None of these is stated in the pages read.
