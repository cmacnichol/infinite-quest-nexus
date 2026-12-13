# OpenRouter HTTP API: source reference for a raw-fetch text adapter

Date: 2026-12-12

Scope: facts taken from official openrouter.ai pages, read through a web fetch tool. Each fact names the page it came from. Where a page did not say something, the entry reads "not found in the docs". Nothing here comes from memory or an SDK.

## Pages read

| # | URL | Used for |
|---|---|---|
| 1 | https://openrouter.ai/docs/quickstart | Base URL, auth, example request |
| 2 | https://openrouter.ai/docs/api_reference/overview.md | Endpoint list, headers, error format |
| 3 | https://openrouter.ai/docs/api-reference/chat-completion | Chat Completions request/response fields |
| 4 | https://openrouter.ai/docs/llms.txt | Docs index (used to find pages) |
| 5 | https://openrouter.ai/docs/_llms/api-reference.txt | API reference index |
| 6 | https://openrouter.ai/docs/guides/features/prompt-caching | Prompt caching |
| 7 | https://openrouter.ai/docs/guides/features/structured-outputs | Structured outputs |
| 8 | https://openrouter.ai/docs/guides/features/response-caching | Response caching |
| 9 | https://openrouter.ai/docs/api-reference/errors | Errors, status codes, rate-limit header |
| 10 | https://openrouter.ai/docs/api_reference/streaming.md | SSE streaming, mid-stream errors, cancellation |
| 11 | https://openrouter.ai/docs/guides/routing/provider-selection | Provider routing object |
| 12 | https://openrouter.ai/docs/guides/routing/model-fallbacks | `models` fallback list |
| 13 | https://openrouter.ai/docs/api/api-reference/generations/get-request-&-usage-metadata-for-a-generation.md | `GET /generation` |
| 14 | https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message.md | `POST /messages` |
| 15 | https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties.md | `GET /models` |
| 16 | https://openrouter.ai/docs/api_reference/limits.md | Rate limits, 402 budget rules |
| 17 | https://openrouter.ai/docs/api_reference/authentication.md | Key format, 401 messages |
| 18 | https://openrouter.ai/docs/guides/features/presets | Presets |
| 19 | https://openrouter.ai/docs/guides/guides/usage-accounting | Usage accounting (see caveat in section 9) |
| 20 | https://openrouter.ai/docs/app-attribution.md | Attribution headers |
| 21 | https://openrouter.ai/docs/api_reference/responses/overview.md | Responses API |
| 22 | https://openrouter.ai/docs/guides/best-practices/reasoning-tokens.md | `reasoning` object |
| 23 | https://openrouter.ai/docs/guides/features/plugins/response-healing.md | Response Healing plugin |
| 24 | https://openrouter.ai/docs/openapi/openapi.yaml | Attempted; truncated before `paths:` (see section 11) |
| 25 | WebSearch restricted to openrouter.ai, query on legacy completions | Legacy `/completions` existence |

Failed or unconfirmed: page 24 (OpenAPI, truncated); `https://openrouter.ai/docs/api/api-reference/completions/create-a-completion.md` (HTTP 404).

## 1. Base URL, auth, attribution headers

| Item | Value | Source |
|---|---|---|
| Base URL | `https://openrouter.ai/api/v1` | pages 1, 2 |
| EU in-region (Business/Enterprise) | `https://eu.openrouter.ai/api/v1` | page 2 |
| Auth header | `Authorization: Bearer <OPENROUTER_API_KEY>` | pages 1, 2, 17 |
| Key format | starts `sk-or-v1-`, then 64 lowercase hex chars (73 chars total) | page 17 |
| Key sent as `x-api-key` | not supported by the docs for this API; page 17 says the Anthropic SDK can send `x-api-key` | page 17 |
| `HTTP-Referer` | Optional in pages 1 and 2 ("Site URL for rankings"). **Page 20 says "Required" and that without it no app page is created.** Conflict, see section 11. | pages 1, 2, 20 |
| `X-OpenRouter-Title` | Optional in page 1/2 examples; page 20: "must be paired with `HTTP-Referer`. Localhost apps must include it." | pages 1, 2, 20 |
| `X-Title` | Accepted alias of `X-OpenRouter-Title` ("kept for backwards compatibility"). Page 2 also says it is accepted. | pages 2, 20 |
| `X-OpenRouter-Categories` | Optional. Up to 2 comma-separated lowercase hyphenated categories, each 30 chars or fewer; up to 10 total. | page 20 |
| `X-OpenRouter-App-Visibility` | Optional; value `hidden` creates a hidden app. Ignored after app creation. | page 20 |
| `X-OpenRouter-Metadata` | `disabled` (default) or `enabled`. Adds `openrouter_metadata` to the response. | pages 3, 14 |
| `X-OpenRouter-Cache*` | See section 7 | page 8 |

Example (page 1, cURL):

```
curl https://openrouter.ai/api/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -d '{"model": "~openai/gpt-sol-latest", "input": "What is the meaning of life?"}'
```

## 2. Text-generation endpoints

| Endpoint | Full path | Status (per docs) | Source |
|---|---|---|---|
| Responses | `POST https://openrouter.ai/api/v1/responses` | Listed first in the reference. Labelled "OpenAI-compatible". Beta/stable: not found in the docs. Stateless: `store: true` or non-null `previous_response_id` returns 400. | pages 1, 2, 21 |
| Chat Completions | `POST https://openrouter.ai/api/v1/chat/completions` | Primary chat route. Beta/stable: not found in the docs. | pages 2, 3 |
| Anthropic Messages-compatible | `POST https://openrouter.ai/api/v1/messages` | Beta/stable: not found in the docs. | page 14 |
| Legacy text completions | `POST https://openrouter.ai/api/v1/completions` | **Unconfirmed.** Not in the API reference index (page 5). A search snippet (support/router-metadata text) says it exists as "legacy text-only /completions". No reference page could be fetched (404). Request/response schema: not found in the docs. | pages 5, WebSearch |
| Generation stats | `GET https://openrouter.ai/api/v1/generation?id=gen-...` | Not labelled. | page 13 |
| Models | `GET https://openrouter.ai/api/v1/models` | Not labelled. | page 15 |

Other endpoints seen in the reference index (page 5) but not needed here: embeddings, images, audio, video, batches, rerank, presets, keys, credits, guardrails, and others.

Stability labels: no page in this read labels a text endpoint "beta" or "stable". Labels do appear for some non-text features: `alignment` is beta (page 3), and Anthropic beta features are "experimental and may change" (page 11). The `/api/alpha/` prefix is used for decisions and extractions only (page 2).

## 3. Chat Completions request fields

Source: page 3, with the caveat that the fetched extraction was cut off. Fields marked "not found" were not in the fetched content.

### Standard fields

| Field | Type / notes |
|---|---|
| `messages` | array, required, min 1 (roles: system, user, developer, assistant, tool) |
| `model` | string |
| `stream` | boolean, default `false` |
| `stream_options` | object or null. `include_usage` is **deprecated, no effect** (page 10 and page 19) |
| `max_completion_tokens` | integer or null |
| `max_tokens` | integer or null. **Deprecated**; use `max_completion_tokens` (page 3) |
| `temperature` | number or null, 0 to 2 |
| `top_p` | number or null, 0 to 1 |
| `top_k` | integer or null |
| `top_a`, `min_p` | number or null |
| `top_logprobs` | integer or null, 0 to 20 |
| `logprobs` | boolean or null |
| `logit_bias` | object or null |
| `frequency_penalty` | number or null, -2.0 to 2.0 |
| `presence_penalty` | number or null, -2.0 to 2.0 |
| `repetition_penalty` | number or null; 1.0 = no penalty |
| `seed` | integer or null |
| `stop` | string, array (max 4), or null |
| `tools` | array (function tools and OpenRouter server tools) |
| `tool_choice` | `none`, `auto`, `required`, or a named-tool object |
| `parallel_tool_calls` | boolean or null |
| `response_format` | object: `text`, `json_object`, `json_schema`, `grammar`, `python` (page 3). See section 4. |
| `modalities` | array: `text`, `image`, `audio` |
| `prediction` | object (`type: "content"`) |
| `metadata` | object with string values, up to 16 pairs |
| `service_tier` | string or null: `auto`, `default`, `fast`, `flex`, `priority`, `scale`, `ultrafast` |
| `user` | string. Per-end-user ID for abuse isolation; a stable ID, hash, or pseudonym (page 3) |
| `image_config` | object, provider-specific image options |
| `logprobs`, `top_logprobs` | see above |

### OpenRouter-specific fields

| Field | Notes | Source |
|---|---|---|
| `models` | array of model slugs, tried in priority order (fallbacks). See section 3a. | pages 3, 12 |
| `provider` | routing object. See section 3b. | pages 3, 11 |
| `reasoning` | object. See section 3c. | pages 3, 22 |
| `reasoning_effort` | string or null; shorthand for `reasoning.effort` | page 3 |
| `plugins` | array, e.g. `auto-router`, `web`, `file-parser`, `moderation`, `fusion`, `response-healing` | pages 3, 23 |
| `session_id` | string, max 256 chars. Sticky routing key for cache reuse and grouping. See section 6. Header `x-session-id` also accepted (body wins if both). | pages 3, 6 |
| `prompt_cache_key` | string or null | pages 3, 6 |
| `prompt_cache_options` | object: cache mode `explicit`, TTL `30m` or `12h` (OpenAI explicit caching) | pages 3, 6 |
| `cache_control` | object; top-level automatic caching. See section 6. | pages 3, 6 |
| `debug` | object; `echo_upstream_body` (boolean), streaming only | page 3 |
| `trace` | object: `trace_id`, `trace_name`, `span_name`, `generation_name`, `parent_span_id` | page 3 |
| `deferred_tools` | object; router-level deferred tool loading | page 3 |
| `stop_server_tools_when` | array; stop conditions for server-tool loop | page 3 |
| `route` | **Deprecated**; alias for `providers.sort.partition` | page 3 |
| `preset` | string in the form `@preset/<slug>`. Not in the field table of page 3 (truncated), but documented on the presets page. See section 3d. | page 18 |
| `transforms` | **not found in the docs.** Not in the field table fetched from page 3 (the schema was truncated; coverage is incomplete). | page 3 |
| `usage` (request object `{include: true}`) | **Not needed** and **deprecated / no effect**: usage is always returned. Page 19 says "No additional parameters are required." | page 19 |

Not found in the docs: a top-level `transforms` request field, and a top-level `usage` request field that is still functional.

### 3a. Model fallback (`models`)

- Field: `models`, an array of model ID strings tried in priority order (page 12).
- Example from page 12: `models: ['~anthropic/claude-sonnet-latest', 'gryphe/mythomax-l2-13b']`.
- Triggers: "If the first model returns an error, OpenRouter will automatically try the next model." By default any error can trigger a fallback, including context-length validation errors, moderation flags, rate limiting, and downtime (page 12).
- If the fallback also fails, that error is returned.
- The response `model` is "the model that was ultimately used" (page 12).
- Billing uses the model that was ultimately used. A `:free` model that falls back to a paid model is billed at the paid price (page 12).
- `require_parameters` does not remove a model from the `models` list (page 11).
- On the Anthropic Messages endpoint the field is `fallbacks`, an array of objects with a `model` key, **max 3 entries**, and **cannot be combined with `models`** (page 12).

### 3b. Provider routing object (`provider`)

Source: page 11.

| Field | Type | Default | Notes |
|---|---|---|---|
| `order` | string[] | none | provider slugs tried in order, e.g. `["anthropic", "openai"]` |
| `only` | string[] | none | allow-list of provider slugs |
| `ignore` | string[] | none | provider slugs to skip |
| `allow_fallbacks` | boolean | `true` | whether backup providers may be used |
| `require_parameters` | boolean | `false` | only providers that support every parameter in the request |
| `data_collection` | `"allow"` \| `"deny"` | `"allow"` | `deny` uses only providers that don't collect data |
| `zdr` | boolean | none | `true` restricts to Zero Data Retention endpoints |
| `enforce_distillable_text` | boolean | none | `true` restricts to models allowing text distillation |
| `quantizations` | string[] | none | e.g. `int4`, `int8`, `fp4`, `mxfp4`, `nvfp4`, `fp6`, `fp8`, `mxfp8`, `fp16`, `bf16`, `fp32`, `unknown` |
| `sort` | string \| object | none | string `"price"`, `"throughput"`, `"latency"`; or object `{by, partition}` where `by` is one of those and `partition` is `"model"` (default) or `"none"` |
| `preferred_min_throughput` | number \| object | none | tokens/sec; number = p50; object keys p50, p75, p90, p99 |
| `preferred_max_latency` | number \| object | none | seconds; number = p50; object keys p50, p75, p90, p99 |
| `max_price` | object | none | keys `prompt`, `completion` (per million tokens), `request`, `image` (per image). Example `{"prompt": 1, "completion": 2}` |

Default behaviour (page 11): with no `order` and `allow_fallbacks` `true`, routing picks by price, throughput, latency, rate limits, reliability and tool-call quality, and retries remaining providers on failure. With `allow_fallbacks: false` and no `order`, only the top-ranked provider serves. With `order`, providers are tried in that order.

Sticky routing is **not** used when `provider.order` is set (page 6).

Not found in the docs: a `provider` subfield named `options`. Page 3's schema lists `options` (object) and `tee` (boolean) and `preferred_*` fields; page 11 did not list `options` or `tee`. Treat those as schema-only.

### 3c. Reasoning object (`reasoning`)

Source: page 22 (and page 3 schema).

| Field | Notes |
|---|---|
| `effort` | `max`, `xhigh`, `high`, `medium`, `low`, `minimal`, `none`. Each reserves a share of the output limit (about 95% for `max`/`xhigh` down to about 10% for `minimal`). `none` disables. Supported by OpenAI reasoning and Grok models. |
| `max_tokens` | explicit reasoning-token budget. Supported by Gemini thinking, Anthropic reasoning, some Qwen. Not marked deprecated on page 22. |
| `enabled` | boolean; turns reasoning on with defaults (medium, no exclusions) |
| `exclude` | boolean; hides reasoning from the response while the model still uses it. Chat Completions only; ignored by Responses. |
| `summary` | `auto`, `concise`, `detailed` (page 3 schema) |
| `mode` | `standard` or `pro` (page 3 schema) |
| `context` | `auto`, `all_turns`, `current_turn` (page 3 schema) |

Page 22 says "One of the following (not both):" for `effort` and `max_tokens`.
Legacy: `include_reasoning` is still accepted on Chat Completions; the docs recommend `reasoning` (page 22).

Reasoning tokens are billed as output tokens (page 22). Reported at `usage.completion_tokens_details.reasoning_tokens` (Chat) or `usage.output_tokens_details.reasoning_tokens` (Responses).
Response shape: Chat has `choices[].message.reasoning` and `reasoning_details` (`choices[].delta.reasoning_details` when streaming). Each `reasoning_details` entry has type `reasoning.summary`, `reasoning.encrypted`, or `reasoning.text`. `reasoning_content` is an input alias (page 22).

### 3d. Presets

Source: page 18.

- Three ways to reference a preset:
  1. As model: `"model": "@preset/email-copywriter"`
  2. Preset field: `"model": "openai/gpt-4", "preset": "@preset/email-copywriter"`. A bare slug without `@preset/` is ignored.
  3. Combined: `"model": "openai/gpt-4@preset/email-copywriter"`
- Request fields override matching preset fields; preset fields not in the request are kept. Tools: a request tool replaces a preset tool with the same identity; request-only tools are appended.
- Creating presets is via the web app or `POST /api/v1/presets/{slug}/chat/completions`, `/messages`, `/responses`. These need a read-write **management** key; inference keys get 401. Existing slug = new version set active.
- Via API the latest version is always used (page 18).

## 4. Structured outputs

Source: page 7, plus page 23 for the plugin.

- Chat Completions shape:

  ```json
  "response_format": {
    "type": "json_schema",
    "json_schema": { "name": "weather", "strict": true, "schema": { ... } }
  }
  ```

- Responses API shape: `text.format` with `type: "json_schema"`, plus `name`, `strict`, `schema` (page 7).
- Model support: filter the models page with `supported_parameters=structured_outputs` (`https://openrouter.ai/models?order=newest&supported_parameters=structured_outputs`). Support is **per endpoint**, not per model; check the Providers section of a model's page (page 7).
- `require_parameters: true` in `provider` restricts routing to endpoints that support the parameters (page 7 refers to page 11 for shape).
- `strict: true` asks for exact enforcement where providers support native strict mode; enforcement varies by provider (page 7).
- Failure modes: a model without support returns an error; an invalid schema returns an error (page 7). Fallback behaviour for structured outputs: not found in the docs.
- **Response Healing plugin**: `"plugins": [{"id": "response-healing"}]` (page 23). It applies only when a JSON format is requested (`response_format` or `text.format` with `json_schema`/`json_object`). It repairs missing brackets, trailing commas, unquoted keys, markdown code fences, and stray text. It **does not run on streaming requests**. It cannot fix output truncated by the token limit.

## 5. Streaming

Source: page 10.

- Request: `"stream": true`. Response is `text/event-stream`.
- Events are `data:` lines. Clients should skip comment lines beginning with `:` (page 10).
- Comment example: `: OPENROUTER PROCESSING`. The docs say it can be ignored per the SSE spec, and can drive a UX loading indicator.
- Chat Completions: stream ends with `data: [DONE]` (page 10 example).
- Usage on Chat Completions: a final chunk before `[DONE]`. It has one choice with an empty-content `delta` that repeats the final `finish_reason`. The docs say this **deviates from the OpenAI spec**, which uses an empty `choices` array. Treat it as an accounting frame, not a second terminal event (page 10).
- Responses: `response.completed` contains usage (page 10).
- Messages: usage appears in `message_delta` before `message_stop` (page 10).
- Mid-stream errors:
  - Chat Completions: a top-level `error` object on a chunk plus `choices[].finish_reason: "error"`. Example: `{"code":502,"message":"Provider disconnected unexpectedly"}`. The stream ends after it.
  - Responses: a `response.failed` event with `status: "failed"` and `response.error`. A plain `error` event type also exists in the schema (page 10).
  - HTTP status stays **200** once headers are sent. An error before the stream starts is a normal JSON error with the usual HTTP status.
  - Token-limit: Responses ends with `response.incomplete` (reason `max_output_tokens`); Chat becomes `finish_reason: "length"`.
- Cancellation: abort the connection. For supported providers this stops processing and billing; unsupported providers keep processing and bill the full response. Cancellation applies only to streaming requests. Supported list (page 10) includes OpenAI, Azure, Anthropic; unsupported includes AWS Bedrock, Groq, Google (among others). A cancelled stream usually gets no cache discount (page 6).
- Payloads that are not valid JSON can crash some SSE clients (page 10).
- Beta/deprecated labels: none in page 10.

## 6. Prompt caching

Source: page 6.

### Which providers cache, and how

| Upstream | Mode | Notes |
|---|---|---|
| OpenAI | automatic (1024-token minimum). Explicit caching via `prompt_cache_breakpoint` + `prompt_cache_options`, only on GPT-5.6 and newer | writes free before GPT-5.6; GPT-5.6+ writes 1.25x; reads 0.25x or 0.5x |
| Grok, Moonshot AI, Groq (Kimi K2), DeepSeek, Z.AI | automatic | see pricing below |
| Gemini 2.5 series | implicit = automatic. Explicit requires `cache_control` breakpoints in content | explicit TTL fixed at 5 min |
| Anthropic Claude | **requires** `cache_control` | |
| Alibaba Qwen | **requires** `cache_control` | 5-min TTL |

### Syntax

Per-block breakpoint (OpenAI-style message content array):

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "Given the book below:" },
    {
      "type": "text",
      "text": "HUGE TEXT BODY",
      "cache_control": { "type": "ephemeral", "ttl": "1h" }
    },
    { "type": "text", "text": "Name all the characters in the above book" }
  ]
}
```

Omit `ttl` for the 5-minute default.

Top-level automatic caching: `"cache_control": { "type": "ephemeral" }` at the request root. Applies to Anthropic, Google Vertex AI, Azure, Amazon Bedrock, and Claude Platform on AWS. On Bedrock OpenRouter converts it to a trailing breakpoint. The Responses API also supports the top-level field (page 6). Top-level `cache_control` is also accepted on `/messages` (page 14).

### TTL options

- Anthropic: 5 min default (`{"type":"ephemeral"}`) or 1 hour (`"ttl":"1h"`).
- OpenAI explicit: `"30m"` (default) or `"12h"`, via `prompt_cache_options.ttl` or per breakpoint.
- Gemini explicit: fixed 5 min. Gemini implicit: averages 3 to 5 min, varies.
- Alibaba: 5 min.

### Sticky routing

- Applies to implicit and explicit caching. Sticky sessions expire after 60 minutes of inactivity; each successful request resets it.
- Without `session_id`, routing sticks only after a cache hit is detected.
- `session_id`: body field or `x-session-id` header, max 256 chars; body wins if both.
- If neither is set, `prompt_cache_key` is the sticky key.
- Not used when `provider.order` is set.
- Batch generations are not grouped by `session_id`.

### Usage fields (cache reads and writes)

- Chat Completions: `usage.prompt_tokens_details.cached_tokens` (reads); `usage.prompt_tokens_details.cache_write_tokens` (writes, "only returned for models with explicit caching and cache write pricing") (page 3).
- Responses: `usage.input_tokens_details` holds the same metrics (page 6).
- Messages: `usage.cache_creation_input_tokens`, `usage.cache_read_input_tokens` (page 14).
- `cache_discount` is a response-body field showing savings (page 6). Its position within `usage` vs top-level is not stated; the generation endpoint has top-level `cache_discount` (page 13).
- Generation endpoint: `native_tokens_cached`, `cache_discount` (page 13).

### Pricing multipliers (of base input price, page 6)

- Anthropic: 5-min write 1.25x, 1-hour write 2x, read 0.1x.
- OpenAI: explicit 30-min write 1.25x, 12-hour write 2.5x.
- Grok, Moonshot: free writes, reads 0.25x. Groq: free writes, reads 0.5x.
- Alibaba: writes 1.25x, reads 0.1x. DeepSeek: writes at input price, reads 0.1x.
- Gemini implicit: no write cost, reads 0.25x.

Caveat: Alibaba explicit caching does not work on snapshot endpoints. Anthropic minimums are 512 to 4096 tokens depending on model.

## 7. Response caching

Source: page 8.

Request headers:

| Header | Value |
|---|---|
| `X-OpenRouter-Cache` | `true` enables; `false` disables, overriding a preset |
| `X-OpenRouter-Cache-TTL` | seconds, integer 1 to 86400; default 300. Non-numeric leading values ignored; `60abc` becomes 60; decimals truncated; out-of-range clamped. |
| `X-OpenRouter-Cache-Clear` | `true` forces a fresh response |

Response headers:

| Header | Value | Present on |
|---|---|---|
| `X-OpenRouter-Cache-Status` | `HIT` or `MISS` | every cached-endpoint response |
| `X-OpenRouter-Cache-Age` | seconds | HIT only |
| `X-OpenRouter-Cache-TTL` | remaining TTL on hit; full TTL on miss | both |
| `X-OpenRouter-Cache-Source-Id` | generation ID of original request | HIT only |

Cost: a hit is free. Billable counters report 0, and no provider rate limit is consumed. Only the MISS that fills the cache is billed. The generation endpoint field `response_cache_source_id` links to the original (page 13).

## 8. Usage, cost, and generation stats

### Usage (in every response)

Source: pages 3, 19, 21.

- Usage is returned automatically; no request flag needed (page 19).
- Chat Completions `usage` fields: `prompt_tokens`, `completion_tokens`, `total_tokens` (required); `cost` (number or null); `cost_details`; `is_byok` (boolean); `deferred_tools_details`; `server_tool_use_details`; `completion_tokens_details` (`reasoning_tokens`, `accepted_prediction_tokens`, `audio_tokens`, `rejected_prediction_tokens`); `prompt_tokens_details` (`cached_tokens`, `cache_write_tokens`, `audio_tokens`, `video_tokens`) (page 3).
- `cost_details` on Chat: `upstream_inference_prompt_cost`, `upstream_inference_completions_cost`, `upstream_inference_request_cost` (page 19 + page 13 naming).
- Responses `usage`: `input_tokens`, `input_tokens_details`, `output_tokens`, `output_tokens_details`, `total_tokens`, `cost`, `is_byok`, `cost_details` (`upstream_inference_input_cost`, `upstream_inference_output_cost`) (page 19).
- `usage.cost`: total charged to the account (page 19).
- `is_byok`: present as `false` in the Responses example; page 19 does not define it beyond that.

Deprecated: `usage: {include: true}` and `stream_options: {include_usage: true}`: **deprecated, no effect** (page 19, page 10).

### Generation stats: `GET /api/v1/generation?id=<gen-id>`

Source: page 13.

- Query: `id` (required), `^gen-[0-9A-Za-z-]+$`, max 128 chars.
- Response: `{ "data": { ... } }`.
- Cost: `total_cost` (USD, required), `usage` (USD, required), `upstream_inference_cost` (BYOK only; described as null or 0 otherwise; example shows `is_byok:false` with a nonzero value, so the wording is inconsistent), `upstream_inference_prompt_cost`, `upstream_inference_completions_cost`, `upstream_inference_request_cost`, `billed_duration_ms`.
- Cache: `cache_discount` (required), `native_tokens_cached`, `response_cache_source_id`.
- Tokens: `tokens_prompt`, `tokens_completion`, `native_tokens_prompt`, `native_tokens_completion`, `native_tokens_completion_images`, `native_tokens_reasoning`.
- Routing: `is_byok` (required), `model` (required), `provider_name`, `provider_responses[]` (`endpoint_id`, `id`, `is_byok`, `latency`, `model_permaslug`, `provider_name`, `status`, `routed_service_tier`), `router`, `service_tier`, `api_type`, `data_region` (`global`/`europe`/`us`, required), `upstream_id`.
- Timing (ms): `latency`, `generation_time`, `moderation_latency`; `created_at` (ISO 8601, required).
- Other: `id` (required), `finish_reason`, `native_finish_reason`, `streamed`, `cancelled`, `preset_id`, `request_id`, `session_id`, `external_user`, `origin`, `http_referer`, `user_agent`, `app_id`, `workspace_id`.
- Deprecations: none found.

Timing is available here; the generation endpoint is the only documented way to fetch cost after the fact.

## 9. Models endpoint

Source: page 15.

- `GET https://openrouter.ai/api/v1/models`. Auth optional for public catalog; authenticated callers also get presets.
- Default output is text models only (`output_modalities=text`). Max `limit` 1000; default 500.
- Query params: `offset`, `limit`, `category` (top-20 usage shortlist; cannot combine with `limit`/`offset`/`supported_parameters`), `supported_parameters` (comma-separated), `output_modalities`, `input_modalities`, `sort` (`pricing-low-to-high`, `context-high-to-low`, `newest`, `top-weekly`, ...), `q`, `endpoints`, `context`, `min_price`/`max_price`, `arch`, `providers`, `distillable`, `zdr`, `region` (`eu`/`us`), etc.
- Envelope: `data` (array), `total_count`, `links.next`.
- Per-model fields:
  - `id`, `canonical_slug`, `name`, `created` (Unix int), `description`, `context_length` (required, int or null).
  - `architecture`: `modality`, `input_modalities`, `output_modalities`, `tokenizer` (enum e.g. GPT, Claude, Gemini, Qwen3), `instruct_type`.
  - `pricing` (strings, USD per token unless noted): `prompt`, `completion`, `request`, `image`, `image_output`, `image_token`, `audio`, `audio_output`, `input_cache_read`, `input_cache_write`, `input_cache_write_1h`, `input_audio_cache`, `internal_reasoning`, `web_search`, `discount` (number), `overrides` (array).
  - `top_provider`: `context_length`, `is_moderated` (required), `max_completion_tokens`.
  - `supported_parameters` (enum array, e.g. `temperature`, `top_p`, `max_tokens`, `tools`, `reasoning`, `response_format`/`structured_outputs` per page 7 filter).
  - `default_parameters`: `frequency_penalty`, `presence_penalty`, `repetition_penalty`, `temperature`, `top_p`, `top_k`.
  - `expiration_date` (YYYY-MM-DD or null), `knowledge_cutoff`, `endpoints`, `links.details`, `per_request_limits` (`prompt_tokens`, `completion_tokens`), `supported_voices`.
  - Optional: `hugging_face_id`, `is_open_weight`, `alias_target`, `benchmarks`, `reasoning` (`mandatory`, `default_effort`, `default_enabled`, `supported_efforts`, `supports_max_tokens`).
- Deprecated: `min_coding_index`, `max_coding_index`, `min_agentic_index`, `max_agentic_index` query params (match nothing); `coding_index` and `agentic_index` benchmark fields (always null); sort options `coding-high-to-low`, `agentic-high-to-low`.
- Per-model endpoints: `GET /api/v1/models/{slug}` (listed as "Get a model by its slug", page 5); list endpoints for a model: `GET /api/v1/endpoints` ("list all endpoints for a model", page 5). Exact path shapes were not fetched; not found in the docs as fetched.

## 10. Errors, status codes, rate limits

Source: pages 9, 16, 17.

### Error body

```ts
{ error: { code: number; message: string; metadata?: Record<string, unknown> } }
```

- HTTP status matches `error.code` for invalid requests and for no-credit accounts. **Errors during generation can appear with HTTP 200**, in the body or in an SSE event (page 9).
- The docs also show `choices[].error` on stream chunks (page 2) and an `openrouter_metadata` and `request_id` on `/messages` errors (page 14).

### Status codes (page 9)

| Code | Meaning |
|---|---|
| 400 | invalid or missing parameters, or CORS |
| 401 | invalid credentials: expired OAuth session, disabled/invalid key |
| 402 | insufficient credits or key limit; add credits |
| 403 | insufficient permissions, guardrail block, or moderation flag |
| 408 | request timed out |
| 429 | rate limited |
| 502 | model down or invalid response from it |
| 503 | no provider meets routing requirements |

`/messages` status list (page 14): 400, 401, 403, 404, 429, 500, 503, 529.

### 401 messages (page 17)

`Invalid API key: this is not an OpenRouter API key`; `No API key in the Authorization header`; `Missing Authentication header`; `Malformed authentication credential`; `API key expired`; `Invalid API key`; `User not found.`. Chat with no creds: `No cookie auth credentials found`.

### Moderation error (`error.metadata`, page 9)

```ts
{ reasons: string[]; flagged_input: string; provider_name: string; model_slug: string }
```
`flagged_input` is limited to 100 chars and truncated in the middle with `...`.

### Rate limits and budgets

Source: page 16.

- Free models (`:free`): 20 requests/min. Under 10 credits purchased: 50/day. At least 10 credits: 1000/day. `is_free_tier` in the key response. The docs use 9 credits as the daily-limit threshold in one sentence and 10 in the table. Treat the boundary as unresolved.
- Key management (`POST/PATCH/DELETE /api/v1/keys`): 10,000 requests/day default, resets 00:00 UTC. Reads don't count.
- Per-IP burst limits: not published.
- In-flight budget: cost estimated up front; the budget is shared across paid requests; a request that doesn't fit gets **402** before reaching a provider, even with a positive balance. Does not apply to free models, BYOK-only requests without paid plugins, or enterprise/invoice accounts.
- 402 `limit_source` values: `openrouter_in_flight_budget` (wait `Retry-After`, then retry); `openrouter_credits` with `reason: "weight_exceeds_budget"` (retry won't help; lower `max_tokens`/prompt or add credits); `openrouter_key_limit` (raise/wait for key reset); `openrouter_credits` (add credits). Branch on `limit_source`, not on `remedy_hint`.
- `Retry-After`: sent on 429 and 503, and on 402 with `limit_source: openrouter_in_flight_budget`. A 402 without it should not be retried on a timer. Honour it when present.
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (ms since epoch) appear on 429s for free-model and key-management limits. Successful inference responses do not include `X-RateLimit-*` headers.
- 429 from upstream: `error.metadata.provider_code` may carry the provider code; fallback routing retries other providers.

### Key and credits endpoints

- `GET /api/v1/key`: key info, including `budgets` and `effective_budget`, `limit`, `limit_reset`, `limit_remaining`, `is_free_tier` (pages 16, 9).
- Credits: `GET` "get remaining credits" (page 5 index, path not fetched). Adding credits: `https://openrouter.ai/credits`.
- Deprecated: the "deprecated Coinbase Commerce charge endpoint" is in the index (page 5).

## 11. Gaps, conflicts, and failed pages

- **Conflict, `HTTP-Referer`**: pages 1 and 2 say optional; page 20 says required for app attribution. Use it, since it costs nothing.
- **Conflict, `X-OpenRouter-Title` vs `X-Title`**: page 2 and page 1 use `X-OpenRouter-Title` as the name; page 20 says `X-Title` is an accepted alias.
- **Legacy completions**: the endpoint is mentioned by a search snippet but no reference page was readable (404). Schema not found in the docs.
- **OpenAPI** (`https://openrouter.ai/docs/openapi/openapi.yaml`): about 2.6 MB. The fetch read only the first 100k characters, which ended inside `components:`. The `paths:` section was not reached. Path inventory, `info.version`, and operation-level deprecations are therefore unverified; this is the top follow-up.
- **Chat Completions schema**: page 3 is about 231k characters. Characters 0 to 100k gave the request fields; 100k to 200k gave the `ChatUsage` schema. The final ~31k (roughly 200k to 231k) was not read, so any fields defined there are unverified.
- **Usage page**: the URL `https://openrouter.ai/docs/guides/guides/usage-accounting` appears to be a mistyped path, and the tool could not confirm the source page. Its content was used, but treat its fields as needing a check against page 3.
- **Chat Completions `transforms`**: not found in the docs.
- **`provider.options`, `provider.tee`**: in the page 3 schema but not in the page 11 routing docs. Schema-only.
- **Stability labels**: no text endpoint is labelled beta or stable in the pages read.
- **Responses API stateless**: stateless; full history must be resent; `store: true` and `previous_response_id` return 400 (page 21).
- **Anthropic Messages**: `anthropic-version` header: not found in the docs. Auth header: the docs do not name it; `Authorization: Bearer` is listed in page 17 as the general scheme.
- **`/messages` status codes** include 529 (page 14).
- **Generation endpoint `upstream_inference_cost`** wording vs example is inconsistent (page 13).
- **Free-tier threshold**: 9 vs 10 credits (page 16).

## Summary of what an adapter needs

1. POST `https://openrouter.ai/api/v1/chat/completions` (or `/responses` or `/messages`) with `Authorization: Bearer sk-or-v1-...`, `Content-Type: application/json`; optionally `HTTP-Referer` and `X-OpenRouter-Title`.
2. Use `models` for fallbacks, `provider` for routing, `reasoning` for effort, `response_format` for JSON.
3. Parse SSE: skip `:` comment lines; on Chat the penultimate frame carries usage; handle `error` / `finish_reason: "error"` inside 200 streams.
4. Read cache usage from `prompt_tokens_details.cached_tokens` and `cache_write_tokens`; use `session_id` for sticky cache routing.
5. Read `usage.cost` on the response; use `GET /api/v1/generation?id=` for the full breakdown.
6. On errors check `error.code`, branch on 402 `limit_source`, honour `Retry-After`.
