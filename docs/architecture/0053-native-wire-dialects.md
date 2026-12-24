# ADR 0053: Native wire dialects per provider type

## Status

Accepted 2026-12-12. The adapter seam is built. The Anthropic provider type sends streamed and whole turns, with structured output and a cache breakpoint (dialect revision 3); it is not tested against a live account. The OpenAI provider type sends streamed and whole turns through the Responses API with `store: false`, a strict JSON Schema in `text.format` for structured output and a prompt cache key per campaign. [Live account checks on 2026-12-15 and 2026-12-16](../review/provider-api-sources/openai.md#live-responses-observations-on-2026-12-15) cover selected native OpenAI models and operations. Streaming changed the bytes of a streamed OpenAI request, which now carries `stream: true`, without a new dialect revision: the OpenAI type reached main on 2026-12-13 and was in no deployed build, so no prepared job held the earlier bytes.

## Context

Text requests used two wire dialects: Chat Completions and LM Studio native. OpenAI and Anthropic were reachable only through OpenRouter or an OpenAI-compatible endpoint.

The published API documentation was read on 2026-12-12 and recorded in `docs/review/provider-api-sources/`. It shows that the compatible routes lose features:

- Anthropic's OpenAI-compatible layer does not support prompt caching, and Anthropic does not recommend it for production.
- OpenAI recommends the Responses API for new projects. The 12-hour cache retention exists only there.
- Anthropic's API version `2026-10-21` rejects `temperature`, `top_p` and `top_k` on every model, and current models reject assistant prefill.
- LM Studio offers schema-bound output only on Chat Completions, as `0050-lm-studio-structured-output.md` already assumes.

Each dialect also has its own stream grammar and terminal event, and counts cached tokens differently.

A request body is hashed and bound to validated drafts and checkpoints. `0052-stable-prefix-story-context.md` froze the context layout on each job so a change of bytes does not stop jobs already prepared.

## Decision

A provider type owns its wire dialects, and each new first-party type uses the vendor's native dialect:

| Provider type | Wire dialect |
| --- | --- |
| Anthropic | Messages |
| OpenAI | Responses, with `store: false` |
| OpenRouter, OpenAI-compatible, Manifest | Chat Completions |
| LM Studio | LM Studio native, and Chat Completions for schema-bound requests |

Further rules:

- An Anthropic profile has no sampling settings. Requests use the current API version and send no sampling parameters.
- Anthropic and OpenAI have one request shape for story turns and world authoring. They have no stateful variant.
- LM Studio story turns send `store: false`. World authoring stays stateful until it leaves the legacy path.
- Manifest remains a provider type and shares the Chat Completions adapter. The [Manifest gateway source notes](../review/provider-api-sources/manifest.md) record routing, fallback, error delivery and the limits of the published contract.
- Each adapter declares its capabilities: sampling, the token-limit field, structured-output modes, cache mode and how usage is counted.
- Each job records one dialect revision beside its context layout. Any change to the bytes of a dialect is a new revision. A job keeps the revision it was prepared with. The name avoids "wire version", which `0050-lm-studio-structured-output.md` uses for schema registries.
- Anthropic requests carry one cache breakpoint at the stable-prefix boundary, with a lifetime set on the profile and defaulting to one hour. OpenRouter requests carry a marker for models whose listing has a cache-write price. OpenAI requests carry a prompt cache key.
- Anthropic writes a cache entry only at the marked block and reads one only when the prompt up to that block is identical (`docs/review/provider-api-sources/anthropic.md`, section 5). The facts and the ledger of `0052-stable-prefix-story-context.md` grow on most turns, so a marker after them would write on every turn and read on none. The boundary is therefore the end of the part of that prefix which repeats on every turn: `authoritativeRules` and `worldCanon`, the first keys of `authoritative_context` in both layouts. The first user message is split there into two text blocks, the first carrying `cache_control`. A request whose input does not start with those keys marks the end of the system prompt. The lifetime is the profile setting `promptCacheLifetime`, `1h` or `5m`; absent means one hour. One hour is written as `"ttl": "1h"`, five minutes as no `ttl`, the provider default. A job freezes a five-minute choice when it is queued, as `context_options.promptCacheLifetime`, because a frozen Story route carries no profile configuration; absent means one hour. A frozen continuity reviewer route carries no profile configuration either, and its requests use one hour.
- An OpenRouter request carries a cache marker only for a model whose listing has a cache-write price (`pricing.input_cache_write` or `input_cache_write_1h` above zero), because such a model caches only when asked; a model that caches automatically gets none. The listing is read before the enqueue transaction, from the same model inventory that supplies advertised parameters, and the job freezes the model as `context_options.cacheMarkerModel`. The worker applies the marker only to requests for that exact model, so a reviewer on another model, a listing that changes later, or a retry cannot change a job's bytes. A preset, an unreadable listing or another provider type freezes nothing. The marker sits at the same boundary as the Anthropic breakpoint, as a `cache_control` text part, with no `ttl`, so the upstream default applies; some upstreams accept no other lifetime. A bound preset carries no marker. The session header and the response-cache headers are unchanged.
- The request timeout is an idle limit for streamed requests and a total limit for the others. For a streamed request, anything that arrives counts as activity, including keep-alive comments and LM Studio load progress. The route deadline and the capacity permit follow the same rule: for a streamed request they limit the wait before dispatch, not the response in flight, and the capacity lease is renewed while the response runs.
- Anthropic accepts a response contract in JSON Schema mode only, and only a version 2 contract. Its schema output rejects limits and open objects that the registered schemas use, so each schema has an Anthropic wire version (suffix `-anthropic-wire`) with its own hash: the rejected limits are left out and checked by Nexus after decoding, `oneOf` becomes `anyOf`, and an object with free keys becomes a list of key and value pairs with string values, which the adapter turns back into the object. Sending the registered schemas unchanged was rejected, because Anthropic answers them with an error. Encoding an open object as a JSON string was rejected, because a model escapes JSON inside a string less reliably.
- Anthropic and OpenAI profiles hold per-model prices, because neither model list returns them.
- Anthropic and OpenAI profiles accept a custom base URL. Only the first-party hosts are tested.
- OpenAI does not document which models reject `temperature` and `top_p`. An OpenAI request carries the profile's temperature only for model names of the GPT-3.5 and GPT-4 families (`gpt-3.5`, `gpt-4`, `gpt-4o`, `gpt-4.1`, `gpt-4.5`, `chatgpt-4o`, and fine-tunes of them), which came before the reasoning models; every other model gets none, and the editor hides the setting for it. Leaving the optional parameter out cannot fail a request; sending it to a model that rejects it can. `top_p` is never sent. The rule is in `modelAcceptsSampling` and can widen when OpenAI documents support.
- OpenAI revisions 1–5 use top-level `instructions`. Revision 6 starts `input` with a developer message. Recovery still appends a rejected draft in the assistant role and a user repair request.
- An OpenAI request of a campaign carries `prompt_cache_key`: a SHA-256 hash of a fixed label and the saved owner and campaign identities, so it is the same on every turn and after a restart and reveals neither. It is derived like the OpenRouter session key but with its own label, so the two providers see different values. The key is in the hashed body, so every serializer of a campaign request receives it. Requests without a campaign (world authoring, cast discovery, a profile's test request) carry none, as they carry no OpenRouter session. The key was added to every dialect revision without a new revision, because the OpenAI type was in no deployed build, so no prepared job held OpenAI bytes to preserve.

### Amendment 2026-12-15 · Strict schemas on compatible Chat routes

The [Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) places the schema in `response_format.json_schema`. Responses uses `text.format`. Both can use the same [strict subset](https://developers.openai.com/api/docs/guides/structured-outputs), including `anyOf`, local references and recursion. Each endpoint, provider type, model, configuration, operation and delivery mode needs its own evidence for the exact schema hash. A streaming Story profile needs the same version for the streamed turn and whole repairs.

OpenAI Story versions ending in `-openai-wire-v2` describe each Game Tracker update as an array of unique key/value pairs. Values can be strings, numbers, integers, booleans, null, arrays of values or a closed object containing a `pairs` array of the same pairs. This preserves empty arrays, empty objects and nested values without string coercion. The decoder rejects repeated keys, malformed pairs and values deeper than 64 levels. Both transports check the complete wire response and the reconstructed original schema before the operation parser runs. Trigger reasons retain string values. Continuity review uses `anyOf` on the wire and restores the original exclusivity and uniqueness checks locally.

The new Story version appends tracker encoding instructions that override the default object example while keeping the existing narration format. Frozen jobs retain their original schema, request bytes and dialect revision. A string-only OpenAI Story record cannot establish tracker fidelity for new work. The Anthropic wire form is unchanged.

### Dialect revisions

| Revision | Change |
| --- | --- |
| 1 | The bytes written before revisions were recorded. Unmarked historical jobs also use these bytes. |
| 2 | OpenRouter writes `max_completion_tokens` and no `stream_options.include_usage`; LM Studio native story turns send `store: false`. |
| 3 | An Anthropic Messages request carries one cache breakpoint at the end of the world's rules and canon, with the profile's lifetime. |
| 4 | An OpenRouter request to a model the job froze as having a cache-write price carries one cache marker at the same boundary. |
| 5 | Compatible Chat requests use the configured token field, instruction role, sampling, streamed usage and Legacy JSON format. Other providers keep revision 4 behavior. |
| 6 | Native OpenAI Responses places reusable instructions first and freezes supported reasoning effort. All other providers keep revision 5 behavior. |

### Native Responses layout and reasoning

The [OpenAI prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) explains why reusable instructions belong at the start of `input`. Revision 6 puts application instructions in a developer message. When `crossTurnInputPrefix` confirms the exact rules and canon bytes, a separate **user** message holds that prefix. The next user message contains the changing suffix. Concatenating their content restores the original input. Imported world material never gains developer authority.

For recognized native models that support explicit breaks, the request marks only that stable text block and uses explicit mode. This avoids writing the changing action to the cache. Older and unknown IDs, and requests without a stable split, retain implicit caching. Campaign keys stay opaque. Cache hits and savings require measured usage.

The [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) accepts model-specific reasoning options. An unset or unsupported effort sends no field. No summaries are requested.

All new Story text profiles share the native OpenAI starting budget of 40,960 estimated context tokens and up to 25,000 output tokens. The previous estimate of 32,768 left too little room for even an empty Story Memory turn with the strict schema. For a smaller context, the suggested output gives priority to 8,192–12,288 tokens of input and respects the profile minimum of 128 output tokens. The final serialized request still has to pass budget validation. Existing profiles keep their saved limits. Each adapter retains its own request format.

Migration `0164_openai_responses_settings` allows new native direct routes to freeze `openAiResponses` with dialect revision 6 and optional effort. Retain revision 1–5 serializers and drain newer jobs before rolling back the validator.

### Compatible Chat presets

An OpenAI-compatible Story profile can explicitly select Modern or Legacy. An absent preset retains Legacy bytes. Revision 5 freezes the resolved fields in the generation context and in direct-model route bases and derived plans. Migration `0163_compatible_chat_settings` accepts only the complete typed snapshot on model routes. It leaves historical rows and hashes intact. Direct calls with an explicit Chat preset and no revision use revision 5, even if new jobs later use another revision. Revisions 1 through 4 ignore profile changes to these fields.

Schema evidence includes the effective Chat settings. Legacy defaults keep the original identity. A changed wire needs matching probe records. The editor recommends settings for the server that the operator names. Model inventories supply no reliable software identifier, so Nexus never infers software from a model name, address or provider label. [ADR 0061](./0061-named-compatible-server.md) saves that name with the profile. See [compatible Chat settings](../installation/provider-configuration.md#compatible-chat-settings).

### Amendment 2026-12-16 · Verified named Manifest routes

[Decision #329](https://github.com/cmacnichol/infinite-quest-nexus/issues/329) permits **Require verified schema** only for a named Manifest `provider/model`. Automatic routing stays on Legacy JSON. A session key can encourage reuse but cannot guarantee an upstream. For campaign requests Nexus derives a separate, stable `x-session-key` from the owner and campaign under the Manifest domain label. Authoring, cast discovery and profile tests omit it.

The December 15 synthetic control put a random value only in the strict schema. Named oMLX, named OpenRouter GPT-4.1 nano and automatic routing all returned that value in whole and streamed answers. The real cast-discovery-v2 sample on the nano route returned HTTP 400 twice. The other routes passed with precise quotation instructions. One automatic sample missed punctuation, and repeated selection of the same model cannot establish a routing guarantee.

On December 16 the [Manifest smoke test](../installation/provider-configuration.md#verified-structured-output-for-manifest) passed 14 checks on the configured self-hosted gateway. The named oMLX route returned visible, locally valid answers for whole and streamed Story, choices, continuity review and both cast schemas. Its custom upstream identifier differed from the public alias. The repeated prefix reported cached tokens on both requests and no response charge. These observations qualify only the tested configuration. They do not establish a cache saving, verify Game, or install any records.

For [#385](https://github.com/cmacnichol/infinite-quest-nexus/issues/385), v2 evidence binds the requested name, gateway endpoint, route settings, operation, exact wire schema hash, delivery mode and expiry. Require a visible answer and a `manifestUpstreamHash` equal to the SHA-256 of the stable JSON object `{ provider, model }` from the validated `X-Manifest-Provider` and `X-Manifest-Model` headers. Keep the gateway's alias intact. New jobs require the full operation set, including whole Story for repair. Recheck evidence at dispatch and reject changed or missing serving identity and fallback before exposing content. Never silently relax Required. Existing frozen jobs retain their contract.

## Alternatives considered

- **OpenAI on Chat Completions.** It reuses the existing wire, but `max_tokens` is deprecated there and the long cache retention is not offered.
- **Anthropic on an older API version to retain temperature.** The documentation does not state that the older version still accepts it.
- **A separate flag per byte-level feature.** Flags multiply the combinations that the golden request test must pin.
- **A second, moving Anthropic breakpoint.** The context is rebuilt with retrieval on each turn, so the tail may not repeat. It can be added after measurement.
- **The Anthropic breakpoint after the ledger.** It is the end of the prefix `0052-stable-prefix-story-context.md` reorders, but the ledger grows on most turns, so each turn would pay for a cache write and read nothing.
- **A shipped price table.** It is wrong after each price change.

## Delivery settings and verification

For new work, the explicit `streaming` boolean wins over the historical `streamingSupport` alias. Both absent means whole delivery. Schema verification keeps the effective policy in the route hash because automatic and Required requests can use different schema versions. A missing policy hashes as Required. A cast preview selects the same delivery mode, dialect and campaign cache key as a new turn.

Existing jobs retain their frozen invocation keys and bytes. An unchanged profile may match its historical route hash when resuming a queued job. New work always uses the effective settings and needs matching verification records.

### Story provider identity

Queue admission, Story Memory and the worker share the same calculation for request settings. Manual prices affect cost accounting only. Direct compatible routes compare resolved Chat settings, so spelling out defaults preserves the execution revision. The worker and Cast preview also recognize the previous hash of the same unchanged profile. Discovery compares implicit and explicit Legacy defaults without rewriting the queued evidence.

New Story Memory jobs without a saved route store an opaque provider authority revision alongside the request fingerprint. The worker checks that revision before dispatch so a credential rotation cannot silently change the job. Historical snapshots without the field retain their original checks. An ordinary retry preserves the frozen response policy. After a response contract identity mismatch, the player must explicitly discard the job and submit a new turn.

Deploy the worker and API together, or update all workers first. Older workers reject the new `providerAuthorityRevision` field on Story Memory snapshots. Before rolling back workers, stop new submissions and let jobs carrying that field finish on the updated workers.

## Consequences

- A user who sets a temperature gets no effect on an Anthropic profile, so the setting is absent there.
- The stream reader needs a framer for named events and an interpreter per dialect before either new type can stream.
- Each new provider type needs a database migration for the provider type constraint.
- No test in the repository can prove that a live account accepts a request. Each new type ends with a manual check on a real account.
- Several OpenAI details are not stated in the documentation as read: which models reject sampling parameters, where usage arrives in a Responses stream, and the HTTP error body. They must be confirmed before that adapter is written.
- Retiring the legacy serializer is outside this decision. World authoring still depends on it.
