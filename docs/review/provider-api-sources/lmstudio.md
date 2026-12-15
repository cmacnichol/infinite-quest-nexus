# LM Studio Developer API: Source Reference

Date: 2026-12-12

Source: official lmstudio.ai developer documentation, read via WebFetch. Field names and literal values are quoted from the pages. Descriptions are paraphrased by the fetch tool unless marked verbatim. Where a fact is not in the docs, the cell says "not found in the docs".

## Pages read

- https://lmstudio.ai/docs/developer/rest (overview)
- https://lmstudio.ai/docs/developer/rest/chat
- https://lmstudio.ai/docs/developer/rest/streaming-events
- https://lmstudio.ai/docs/developer/rest/stateful-chats
- https://lmstudio.ai/docs/developer/rest/list
- https://lmstudio.ai/docs/developer/rest/load
- https://lmstudio.ai/docs/developer/rest/unload
- https://lmstudio.ai/docs/developer/rest/download
- https://lmstudio.ai/docs/developer/rest/download-status
- https://lmstudio.ai/docs/developer/rest/endpoints (v0)
- https://lmstudio.ai/docs/developer/openai-compat
- https://lmstudio.ai/docs/developer/openai-compat/chat-completions
- https://lmstudio.ai/docs/developer/openai-compat/responses
- https://lmstudio.ai/docs/developer/openai-compat/structured-output
- https://lmstudio.ai/docs/developer/openai-compat/models
- https://lmstudio.ai/docs/developer/openai-compat/embeddings
- https://lmstudio.ai/docs/developer/openai-compat/completions
- https://lmstudio.ai/docs/developer/anthropic-compat
- https://lmstudio.ai/docs/developer/core/ttl-and-auto-evict
- https://lmstudio.ai/docs/developer/core/authentication
- https://lmstudio.ai/docs/developer/core/server
- https://lmstudio.ai/docs/developer/api-changelog

Failed to load: https://lmstudio.ai/docs/developer/core/server-settings (HTTP 404). Not retried under another URL.

Not read: openai-compat/decisions, jev-compat pages, core/mcp, core/lmlink, headless pages, rest/quickstart.

## 1. API surfaces

| Surface | Path prefix | Status stated in docs | Recommended | Source |
|---|---|---|---|---|
| Native REST v1 | `/api/v1/*` | Not labelled beta/deprecated. Page says "we have officially released our native v1 REST API at `/api/v1/*` endpoints" (LM Studio 0.4.0). | Yes: "recommend using it" | rest, api-changelog |
| REST v0 | `/api/v0/*` | Not labelled deprecated. Page says "Previously, there was a v0 REST API." and "We recommend using the v1 API for new projects!" | No (v1 recommended) | rest/endpoints |
| OpenAI-compatible | `/v1/*` | No status stated. | Not recommended over v1 in the docs; no comparison stated | openai-compat |
| Anthropic-compatible | `/v1/messages` (POST) | No status stated. Added in LM Studio 0.4.1 per changelog (no date listed). | Not addressed | anthropic-compat, api-changelog |
| Jev-compatible | not read in detail | not read | not read | rest (link only) |

Notes:
- The overview's comparison table uses `/api/v1/chat`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`.
- The `/v1/completions` page says "This endpoint is no longer supported by OpenAI. LM Studio continues to support it." The sidebar labels it "Completions (Legacy)". This is the only deprecation-type wording found for the OpenAI-compatible surface. It is not labelled "deprecated" by LM Studio.
- No page uses the words "beta" or "experimental".

## 2. Native chat: `POST /api/v1/chat`

Source: rest/chat. Field types and literal values below are from the fetch. Descriptions are paraphrased.

| Field | Type | Default | Notes |
|---|---|---|---|
| `model` | string | not stated (required) | Model identifier |
| `input` | string or array of objects | not stated | Text item: `type: "text"`, `content` (string). Image item: `type: "image"`, `data_url` (base64 data URL) |
| `system_prompt` | string | not stated | Optional |
| `integrations` | array of string or object | not stated | String = plugin ID shorthand. Plugin object: `type: "plugin"`, `id`, optional `allowed_tools` (all plugin tools if omitted). Ephemeral MCP: `type: "ephemeral_mcp"`, `server_label`, `server_url`, optional `allowed_tools`, optional `headers` (object) |
| `stream` | boolean | `false` | SSE streaming |
| `temperature` | number | not stated | Range [0,1] |
| `top_p` | number | not stated | Range [0,1] |
| `top_k` | integer | not stated | |
| `min_p` | number | not stated | Range [0,1] |
| `repeat_penalty` | number | not stated | 1 = no penalty |
| `max_output_tokens` | integer | not stated | |
| `reasoning` | string | model's automatic setting | `"off"`, `"low"`, `"medium"`, `"high"`, `"on"`. Errors if the model does not support the value |
| `context_length` | integer | not stated | Higher recommended for MCP use |
| `store` | boolean | `true` (per the field description) | See below |
| `previous_response_id` | string | not stated | Must start with `"resp_"` |

Structured output: **not found in the docs** for the native endpoint. No response-format or JSON-schema field is listed. Use `/v1/chat/completions` for structured output.

Tool and MCP fields: `integrations` (above). Remote MCP on the Responses endpoint uses `tools` (see section 5). The stateful-chats page states no other MCP fields.

### `store` and stateful chat

- Field description (verbatim): "Whether to store the chat. If set, response will return a `"response_id"` field. Default `true`."
- The stateful-chats page says `/api/v1/chat` "is stateful by default". It does not state a default value.
- Conflict: the chat page says default `true`. The stateful-chats page gives no default. Treat `true` as the documented default, and verify before relying on it.
- `"store": false` disables storage. The response then has no `response_id`.
- To continue a conversation, send the prior `response_id` as `previous_response_id` plus the new `input`. Each response returns a new `response_id`.
- Retention period: not found in the docs.

## 3. Native response shape

Source: rest/chat.

- `model_instance_id` (string): ID of the loaded instance that produced the response.
- `output` (array): the page says "Each item can be one of three types" but lists four:
  - `message`: `type`, `content` (string)
  - `tool_call`: `type`, `tool` (string), `arguments` (object), `output` (string), `provider_info` (`type`: `"plugin"` or `"ephemeral_mcp"`, optional `plugin_id`, optional `server_label`)
  - `reasoning`: `type`, `content` (string)
  - `invalid_tool_call`: `type`, `reason` (string), `metadata` (`type`: `"invalid_name"` or `"invalid_arguments"`, `tool_name`, optional `arguments`, optional `provider_info`)
- `stats` (object, "Token usage and performance metrics"):
  - `input_tokens` (number)
  - `total_output_tokens` (number)
  - `reasoning_output_tokens` (number)
  - `tokens_per_second` (number)
  - `time_to_first_token_seconds` (number)
  - `model_load_time_seconds` (number, optional; present only if the model was not already loaded)
- `response_id` (string, starts with `"resp_"`, present when `store` is `true`)

Example excerpt (verbatim): `"model_instance_id": "ibm/granite-4-micro"`, `"input_tokens": 646`.

## 4. Native streaming (`stream: true`)

Source: rest/streaming-events.

Wire format:
```
event: <event type>
data: <JSON event data>
```

Each payload also has `type`, equal to the event name.

| Event | Payload fields |
|---|---|
| `chat.start` | `model_instance_id` |
| `model_load.start` | `model_instance_id` (not emitted if the model is already loaded) |
| `model_load.progress` | `model_instance_id`, `progress` (0 to 1) |
| `model_load.end` | `model_instance_id`, `load_time_seconds` |
| `prompt_processing.start` | none |
| `prompt_processing.progress` | `progress` (0 to 1) |
| `prompt_processing.end` | none |
| `reasoning.start` / `reasoning.end` | none |
| `reasoning.delta` | `content` |
| `tool_call.start` | `tool`, `provider_info` |
| `tool_call.arguments` | `tool`, `arguments`, `provider_info` |
| `tool_call.success` | `tool`, `arguments`, `output`, `provider_info` |
| `tool_call.failure` | `reason`, `metadata` |
| `message.start` / `message.end` | none |
| `message.delta` | `content` |
| `error` | `error`: `type`, `message`, optional `code`, optional `param` |
| `chat.end` | `result`: `model_instance_id`, `output`, `stats`, optional `response_id` |

- Order: the stream "always begins with `chat.start` and concludes with `chat.end`." Middle events arrive in order; the full interleaving is not documented.
- Stream end: `chat.end` is the terminal event. No `[DONE]` marker is documented.
- Mid-stream errors: an `error` event is sent. The docs say "The final payload will still be sent in `chat.end` with whatever was generated." Tool failures use `tool_call.failure`, not `error`.
- Example `error` payload (verbatim): `"type": "error"`, `"error": {"type": "invalid_request", "message": "\"model\" is required", "code": "missing_required_parameter", "param": "model"}`.

## 5. OpenAI-compatible endpoints

Source: openai-compat and its subpages. Base URL in examples: `http://localhost:1234/v1`. No API key or auth requirement is described on the overview page; the only header shown is `Content-Type: application/json`.

| Endpoint | Method and path | Notes |
|---|---|---|
| Models | `GET /v1/models` | "Returns the models visible to the server." Response fields: not found in the docs |
| Responses | `POST /v1/responses` | Fields shown in examples: `model`, `input`, `reasoning` (e.g. `{ "effort": "low" }`), `previous_response_id`, `stream`, `tools` (remote MCP: `"type": "mcp"`, `server_label`, `server_url`, `allowed_tools`). Remote MCP is opt-in: "Enable Remote MCP in the app (Developer → Settings)." Streaming events named: `response.created`, `response.output_text.delta`, `response.completed` (partial list). Response shape: not found in the docs |
| Chat completions | `POST /v1/chat/completions` | Supported payload parameters listed: `model`, `top_p`, `top_k`, `messages`, `temperature`, `max_tokens`, `stream`, `stop`, `presence_penalty`, `frequency_penalty`, `logit_bias`, `repeat_penalty`, `seed`. Not mentioned on the page: `response_format`, `stream_options`, `tools`, `tool_choice` |
| Completions (legacy) | `POST /v1/completions` | "This endpoint is no longer supported by OpenAI. LM Studio continues to support it." "Prefer base models." Prompt template not applied |
| Embeddings | `POST /v1/embeddings` | Request/response fields: not found in the docs (refers to OpenAI reference). Example uses `input` (list of strings) and `model`, and reads `.data[0].embedding` |
| Decisions | `POST /v1/decisions` | Listed; not read |

Differences from OpenAI: the page says existing clients can be reused by changing the base URL. No differences are listed. Model names must come from LM Studio.

Streaming format and usage reporting on `/v1/chat/completions`: not found in the docs on the chat-completions page. Changelog entry 0.3.18 says "Adds `stream_options.include_usage`". Changelog 0.3.19 says "Fixes streaming usage stats".

### Structured output (`/v1/chat/completions` only)

Source: openai-compat/structured-output.

- `response_format` is an object with `type: "json_schema"`.
- Nested `json_schema` object with `name` (e.g. `joke_response`), `strict` (the curl example uses the string `"true"`; the Python example omits it), and `schema` (a JSON Schema object).
- Output is a JSON string at `choices[0].message.content`. The client must parse it.
- Caveat (verbatim): "Not all models are capable of structured output, particularly LLMs below 7B parameters."
- Other recognised parameters are honoured: "All parameters recognized by `/v1/chat/completions` will be honored."
- Enforcement: GGUF uses llama.cpp grammar-based sampling; MLX uses Outlines.
- Changelog 0.3.18 says `response_format.type` accepts `"text"`.

## 6. Anthropic-compatible endpoint

Source: anthropic-compat; changelog 0.4.1.

- Path: `POST /v1/messages`. This is the only endpoint listed.
- Headers: `Content-Type: application/json`. `x-api-key` is sent in the curl example. It is optional when "Require Authentication" is off. `anthropic-version`: not found in the docs.
- Auth when "Require Authentication" is on: the server "accepts both `x-api-key` and the standard `Authorization: Bearer <token>` header."
- Claude Code setup in the docs: `ANTHROPIC_BASE_URL=http://localhost:1234`, `ANTHROPIC_AUTH_TOKEN=lmstudio`.
- Supported and unsupported features: not found in the docs (no list given). Status: not stated.

## 7. Prompt caching and keeping a model warm

- Prompt or KV cache reuse: **not found in the docs** on the pages read.
- Cached-token reporting: not found in the docs. `stats` on the native response has no cache field.
- Keeping a model warm: see TTL (section 8). The `offload_kv_cache_to_gpu` load field is about KV placement, not reuse.
- Stateful chats (`previous_response_id`) resend no history, but the docs do not say this avoids reprocessing the prompt.

## 8. Model management

### List: `GET /api/v1/models`

Source: rest/list. No request parameters. Top-level response: `models` (array).

Model object:

| Field | Type / values |
|---|---|
| `type` | `"llm"`, `"embedding"`, `"decision"` |
| `publisher` | string |
| `key` | string |
| `display_name` | string |
| `architecture` | string or null; absent for embedding models |
| `quantization` | object or null: `name` (e.g. `"Q4_K_M"`, `"F16"`), `bits_per_weight` (e.g. `4`, `16`) |
| `size_bytes` | number |
| `params_string` | string or null (e.g. `"26B-A4B"`) |
| `loaded_instances` | array of `{id, config}`; empty if none loaded |
| `max_context_length` | number or null |
| `format` | `"gguf"`, `"mlx"`, or null |
| `capabilities` | object, absent for embedding and decision models: `vision` (bool), `trained_for_tool_use` (bool), `reasoning` (optional: `allowed_options`, `default`; values `"off"`, `"on"`, `"low"`, `"medium"`, `"high"`) |
| `decision_type`, `has_vision_adapter` | decision models only |
| `description` | string or null; absent for embedding and decision models |
| `variants`, `selected_variant` | present for multi-variant models |

Loaded instance `config`: `context_length` (always), `eval_batch_size`, `parallel`, `flash_attention`, `num_experts`, `offload_kv_cache_to_gpu` (the last four absent for embedding models).

Changelog 0.3.16 says it "Adds a `capabilities` array (e.g., tool use) to `GET /models` responses." Which listing that refers to (v0, `/v1/models`, or v1) is not stated in the docs.

### Load: `POST /api/v1/models/load`

Source: rest/load. Example base `http://localhost:1234`.

| Field | Type | Optional | Default |
|---|---|---|---|
| `model` | string | not labelled optional | not stated |
| `context_length` | number | yes | not stated |
| `eval_batch_size` | number | yes | not stated (llama.cpp LLM/decision only) |
| `flash_attention` | boolean | yes | not stated (llama.cpp only) |
| `num_experts` | number | yes | not stated (llama.cpp MoE only) |
| `offload_kv_cache_to_gpu` | boolean | yes | not stated; `false` keeps KV in CPU RAM |
| `echo_load_config` | boolean | yes | `false` |

- `ttl` is **not documented** on this endpoint. TTL on the load endpoint: not found in the docs (see section 9).
- Response: `type` (`"llm"`, `"embedding"`, `"decision"`), `instance_id`, `load_time_seconds`, `status` (`"loaded"`), optional `load_config` (only when `echo_load_config` is `true`).

### Unload: `POST /api/v1/models/unload`

Source: rest/unload. Request: `instance_id` (string). Response: `instance_id` (string).

### Download: `POST /api/v1/models/download`

Source: rest/download.

- Request: `model` (string; catalog identifier or exact Hugging Face link); `quantization` (optional string, e.g. `Q4_K_M`, Hugging Face links only).
- Response: `job_id` (optional), `status` (`"downloading"`, `"paused"`, `"completed"`, `"failed"`, `"already_downloaded"`), `completed_at`, `total_size_bytes`, `started_at` (optional).

### Download status: `GET /api/v1/models/download/status/:job_id`

Source: rest/download-status. Path param `job_id`. Response: `job_id`, `status` (`"downloading"`, `"paused"`, `"completed"`, `"failed"`), optional `bytes_per_second`, `estimated_completion` (ISO 8601), `completed_at`, `total_size_bytes`, `downloaded_bytes`, `started_at`.

### Just-in-time (JIT) loading

- The server tab/Server Settings text, which would describe it, was not read (the server-settings URL returned 404). The `server` page says only that the server is started from the Developer tab or `lms server start`, and does not mention JIT.
- The `/v1/models` note says: "The list may include all downloaded models when Just‑In‑Time loading is enabled."
- JIT settings name, default, and enabling steps: not found in the docs on the pages read.

## 9. Idle TTL and auto-evict

Source: core/ttl-and-auto-evict.

- Parameter: `ttl` in the request payload, in seconds. Example: `"ttl": 300` = 5 minutes, "if it is JIT loaded."
- Default for JIT-loaded models: "[Default: 60 minutes]."
- Set on the first request that JIT-loads a model (OpenAI-compatible or REST API).
- CLI: `lms load <model> --ttl 3600`. Models loaded with `lms load` have no TTL by default.
- Idle timer resets "every time the model receives a request." The model is unloaded when the TTL expires.
- Auto-Evict: enabled by default. Location: Developer tab > Server Settings. When on, it "unloads previously JIT loaded models before loading new ones", so at most one JIT model stays loaded. Models not loaded by JIT are not affected. When off, models stay until TTL expires or manual unload.
- Version: not stated (the page labels both features "(New)").
- Whether `POST /api/v1/models/load` accepts `ttl`: not found in the docs. The changelog 0.3.9 says the `ttl` field is for API-loaded models, which is not the same as the documented load endpoint.

## 10. Authentication and errors

Source: core/authentication.

- Auth is off by default: "By default, LM Studio does not require authentication for API requests."
- Enable: Developers Page > Server Settings toggle ("Require Authentication" on the Anthropic page).
- Create tokens: Server Settings > Manage Tokens > Create Token. Name and permissions are set. Copy the token at creation: "Once created, make sure to copy the token as it will not be shown again." Permission names: not found in the docs.
- Header: `Authorization: Bearer $LM_API_TOKEN` (REST). Anthropic-compatible also accepts `x-api-key`.
- Requires LM Studio 0.4.0 or newer.

Error body: the only documented shape is the mid-stream `error` event: `{"type": "error", "error": {"type", "message", "code"?, "param"?}}`. HTTP error response bodies for non-streaming requests: not found in the docs.

## 11. Version notes

- 0.4.1: Anthropic-compatible `POST /v1/messages` (no date listed).
- 0.4.0: native v1 REST API officially released at `/api/v1/*`; MCP via API; stateful chats; API-token auth; download/load/unload.
- 0.3.29 (2025-10-06): `POST /v1/responses` with stateful interactions; opt-in remote MCP.
- 0.3.18 (2025-07-10): `stream_options.include_usage`; `response_format.type` accepts `"text"`.
- 0.3.9 (2025-01-30): idle TTL (`ttl`, `lms load --ttl`).
- Full changelog: https://lmstudio.ai/docs/developer/api-changelog

## Could not confirm

- Native chat: `store` default (docs say `true` on the field, not stated on the stateful page); retention period; structured output on native endpoint (absent); full stream event interleaving; `output` item count (docs say three, list four).
- OpenAI-compatible: streaming format and usage fields on chat completions; response shapes for models, embeddings, responses; `response_format` and `tools` on chat completions (not listed on the page, though the changelog covers them).
- Caching: any prompt or KV cache reuse or cached-token reporting.
- JIT loading settings and defaults (server-settings page failed).
- Auth token permission names; HTTP error body for non-streaming calls.
- Anthropic-compatible supported features and `anthropic-version` requirement.

## Structured output page (read 2026-12-12)

Source: https://lmstudio.ai/docs/developer/openai-compat/structured-output

- Endpoint: structured JSON output is offered "through the `/v1/chat/completions` endpoint when given a JSON schema". The page does not mention `/v1/responses` or the native `/api/v1/chat`.
- Request: `response_format` with `type: "json_schema"` and a `json_schema` object holding `name` and `schema`. The curl example also sets `strict` to the string `"true"`; the Python example omits `strict`. The format follows OpenAI's Structured Output API.
- `json_object` mode: not mentioned on the page.
- Output: the JSON arrives as a string in `choices[0].message.content` and must be parsed.
- Engines: GGUF models use llama.cpp grammar-based sampling; MLX models use Outlines.
- Caveat: "Not all models are capable of structured output, particularly LLMs below 7B parameters." The page says to check the model card.
- Not stated: streaming with structured output (the example uses `stream: false`), schema keyword limits, and what `strict` changes.

## Observed on a server (2026-12-14)

Seen with `scripts/smoke-lmstudio.ts` and `scripts/smoke-openai-compatible.ts` against one LM Studio server and two MLX reasoning models. These are observations of one installation, not statements of the documentation.

- Structured output on `/v1/chat/completions`: the JSON matched the schema but arrived in `choices[0].message.reasoning_content` with `content` empty, and in a stream as `delta.reasoning_content`. The same happened with the documentation's own example, with `strict` as a string, as a boolean and absent. The whole completion was counted as `completion_tokens_details.reasoning_tokens`.
- A schema with `uniqueItems` was refused: HTTP 400, `Unimplemented keys: ["uniqueItems"]`. `oneOf`, `anyOf`, `pattern`, string lengths and array sizes were accepted.
- `response_format` of type `json_object` was refused: HTTP 400, `'response_format.type' must be 'json_schema' or 'text'`.
- Native chat with `store: false` worked, whole and streamed. Native `stats` held `input_tokens`, `total_output_tokens`, `reasoning_output_tokens`, `tokens_per_second` and `time_to_first_token_seconds`, and no cached-token field. A long prompt sent twice reported the same input tokens both times.
- A streamed Chat Completions response ended with a usage chunk only when the request set `stream_options.include_usage`.
- `/v1/models` entries held `id`, `object` and `owned_by` only: no context length and no `supported_parameters`.
- The returned model name equalled the requested one on both APIs.
