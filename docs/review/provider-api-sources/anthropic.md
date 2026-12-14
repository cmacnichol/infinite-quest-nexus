# Anthropic Claude API: HTTP reference for a raw-fetch text adapter

Date: 2026-12-12

Source: official Anthropic documentation at platform.claude.com, read on 2026-12-12 via WebFetch. Every fact below cites the page it came from. Where a page was truncated or silent, the entry says so. "Not found in the docs" means exactly that.

## Pages read

| # | URL |
|---|---|
| 1 | https://platform.claude.com/docs/en/api/overview |
| 2 | https://platform.claude.com/docs/en/api/messages (two chunks: request fields, then response/usage; the sampling-parameter section was not reached) |
| 3 | https://platform.claude.com/docs/en/build-with-claude/streaming |
| 4 | https://platform.claude.com/docs/en/build-with-claude/prompt-caching |
| 5 | https://platform.claude.com/docs/en/build-with-claude/structured-outputs (first ~100K chars; schema-limit list partly truncated) |
| 6 | https://platform.claude.com/docs/en/models/overview (served from the about-claude/models/overview request) |
| 7 | https://platform.claude.com/docs/en/api/models/list |
| 8 | https://platform.claude.com/docs/en/build-with-claude/token-counting |
| 9 | https://platform.claude.com/docs/en/api/messages-count-tokens (truncated before the response section; response shape taken from page 8) |
| 10 | https://platform.claude.com/docs/en/api/errors |
| 11 | https://platform.claude.com/docs/en/api/rate-limits |
| 12 | https://platform.claude.com/docs/en/api/versioning |
| 13 | https://platform.claude.com/docs/en/api/beta-headers |
| 14 | https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk |

Not read in this pass: the dedicated extended/adaptive thinking page, handling-stop-reasons, the refusals/fallback page, the Messages-page sampling section, the structured-outputs schema-limit tail, pricing, deprecations, and the Message Batches page. Facts about thinking below come from the streaming, errors and Messages pages.

---

## 1. Base URL, headers, size limits

Source: overview (1), errors (10), versioning (12), beta-headers (13).

- Base URL: `https://api.anthropic.com` (overview). Messages endpoint: `POST /v1/messages`.
- Authentication headers (overview):
  - `Authorization: Bearer <token>`, where the token is an access token or a Developer API key. Required unless `x-api-key` is set.
  - `x-api-key: <Developer API key>`. Described as a legacy fallback for `Authorization`. Access tokens do not go here.
- `anthropic-version`: required. Example value and current version on the pages read: **`2026-10-21`** (overview; versioning page lists it as the latest). Earlier listed version: `2023-06-01` (versioning).
- `content-type: application/json`: required (overview).
- `anthropic-beta`: optional. See section 11.
- `anthropic-workspace-id`: required only for a Developer API key scoped to the organization; otherwise optional (overview; models/list).
- `anthropic-user-profile-id`: optional (count_tokens page, messages-count-tokens).
- Response headers: `request-id` (e.g. `req_018EeWyXxfu5pfWkrYcMdjWG`), `anthropic-organization-id`, `anthropic-workspace-id` (overview).

Request size limits (overview; errors):

| Endpoint | Max request size |
|---|---|
| Messages, Token Counting | 128 MB |
| Message Batches | 256 MB |
| Files | 500 MB |
| Sessions, Agents, Environments | 32 MB |

Over the limit: HTTP 413 `request_too_large`. Partner platforms differ (Bedrock 20 MB, Google managed 30 MB). Not an adapter concern for the first-party API.

## 2. Messages request (`POST /v1/messages`)

Source: messages (2). Field table as shown in the request schema.

| Field | Required | Type and literal values |
|---|---|---|
| `model` | Shown without the optional marker, so required | string. Enum is open ("or any string"). Example IDs on the page include `claude-opus-5`, `claude-sonnet-4-6`, `claude-haiku-4-5`. |
| `max_tokens` | Shown without the optional marker, so required | number, minimum 0. `0` "populates the prompt cache without generating". Limit is per model call. |
| `messages` | Shown without the optional marker, so required | array of MessageParam, max 100,000 items. Roles: `"user"`, `"assistant"`, `"system"` (SystemMessageParam, mid-conversation; see section 2a). |
| `system` | optional | string, or array of `{"type":"text","text":...}` (text minLength 1). |
| `stop_sequences` | optional | array of string. On a match `stop_reason` is `"stop_sequence"` and `stop_sequence` holds the match. |
| `stream` | optional | boolean. |
| `metadata` | optional | object. `user_id`: string or null, maxLength 512. Docs say it should be an opaque ID (UUID or hash), not PII. |
| `service_tier` | optional | `"auto"` or `"standard_only"`. |
| `speed` | optional | `"standard"` or `"fast"`. Some models need beta `fast-mode-2026-02-01` for `"fast"`. |
| `thinking` | optional | `{"type":"adaptive"}`, `{"type":"enabled","budget_tokens":N}` (N >= 1024 and < max_tokens), `{"type":"disabled"}`, `{"type":"between_tools"}`. Optional `display`: `"summarized"` or `"omitted"`. See section 2b. |
| `output_config` | optional | `{"effort": "low"\|"medium"\|"high"\|"xhigh"\|"max"}` and/or `{"format": {"type":"json_schema","schema":{...}}}`. See section 3. |
| `tools` | optional | array of ToolUnion. Custom tool: `name` (required, 1 to 128 chars, pattern `^[a-zA-Z0-9_-]{1,128}$`), `input_schema` (required, `"type":"object"`), `description` (recommended), `strict`, `defer_loading`, `cache_control`, `input_examples`, `eager_input_streaming`. Server tool types are listed (e.g. `web_search_20260318`, `web_fetch_20260318`, `code_execution_20260521`, `memory_20250818`, `bash_20250124`, `computer_toolset_20260801`). |
| `tool_choice` | optional | `{"type":"auto"}`, `{"type":"any"}`, `{"type":"tool","name":...}`, `{"type":"none"}`. The first three accept `disable_parallel_tool_use`. |
| `cache_control` | optional | Top-level, `{"type":"ephemeral","ttl":"5m"\|"1h"}`. Default TTL `5m`. See section 5. |
| `container`, `diagnostics`, `inference_geo` | optional | Present in the schema; not detailed on the pages read. |

### 2a. `messages` rules

- Content is a string (shorthand for one text block) or an array of content blocks.
- Alternation: "models are trained on alternating user/assistant turns. Consecutive same-role turns are **combined** into one turn." (messages). A strict alternation requirement is not stated in the fetched text.
- Prefill: if the final message has role `assistant`, the response continues from it. On models that do not support prefill this returns 400 (messages). Errors page: Claude 4.6 and later, and Claude Mythos Preview, return 400 `invalid_request_error` with message `"This model does not support assistant message prefill. The conversation must end with a user message."` Prefill support for models before 4.6 is not stated on the pages read.
- Mid-conversation `{"role":"system"}` messages: named in the request schema and in the OpenAI-compatibility page; the dedicated page was not read.

### 2b. Thinking rules (errors, streaming, messages)

- Claude 4.7 and later: `thinking: {"type":"enabled"}` returns 400 `"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort"...`.
- Claude 4.5 and earlier: `adaptive` returns 400 `adaptive thinking is not supported on this model`.
- Fable/Mythos 5.x, Opus 5.5 and Mythos Preview: `disabled` returns 400 (thinking always on).
- Claude Sonnet 5.5 and Haiku 5.5 (errors): `disabled` on Sonnet 5.5 returns 400; use `{"type":"between_tools"}`. `between_tools` at `xhigh` or `max` effort returns 400. Haiku 5.5 accepts `disabled`, with the same effort limits.
- `between_tools` on any model other than Claude Sonnet 5.5 returns 400 `"thinking.type.between_tools" is not supported for this model.`
- Thinking blocks must be passed back exactly as received, including empty `thinking` fields. Modified blocks return 400 (errors).
- The Messages page states: thinking blocks must be passed back unmodified, or the API returns 400 `invalid_request_error`.

### 2c. Sampling parameters: `temperature`, `top_p`, `top_k`

- Versioning (12): with API version `2026-10-21`, "The `temperature`, `top_p`, and `top_k` request parameters are removed. A request that sends any of them returns a 400 error on every model."
- OpenAI-compatibility page (14) describes Claude 4.7+ behaviour for the compatibility layer: `temperature` below 1 and `top_p` other than `0.99` return 400; omit both. This is stated for the OpenAI layer, not the native API.
- The Messages sampling section was not reached. The per-model list of sampling restrictions for the native API is **not confirmed** from the pages read. Safe rule for the adapter: do not send these fields on `2026-10-21`.

### 2d. Other request notes

- Tool names: section 2 table. Tool input is returned as a parsed object in `tool_use.input`; streamed as partial JSON strings (see section 4).
- Strict tool use: `strict: true` is a field on the tool definition (structured-outputs page). Schema-limit rules are in section 3.
- Forced tool use: `tool_choice` `any` or `tool` returns 400 `tool_choice: type "tool" and "any" are not supported for this model.` on Fable 5.2, Mythos 5.2, Opus 5.5, Sonnet 5.5, Fable 5.1 and Mythos 5.1 (errors). `auto` and `none` are accepted.

## 3. Structured output (JSON conforming to a schema)

Source: structured-outputs (5), messages (2), versioning (12), errors (10).

- Request field: `output_config.format` with `"type": "json_schema"` and a `schema` object. Example from the page:
  ```json
  "output_config": { "format": { "type": "json_schema", "schema": { ... } } }
  ```
- Response: JSON is "in the response's text content block". Raw callers parse `block.text` from the `text` block.
- Status: `featureMetadata.status: stable` (listed as stable on Claude API and other platforms). No beta header is named for this feature in the pages read. The examples send `anthropic-version: 2026-10-21`.
- Strict tool use is a separate feature: `"strict": true` on a tool definition. It validates tool names and inputs and can be used with JSON outputs in the same request.
- Supported models listed on the page: `claude-fable-5-2`, `claude-mythos-5-2`, `claude-fable-5-1`, `claude-mythos-5-1`, `claude-fable-5`, `claude-mythos-5`, `claude-mythos-preview`, `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5`, `claude-haiku-4-5-20251001`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-opus-4-5-20251101`.
- Schema limits (visible part):
  - Supported: types object, array, string, integer, number, boolean, null; `enum` and `const` (strings, numbers, booleans, nulls); `anyOf`, `allOf`; `$ref`, `$defs`, `definitions`; `default`; `required`; `additionalProperties: false` on objects; formats `date-time`, `time`, `date`, `duration`, `email`, `hostname`, `uri`, `ipv4`, `ipv6`, `uuid`; array `minItems` of 0 or 1 only.
  - Not supported: recursive schemas; `oneOf` (use `anyOf`); `not`; `anyOf` in the same object as `type` or `properties`.
  - Rest of the list: not found in the pages read (truncated).
- SDK helpers strip `minimum`, `maximum`, `minLength`, `maxLength`, `multipleOf` from the sent schema. Raw callers sending their own schema should not rely on those keywords being enforced.
- A `dict` field is sent as an object with empty `properties`, so only `{}` can come back (structured-outputs).
- Grammar caching: compiled grammars cached 24 hours from last use. Changing `output_config.format` invalidates the prompt cache for that thread (structured-outputs).
- Deprecation of the older `output_format` request field: **not found in the pages read.** Use `output_config.format` as shown on the page.

## 4. Streaming

Source: streaming (3). Set `"stream": true` on `POST /v1/messages`. Response is `text/event-stream`.

### Event sequence

1. `message_start`: `data.message` is a Message with empty `content`. `stop_reason` is `null`. `usage` holds the input count and `output_tokens` (starts near 1).
2. For each content block: `content_block_start` (with `index`), zero or more `content_block_delta`, then `content_block_stop` (with `index`). Some blocks arrive whole with no deltas (e.g. `redacted_thinking`, server tool results, `fallback`).
3. One or more `message_delta`: `data.delta` has `stop_reason` and `stop_sequence`; `data.usage` has cumulative token counts (the page warns they are cumulative).
4. `message_stop`.
- `ping` events can appear anywhere.
- Unknown event types may be added; handle them gracefully (streaming, versioning).

### Exact payloads (from the page)

```
event: message_start
data: {"type": "message_start", "message": {"id": "msg_...", "type": "message", "role": "assistant", "content": [], "model": "claude-opus-5-5", "stop_reason": null, "stop_sequence": null, "usage": {"input_tokens": 25, "output_tokens": 1}}}

event: content_block_start
data: {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}

event: ping
data: {"type": "ping"}

event: content_block_delta
data: {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Hello"}}

event: content_block_stop
data: {"type": "content_block_stop", "index": 0}

event: message_delta
data: {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": null}, "usage": {"output_tokens": 15}}

event: message_stop
data: {"type": "message_stop"}
```

Tool use block start: `content_block_start` with `content_block: {"type":"tool_use","id":...,"name":...,"input":{}}`. Its `input_json_delta` events carry `delta.partial_json` (a partial JSON string). Accumulate the string and parse it at `content_block_stop`. The final `tool_use.input` is always an object.

Thinking block start: `content_block: {"type":"thinking","thinking":"","signature":""}`.

### Delta types

| `delta.type` | Field | Used for |
|---|---|---|
| `text_delta` | `text` | `text` blocks |
| `input_json_delta` | `partial_json` | `tool_use` / `server_tool_use` input |
| `thinking_delta` | `thinking` | `thinking` blocks |
| `signature_delta` | `signature` | sent just before `content_block_stop` of a thinking block |

With `display: "omitted"`, a thinking block gets one `thinking_delta` with empty `thinking`, then one `signature_delta`.

### Where stop_reason and usage arrive

- `stop_reason`: in `message_delta.delta.stop_reason`. It is `null` in `message_start`.
- `usage`: `message_start.message.usage` (input and initial output) and `message_delta.usage` (cumulative output). Use the last `message_delta` for totals.

### Errors inside a stream

- Mid-stream errors arrive as an SSE `error` event after the HTTP 200:
  ```
  event: error
  data: {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}
  ```
  `overloaded_error` normally maps to HTTP 529 in non-streaming responses (streaming page).
- The SDK ends the stream and raises an error. Raw callers must parse the `error` event themselves.
- Errors page: "The SDK doesn't retry an error in a stream."
- Stream end: there is no `[DONE]` sentinel. The versioning page says the 2023-06-01 format "Removed unnecessary `data: [DONE]` event". The stream ends with `message_stop`. Treat a stream that closes without `message_stop` as an incomplete response (errors page, PHP note on dropped connections, and streaming recovery section).
- Recovery: Claude 4.6 and later: capture the partial response, send a new request with a user message containing the partial text and an instruction to continue. Tool-use and thinking blocks cannot be partly recovered (streaming, "Error recovery").

### Server-tool streams

Web search results arrive as `server_tool_use` blocks (input streamed as `input_json_delta`) followed by a `web_search_tool_result` block with no deltas, then text blocks. The final `message_delta.usage` carries `server_tool_use.web_search_requests` (streaming page, web search example).

## 5. Prompt caching

Source: prompt-caching (4) unless noted.

### Syntax and placement

- Explicit breakpoint: `cache_control` on a content block, in `system` (array form), `tools`, or `messages[].content`:
  ```json
  "system": [ { "type": "text", "text": "...", "cache_control": { "type": "ephemeral" } } ]
  ```
- Automatic (top-level) caching: one top-level field, `"cache_control": {"type": "ephemeral"}`. It applies the breakpoint to the last cacheable block and moves it forward as the conversation grows. Not supported on Amazon Bedrock `bedrock-runtime` (400).
- `ephemeral` is the only cache type.
- TTL: default 5 minutes (no `ttl` field). 1 hour: `"cache_control": {"type": "ephemeral", "ttl": "1h"}`. When mixing TTLs, 1-hour entries must come before 5-minute entries.
- Edge cases: automatic caching with an explicit breakpoint on the last block using the same TTL is a no-op. A different TTL returns 400. Four explicit breakpoints already present returns 400 (no slot left for automatic caching).
- Maximum breakpoints: **4 per request**. Automatic caching uses one slot when combined with explicit ones.

### Where entries are written and read (read 2026-12-13, page 4)

Added for issue 288, from a second read of the prompt-caching page:

- "Cache writes occur only at your breakpoint." Marking a block "writes exactly one cache entry: a hash of the prefix ending at that block". No entry is written for an earlier position.
- A read computes the prefix hash at the breakpoint; if no entry matches, it walks backward one block at a time, at most 20 positions, looking for an entry an earlier request wrote.
- "Cache hits require 100 percent identical prompt segments, including all text and images up to and including the block marked with cache control."
- Consequence for Nexus: a marker reads an earlier turn's entry only when the marked block, and everything before it, repeats exactly. A marker placed after text that grows on each turn writes a new entry on each turn and reads none.
- The page shows only `"ttl": "1h"` as an explicit value on a block; five minutes is the default without `ttl`. Whether `"ttl": "5m"` is accepted on a block is not stated on this page (the Messages page lists `"5m"` for the top-level field), so Nexus writes five minutes as no `ttl`.
- The page does not say how the model reads two text blocks in one message.

### Minimum cacheable length (Claude API)

| Minimum tokens | Models (as listed) |
|---|---|
| 512 | Fable 5.2, Mythos 5.2, Fable 5.1, Mythos 5.1, Opus 5.5, Opus 5, Sonnet 5.5, Fable 5, Mythos 5, Haiku 5.5 |
| 1,024 | Opus 4.8, Sonnet 5, Sonnet 4.6, Opus 4.1, Opus 4, Sonnet 4 |
| 2,048 | Mythos Preview, Opus 4.7 |
| 4,096 | Opus 4.6, Opus 4.5, Haiku 4.5 |

Shorter prompts are silently not cached.

### Invalidation

Render order: `tools` -> `system` -> `messages`. A change at one level invalidates that level and everything after it.

- Tool definitions (names, descriptions, parameters): invalidate tools, system and messages.
- Web search toggle, citations toggle, `speed` setting: invalidate system and messages, not tools.
- `tool_choice`, images added or removed: invalidate messages only.
- Thinking parameters and `output_config.effort`: invalidate messages (tools and system too, depending on model).
- Dropped thinking blocks: change the prefix from that block onward.
- Matching is exact: text and images must be identical up to and including the marked block.

### Pricing multipliers (relative to base input price)

| Operation | Multiplier |
|---|---|
| 5-minute cache write | 1.25x |
| 1-hour cache write | 2x |
| Cache read / hit / refresh | 0.1x (exceptions: 0.025x on Fable 5.2, Mythos 5.2, Fable 5.1, Mythos 5.1; 0.05x on Opus 5.5 and Sonnet 5.5) |

Example in the docs (Opus 5.5 at $4/MTok base): 5m write $5, 1h write $8, cache read $0.20.

### Usage fields

- `usage.input_tokens`: tokens **after the last cache breakpoint only**. Not the total.
- `usage.cache_creation_input_tokens`: tokens written to cache in this request (or `null`).
- `usage.cache_read_input_tokens`: tokens read from cache (or `null`).
- `usage.cache_creation`: `{"ephemeral_5m_input_tokens": N, "ephemeral_1h_input_tokens": N}`. The sum of these two equals `cache_creation_input_tokens`.
- Total input: `total_input_tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens`.
- If both cache counts are 0, the prompt was not cached.

Verification hint from the docs: `cache_read_input_tokens` stays at 0 across repeated requests only when something invalidates the prefix.

## 6. Response shape

Source: messages (2), streaming (3).

Message object fields: `id`, `type` (always `"message"`), `role` (always `"assistant"`), `content` (array), `model`, `stop_reason`, `stop_sequence`, `usage`, `container` (non-null when a container tool ran; fields `id`, `expires_at`, `skills`), `stop_details` (see below), `diagnostics`.

Content block types named on the pages: `text`, `thinking`, `redacted_thinking`, `tool_use`, `server_tool_use`, `web_search_tool_result`, `fallback` (streaming page, at server-side fallback boundaries).

### stop_reason values

| Value | Meaning (as documented) |
|---|---|
| `end_turn` | Natural stopping point |
| `max_tokens` | `max_tokens` or the model maximum exceeded |
| `stop_sequence` | A custom `stop_sequences` entry was generated |
| `tool_use` | One or more tools invoked |
| `pause_turn` | A long-running turn was paused. "You may provide the response back as-is in a subsequent request to let the model continue." |
| `refusal` | "when streaming classifiers intervene to handle potential policy violations" |
| `model_context_window_exceeded` | The context window was exceeded |

Non-streaming: `stop_reason` is never null. Streaming: null in `message_start`.

### stop_details

Present only when `stop_reason` is `"refusal"` (structured-outputs and messages pages; `stop_details` is documented as `RefusalStopDetails` or `null`). Fields: `type` (`"refusal"`), `category`, `explanation`. Category values listed: `"cyber"`, `"bio"`, `"frontier_llm"`, `"reasoning_extraction"`, `"general_harms"`, `"cryptanalysis"`, or `null`.

### usage object

| Field | Notes |
|---|---|
| `input_tokens` | Tokens after the last cache breakpoint (min 0) |
| `output_tokens` | Inclusive billing total |
| `cache_creation_input_tokens` | or `null` |
| `cache_read_input_tokens` | or `null` |
| `cache_creation` | `ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens` (both default 0) |
| `service_tier` | `"standard"`, `"priority"`, `"batch"`, or `null` |
| `server_tool_use` | `web_search_requests`, `web_fetch_requests` (both default 0), or `null` |
| `inference_geo`, `output_tokens_details` (with `thinking_tokens`), `speed` (`"standard"`, `"fast"`, `null`) | Listed on the Messages page |

## 7. Models list endpoint

Source: models/list (7); models overview (6).

- `GET /v1/models`
- Query parameters:
  - `limit`: default 20, range 1 to 1000.
  - `after_id`, `before_id`: cursors.
  - `lifecycle[]`: up to 3 of `active`, `deprecated`, `retired`. Default (when omitted): `active` and `deprecated`. `retired` only when requested.
- Response: `{"data": [ModelInfo...], "first_id", "has_more", "last_id"}`.
- Each ModelInfo has: `type` (`"model"`), `id`, `display_name`, `created_at`, `deprecated_at`, `retires_at`, `lifecycle` (`active`/`deprecated`/`retired`), `line` (`haiku`, `sonnet`, `opus`, `fable`, `mythos`, or null), `max_input_tokens` (the context window), `max_tokens` (the max output), `capabilities`.
- `capabilities` sub-fields: `async_tools`, `batch`, `citations`, `code_execution`, `context_management` (strategies `clear_thinking_20251015`, `clear_tool_uses_20250919`, `compact_20260112`), `effort` (`low`, `medium`, `high`, `xhigh`, `max`, `supported`), `image_input`, `pdf_input`, `server_tools` (`web_search`, `code_execution`, `supported`), `structured_outputs`, `thinking` (`supported`, and `types` with `adaptive`, `between_tools`, `disabled`, `enabled`).
- **Pricing is not in the model object.** Pricing is on the models overview and pricing pages, not in this endpoint.

## 8. Token counting endpoint

Source: token-counting (8), messages-count-tokens (9).

- `POST /v1/messages/count_tokens`.
- Body accepts the same structured inputs as creating a message: `model`, `messages`, `system`, `tools`, `tool_choice`, `thinking`, `output_config`, `speed`, `cache_control`. `max_tokens` is not listed among the count endpoint's body parameters.
- Response: `{"input_tokens": N}` (example in docs: `{ "input_tokens": 14 }`).
- Counts are an estimate. "You are not billed for system-added tokens."
- Not supported: server tools except the advisor tool (web search, web fetch, code execution, tool search), the MCP connector, and `image`/`document` blocks with `url` or `file` sources. Send base64 instead.
- Does not use prompt caching.
- Stability: the page's feature metadata says `status: stable`.
- Cost: free to use. Rate limit by tier, RPM: Start 5,000; Build 10,000; Scale 20,000. Separate from message creation limits.
- Zero data retention: eligible (excludes Covered Models).
- Managed Agents: not available.

## 9. Errors

Source: errors (10), rate-limits (11), versioning (12).

Error body:
```json
{
  "type": "error",
  "error": { "type": "not_found_error", "message": "The requested resource could not be found." },
  "request_id": "req_011CSHoEeqs5C35K2UUqR7Fy"
}
```
`error.details.error_code` appears on some errors (e.g. `enforced_spend_limit_reached`, `ramp_limit_exceeded`, `organization_on_hold`). Unknown codes should be handled by `type` or status.

HTTP status table (errors page):

| HTTP | `error.type` | Notes |
|---|---|---|
| 400 | `invalid_request_error` | Format or content problem. Also returned when a spend limit the user set is reached. |
| 401 | `authentication_error` | Credential problem. |
| 402 | `billing_error` | Billing or payment problem. |
| 403 | `permission_error` | No permission for the resource. |
| 404 | `not_found_error` | Wrong path or ID. |
| 409 | `conflict_error` | Concurrent modification or unique-value conflict. |
| 413 | `request_too_large` | Over the size limit. |
| 429 | `rate_limit_error` | Rate limit, spend cap or ramp limit. |
| 500 | `api_error` | Internal error. Do not retry if `x-should-retry` is `false`. |
| 504 | `timeout_error` | Request timed out. |
| 529 | `overloaded_error` | "The API is temporarily overloaded." |

Retry behaviour (errors page):
- If the response has `x-should-retry` (`true` or `false`), follow it.
- Otherwise retry connection errors, timeouts, and statuses 408, 409, 429 and 500 and above.
- If `retry-after` is present, wait that many seconds. Otherwise use exponential backoff from 0.5 to 8 seconds.
- Without the SDK, implement these in your own code with a retry limit (errors page).
- SDK default: 2 retries (3 attempts), per the errors page.

Rate-limit headers (rate-limits page):
- `retry-after`: seconds to wait. Not present on every 429; the spend-cap 429 never carries it.
- `anthropic-ratelimit-requests-limit`, `-requests-remaining`, `-requests-reset` (RFC 3339)
- `anthropic-ratelimit-tokens-limit`, `-tokens-remaining`, `-tokens-reset`
- `anthropic-ratelimit-input-tokens-limit`, `-input-tokens-remaining`, `-input-tokens-reset`
- `anthropic-ratelimit-output-tokens-limit`, `-output-tokens-remaining`, `-output-tokens-reset`
- Priority Tier variants: `anthropic-priority-*`.
- Fast-mode variants: `anthropic-fast-*` (named on the page; details not read).

Rate limit rules:
- Measured as RPM, ITPM and OTPM per model class, and by usage tier (Start, Build, Scale, Custom).
- ITPM counts `input_tokens` + `cache_creation_input_tokens`. `cache_read_input_tokens` does not count.
- OTPM is evaluated as tokens are produced. `max_tokens` does not count against it.
- Token bucket algorithm: capacity is replenished continuously.
- Spend-cap 429: `error.type` `rate_limit_error` with `error.details.error_code` `enforced_spend_limit_reached`, no `retry-after`. Retrying does not help until access resumes.
- Ramp-limit 429: `error.details.error_code` `ramp_limit_exceeded`. Wait at least `retry-after`, then ramp up by at most one step per minute.
- User-set spend limit reached: HTTP 400 `invalid_request_error`, message starts `You have reached your specified API usage limits`.

Request ID:
- Every response has `request-id` (header), and the same value is in `request_id` in error bodies.
- Include it in support requests.

Mid-stream errors: see section 4.

## 10. OpenAI SDK compatibility layer

Source: openai-sdk (14).

- What it is: an endpoint that lets the official OpenAI SDK call Claude. Change the base URL to `https://api.anthropic.com/v1/` and the key to a Developer API key. Model names are Claude names.
- Recommendation (verbatim from the page): "This compatibility layer is primarily intended to test and compare model capabilities, and is not considered a long-term or production-ready solution for most use cases." The page directs production users to the native Claude API. Its Tip says the native API gives full feature access, including PDF processing, citations, thinking and prompt caching.
- **Prompt caching: not supported** through the layer. Its page says it is supported in the Anthropic SDKs.
- Other limits: `strict` on function tools is ignored; `response_format` accepts only `json_schema` with `strict: true`; `tool_choice` `"required"` or a named function fails on some models; `reasoning_effort` is ignored; audio and file inputs return 400; no OpenTelemetry spans; system and developer messages are concatenated into the top-level `system`; thinking output is not returned.
- Thinking via the layer: send `thinking` as an extra body field. `{"type":"adaptive"}` returns 400 in the layer.
- Rate limits: follow the standard `/v1/messages` limits.
- Headers: `x-ratelimit-*` names are mapped; `x-request-id` carries the Claude request ID.

Adapter recommendation (from these facts): use the native `POST /v1/messages` with raw fetch. Do not use the compatibility layer for production; it lacks prompt caching and structured-output parity.

## 11. Beta and deprecated items

Source: beta-headers (13), versioning (12), messages (2), models/overview (6), errors (10).

- **Beta header**: `anthropic-beta`. Comma-separated list, or repeated headers (both accepted). Feature names follow `feature-name-YYYY-MM-DD`. Invalid or unauthorised names return 400 `invalid_request_error` (`Unexpected value(s) ... for the anthropic-beta header`).
- Beta features may have breaking changes, be removed, or have different limits/pricing (beta-headers).
- Endpoint-specific beta headers (must be sent on raw requests to those endpoints): `managed-agents-2026-04-01` (`/v1/agents`, `/v1/sessions`, `/v1/environments`); `agent-memory-2026-07-22` (`/v1/memory_stores`). Not needed for Messages.
- Beta items seen on the pages: fast mode `fast-mode-2026-02-01` (`speed: "fast"`, messages page); `thinking-binding-controls-2026-08-01` (`thinking.block_binding`, errors and streaming pages); `display: "updates"` for thinking is marked beta on the streaming page, but its beta name is not in the text read; `output-300k-2026-03-24` (Message Batches output up to 300k, models overview). Server-side fallback and its beta name: not read.
- Deprecated: Opus 4.5 (`claude-opus-4-5`, `claude-opus-4-5-20251101`) deprecated, end-of-life January 22, 2027, per the Messages schema note (messages). Claude Opus 4.1, Opus 4, Sonnet 4.5, Sonnet 4 are marked retired except on some partner platforms (models overview).
- Versioning: `2026-10-21` removes `temperature`, `top_p`, `top_k` (400 on every model) and rejects `document` blocks in assistant messages and non-empty `citations` in user text blocks (versioning).
- Extended thinking `budget_tokens` (`enabled`) is rejected on Claude 4.7 and later (errors). Adaptive thinking is rejected on Claude 4.5 and earlier (errors).
- Retirement dates (models overview): Fable 5.2 not sooner than 2027-11-09; Opus 5.5 not sooner than 2027-09-22; Sonnet 5.5 not sooner than 2027-09-28; Haiku 5.5 not sooner than 2027-10-07.

## 12. Model IDs and context (models overview)

Source: models/overview (6). Table excerpt; prices are base per million tokens.

| Model | API ID | Context | Max output | Input / output $ per MTok |
|---|---|---|---|---|
| Claude Fable 5.2 | `claude-fable-5-2` | 1M | 128K | $8 / $40 |
| Claude Opus 5.5 | `claude-opus-5-5` | 1M | 128K | $4 / $20 |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | 1M | 128K | $2 / $10 |
| Claude Haiku 5.5 | `claude-haiku-5-5` | 1M | 128K | from $0.10 / from $0.50 |
| Claude Opus 5 | `claude-opus-5` | 1M | 128K | $5 / $25 |
| Claude Sonnet 5 | `claude-sonnet-5` | 1M | 128K | $2 / $10 |
| Claude Sonnet 4.6 | `claude-sonnet-4-6` | 1M | 128K | $3 / $15 |
| Claude Opus 4.8 | `claude-opus-4-8` | 1M | 128K | $5 / $25 |
| Claude Opus 4.7 | `claude-opus-4-7` | 1M | 128K | $5 / $25 |
| Claude Opus 4.6 | `claude-opus-4-6` | 1M | 128K | $5 / $25 |
| Claude Opus 4.5 | (deprecated) | 200K | 64K | $5 / $25 |
| Claude Haiku 4.5 | `claude-haiku-4-5` | 200K | 64K | $1 / $5 |

Also listed: Mythos 5.2, 5.1, 5, and Fable 5.1 and Fable 5 (limited access for Mythos). The streaming and structured-output pages use the dated snapshot ID `claude-haiku-4-5-20251001` and `claude-opus-4-5-20251101`. Model default effort: Opus 5.5 and Haiku 5.5 default to `medium`; Fable 5.2 and Sonnet 5.5 to `high` (models overview).

Notes from the models overview: "Every Claude model ID is a pinned snapshot, including the dateless IDs used from the 4.6 generation on."

## 13. Facts the adapter must get right (summary)

- Send `x-api-key` (or `Authorization: Bearer`), `anthropic-version: 2026-10-21`, `content-type: application/json`.
- Do not send `temperature`, `top_p`, `top_k` on this version.
- Do not send assistant prefill on 4.6+ models.
- Use `output_config.format` for JSON schema; `strict: true` on tools for schema-valid tool input.
- Read `stop_reason` before reading `content`; handle `refusal` (with `stop_details`), `max_tokens`, `pause_turn`, `model_context_window_exceeded`.
- Stream: parse SSE `event:`/`data:`; no `[DONE]`; treat `message_stop` as the end; handle the `error` event; `overloaded_error` is the mid-stream form of 529.
- Retry per `x-should-retry` and `retry-after`; otherwise exponential backoff 0.5 to 8 seconds, with a limit.
- Log `request-id` on every response.
- For cache accounting: total input = `cache_read_input_tokens + cache_creation_input_tokens + input_tokens`.

## 14. Not confirmed from the pages read

- Full sampling-parameter restriction list for the native API by model (Messages sampling section not reached).
- Whether `max_tokens` is strictly required (the schema shows it without the optional marker; the docs do not state the rule in prose).
- Message alternation as a hard rule (docs say same-role turns are combined; a strict rule is not stated).
- Whether `system` messages in `messages` are accepted on every current model (page lists it; per-model gating is on the mid-conversation page, not read).
- Prefill behaviour on models older than 4.6 (not stated).
- Schema-limit list beyond the visible part of the structured-outputs page.
- The `output_format` legacy field status (not found in the pages read).
- Pricing per token for each model beyond the overview table; cache pricing for every model (only the multipliers and examples above).
- Retry behaviour details for fast-mode headers (`anthropic-fast-*`).
- Server-side fallback (refusal fallback) and `refusal` billing: not read.

## Verification pass (2026-12-12)

A second read of the versioning, Messages and structured-outputs pages confirmed:

- `anthropic-version` values are `2026-10-21`, `2023-06-01` and `2023-01-01`; the latest is recommended.
- On `2026-10-21`, `temperature`, `top_p` and `top_k` are removed and return 400 on every model. Whether `2023-06-01` still accepts them is not stated.
- Structured output is `output_config.format` with `{"type": "json_schema", "schema": {...}}` and needs no beta header. The older `output_format` field is reported as deprecated (from a summarized read, not verbatim).
- A top-level `cache_control` is documented: it applies a marker to the last cacheable block.
- Streams end with `message_stop`; there is no `[DONE]`.

Still open: the per-model sampling section of the Messages page and the prompt-caching page were not re-read in this pass.

## Smoke test on a real account

No test in the repository reaches Anthropic. `scripts/smoke-anthropic.ts` sends real requests to an account: a plain turn in each delivery mode, then one schema-bound request for each operation. `docs/installation/provider-configuration.md` describes how to run it.

Record each run here: the date, the model, which requests completed, and any difference from this page.

| Date | Model | Plain turn | Streamed turn | Schema-bound | Cache reads | Differences from this page |
|---|---|---|---|---|---|---|
| not run yet | | | | | built in dialect revision 3 (issue 288); not run on an account | |
