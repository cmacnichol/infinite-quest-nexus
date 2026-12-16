# Manifest LLM Gateway API for a text adapter

Read on 2026-12-16 for [#321](https://github.com/cmacnichol/infinite-quest-nexus/issues/321). These notes describe the published gateway contract. “Not stated” means the pages below leave the behavior unspecified. Live probes apply only to the routes and settings tested.

## Pages read

| # | Official Manifest page | Evidence |
| --- | --- | --- |
| 1 | [API](https://manifest.build/llm-gateway/docs/reference/api) | Inference, model inventory, streaming and errors |
| 2 | [Headers](https://manifest.build/llm-gateway/docs/reference/headers) | Session affinity and routing evidence |
| 3 | [LLM Gateway](https://manifest.build/llm-gateway/docs/llm-gateway) | Route precedence, fallback and limits |
| 4 | [Error codes](https://manifest.build/llm-gateway/docs/errors) | `M###` meanings and delivery |
| 5 | [M201](https://manifest.build/llm-gateway/docs/errors/M201), [M202](https://manifest.build/llm-gateway/docs/errors/M202), [M203](https://manifest.build/llm-gateway/docs/errors/M203), [M204](https://manifest.build/llm-gateway/docs/errors/M204) | Throttling, concurrency and Cloud billing |
| 6 | [M302](https://manifest.build/llm-gateway/docs/errors/M302) | Unavailable named model |
| 7 | [Autofix](https://manifest.build/llm-gateway/docs/autofix) | Request changes and disclosure to a hosted service |
| 8 | [Environment variables](https://manifest.build/llm-gateway/docs/reference/environment-variables) | Self-hosted defaults and controls |
| 9 | [Self-hosting with Docker](https://manifest.build/llm-gateway/docs/self-hosted) | Network, startup and persistence |
| 10 | [Observability](https://manifest.build/llm-gateway/docs/observability) | Request and attempt accounting |
| 11 | [Request logs](https://manifest.build/llm-gateway/docs/request-logs) | Recorded bodies and retention |
| 12 | [Data and telemetry](https://manifest.build/llm-gateway/docs/reference/telemetry) | Stored metadata and outgoing reports |
| 13 | [Site index](https://manifest.build/llms.txt) | API base URLs and routing summary |

## 1. Authentication and inference

Pages 1–3, 9 and 13 give the versioned bases `https://app.manifest.build/v1` on Cloud and `http://localhost:2099/v1` in the Docker example. Include `/v1` once. Authenticate every request with the harness key in `Authorization: Bearer mnfst_<key>`. Use `Content-Type: application/json` for JSON. The gateway holds the separate upstream credentials.

| Method and path | Stated behavior |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat Completions with `model` and a nonempty `messages` array. |
| `POST /v1/responses` | OpenAI Responses. Send the full conversation in `input` each time. The gateway cannot resolve `previous_response_id`. |
| `POST /v1/messages` | Anthropic Messages. The example includes `model`, `max_tokens` and `messages`. The gateway accepts `anthropic-version` and chooses the upstream version itself. |

Manifest translates messages, tools and results between Wire dialects, sets the upstream `model`, converts token limits between `max_tokens` and `max_completion_tokens`, and merges saved model settings on each attempt. Only OpenAI and OpenRouter receive `stream_options`, `reasoning_effort`, `modalities`, `audio` and `prediction`. Other routes silently drop these fields (page 1).

## 2. Inventory and route selection

`GET /v1/models` lists models available to the authenticated harness in `data`, with synthetic `auto` first. Keep concrete `id` values intact, including any `-subscription` suffix. The example also includes `object`, `created` and `owned_by`. Request both optional metadata groups with `?capabilities=true&cost=true`. Neither group appears on `auto` (page 1).

| Query | Stated fields and interpretation |
| --- | --- |
| `capabilities=true` | Optional `capabilities.input_modalities`, `output_modalities`, `features` (known values `stream`, `tools`) and provider-published `supported_endpoints`. Missing fields or a missing object mean unknown support. |
| `cost=true` | `cost.input` and `cost.output` are USD per million tokens. Zero means no per-token charge. Unknown prices are absent individually. Two unknown prices omit the object. |

Pages 2, 3 and 6 describe the following order across all three inference endpoints.

1. A matching custom tier header selects its model and fallback chain even if the body specifies a concrete model. The operator chooses the key and value. Keys allow lowercase letters, digits and hyphens. Reserved names include `authorization`, `cookie` and `x-api-key`.
2. A concrete ID goes directly to the provider without tier fallback. An unavailable route yields `M302`. Page 7 adds a qualification for an unlisted model with an unambiguous provider and credentials. Manifest can try that provider and repair a renamed model on rejection.
3. With `auto`, the default tier handles the request when no custom header matches.

The optional string `x-session-key` groups requests and can preserve upstream affinity for prompt caching where supported. It guarantees neither a fixed route nor a cache hit (page 2).

## 3. Response evidence

Pages 1–3 describe case-insensitive routing headers. Requests rejected before routing can lack all of them. Treat every field as optional on failures.

| Header | Stated meaning |
| --- | --- |
| `X-Manifest-Tier` | `direct` for a named route, `standard` for a custom match and `simple` for a gateway answer. The example also shows `default`. The dashboard holds the custom tier name. |
| `X-Manifest-Model`, `X-Manifest-Provider` | Model and provider that served the response. Both read `manifest` when the gateway answers itself. |
| `X-Manifest-Reason` | Routing reason. Examples include `header-match`, `direct` and `default`. The list is open. |
| `X-Manifest-Output-Modality`, `X-Manifest-Response-Mode` | Output kind and delivery mode. Examples include `text` and `buffered`. |
| `X-Manifest-Fallback-From`, `X-Manifest-Fallback-Index` | On fallback success, the original primary and the zero-based position of the successful backup. |
| `X-Manifest-Fallback-Exhausted` | `true` when all attempts fail. The primary HTTP status survives. |

| Adapter question | Stated | Not stated |
| --- | --- | --- |
| Response `model` | The gateway rewrites the **request** model. The headers identify who served it (pages 1–2). | Presence or meaning of `model` in a whole response or stream chunk, including after fallback. |
| Response `usage` | The dashboard records token counts. Forwarding `stream_options` depends on the upstream (pages 1, 10, 12). | A guaranteed usage object, token or cache field names, or which streamed event carries counts. |
| Response cost | Inventory prices and dashboard costs have separate meanings. A failed attempt can consume tokens. Local and unknown custom providers may display zero (pages 1, 10). | A charge field, currency or aggregation rule in the inference response. |
| Terminal stream marker | `stream: true` requests SSE. Chat uses `data:` chunks, Messages uses Anthropic events (page 1). | A required `[DONE]`, terminal event name, finish marker or Responses stream grammar. |
| `response_format` passthrough | The gateway may translate or repair requests (pages 1, 7). | Preservation of JSON mode, strict JSON Schema or any specific schema keyword across providers. |
| `cache_control` passthrough | Session affinity can help caching (page 2). | Preservation of caller-supplied breakpoints, scope or TTL. |

For Nexus, verify schema behavior per concrete route, operation and delivery mode under [0053-native-wire-dialects.md](../../architecture/0053-native-wire-dialects.md). Keep dashboard estimates separate from recorded charges. See the pricing rules in [0011-provider-reported-campaign-costs.md](../../architecture/0011-provider-reported-campaign-costs.md).

## 4. Retries, streaming and Autofix

- A tier can try up to five backups in order after an upstream HTTP status of 400 or higher. If the primary disappears from inventory, the tier can also try its backups. With no usable model it returns `M101`. The default `PROVIDER_TIMEOUT_MS` of 180000 yields a synthetic 504 on timeout. Leave room in the client timeout for subsequent attempts (pages 3, 8).
- Before the first streamed chunk, the gateway can switch models. `STREAM_WARMUP_MS` defaults to 15000. A failure midstream closes the connection. A disconnect alone cannot establish successful completion (pages 1, 8).
- Before fallback, Autofix can send a failed request and the provider error to Manifest’s hosted repair service and retry a patched request once. This applies to whole requests and streams before any bytes reach the client. Defaults are `AUTOFIX_REPAIRABLE_STATUSES=400,404,422` and `AUTOFIX_TIMEOUT_MS=10000`. Authentication failures, 429 and 5xx bypass repair (pages 7–8).
- New harnesses offer Autofix enabled by default, including on self-hosted installs. Failed message content can leave the installation. Manifest says it excludes credential headers and scrubs the provider error. `AUTOFIX_REPORT_ALL_4XX` enables additional diagnostics for eligible failures and defaults to false. Disable Autofix per harness or set `AUTOFIX_GLOBAL_ENABLED=false` to stop all repair service calls, including the startup health check (pages 7–8).

## 5. Error delivery and limits

Pages 1 and 4 distinguish SDK and tool errors with `error.message`, `error.type` and a string `error.code` from chat and streaming errors that can arrive as HTTP 200 assistant content. Look for a leading marker such as `[🦚 Manifest M005]` in the message. The corresponding JSON code can be `manifest_auth`. Check the assembled prefix across stream chunks before treating text as an answer. The pages leave the client classification algorithm unspecified.

| Code | Cause and delivery (pages 1, 3–6, 8) |
| --- | --- |
| `M001`–`M005` | Missing header, empty bearer token, invalid prefix, expired key or unknown key, respectively. SDKs and tools receive 401. |
| `M100`, `M101`, `M102` | Missing upstream key, no routable model, or unusable subscription credentials. |
| `M200` | A harness cost or token limit blocked dispatch. All clients get an HTTP 200 assistant message. |
| `M201` | HTTP 429 above 200 requests per minute. Pages 1 and 8 say per workspace. Pages 4 and 5 say per user. Self-hosted control `MANIFEST_RATE_MAX_REQUESTS`. |
| `M202` | HTTP 429 above 500 requests per minute per IP. Self-hosted control `MANIFEST_IP_RATE_MAX_REQUESTS`. |
| `M203` | HTTP 429 above ten concurrent requests per workspace. A stream holds its slot until it ends. Self-hosted control `MANIFEST_CONCURRENCY_MAX`. |
| `M204` | Cloud plan restriction. SDKs and tools receive 402 with `error.code` set to `PLAN_LIMIT_REQUESTS`. |
| `M300`, `M301` | Missing or empty `messages` gives 400. Older installs may return `M301` for a retired 1,000-message cap. |
| `M302` | Requested model unavailable to this harness. All clients get an HTTP 200 assistant message. Refresh inventory with the same key. |
| `M303` | Cloud cannot reach a local provider. SDKs and tools receive 400. |
| `M500` | Gateway failure, HTTP 500. |

The three gateway throttles apply per replica and are fixed on Cloud. Back off on 429. The pages give no `Retry-After` guarantee. Providers can independently return 402 or 429. On fallback exhaustion, page 2 names `fallback_exhausted` as the error code. Pages 1 and 3 say the gateway preserves an upstream code if present and uses `fallback_exhausted` otherwise. Check the exhaustion header independently.

## 6. Self-hosting and data retention

Pages 8–12 describe three independent controls for data handling.

- **Request logs.** Manifest always stores metadata including routing, tokens, cost, latency and sanitized errors. New harnesses also record full unredacted bodies. Each fallback or Autofix attempt has its own translated request and JSON response or raw SSE. Disable logs per harness or set `REQUEST_RECORDING_STORAGE=disabled` on a self-hosted instance. The default retention is 365 days for self-hosting and active Cloud Pro, dropping to seven days on Cloud cancellation or failed payment. Self-hosted operators can set `REQUEST_RECORDING_RETENTION_DAYS`.
- **Telemetry.** Self-hosted production installs send aggregate counts, costs, version and a persistent install ID after about a minute and then daily. Manifest excludes prompts, keys and model names from this report. Set `MANIFEST_TELEMETRY_DISABLED=1` before initial startup to prevent it, or configure `TELEMETRY_ENDPOINT` for a separate collector.
- **Autofix.** Review its own toggle in section 4 before sending private content. Disabling logs or telemetry alone leaves repair settings unchanged.

The Docker bundle binds `HOST_BIND_ADDRESS` to loopback and uses `PORT=2099`. Match `BETTER_AUTH_URL` to the dashboard origin. The gateway requires `DATABASE_URL` and `BETTER_AUTH_SECRET` and recommends a separate `MANIFEST_ENCRYPTION_KEY` before first boot. PostgreSQL stores metadata and credentials. Recordings use a separate volume or S3-compatible storage. A storage failure can leave attempts without bodies while inference continues (pages 8–9, 11).
