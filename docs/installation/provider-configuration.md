# Choose and connect providers

Open **Settings → Providers** to manage the current user's provider profiles. Personal reading, theme, and device preferences stay under **Profile → User Profile**. Installation unlock grants no authority over another user's providers or credentials.

| Provider type | Common role | Notes |
| --- | --- | --- |
| LM Studio native | Story text | Loaded-instance discovery and native chat support |
| OpenRouter | Story text or illustrations | Uses role-specific APIs and credentials |
| Sogni AI | Illustrations | Dedicated asynchronous image adapter; hosted API defaults to `https://api.sogni.ai` |
| [Manifest](../nexus-guide/providers/text.md#manifest) | Story text | Cloud or self-hosted gateway with automatic routing or a named model |
| OpenAI | Story text | Responses API with a [project-scoped key](#openai-project-keys) |
| OpenAI-compatible | Text, embeddings, or images | Capability depends on the selected endpoint |

Nexus records response costs from OpenRouter, OpenAI-compatible endpoints and Manifest when available. For Anthropic and OpenAI, enter [model prices](../nexus-guide/providers/text.md#model-prices) on the profile. LM Studio has no cost.

The Manifest model picker shows listed input and output prices in USD per million tokens. When the gateway omits the charge, Nexus uses the serving model's exact listing and reported token counts. A missing price or missing usage leaves the cost unknown. This can happen with a custom route or a streamed response. See the [model picker](../review/assets/manifest-pricing/inventory.png) and [Story recovery details](../review/assets/manifest-pricing/usage-missing.png).

Create separate profiles for **Story text**, **Chronicle embeddings**, and
**Illustrations**. An [**Auxiliary model**](../nexus-guide/providers/auxiliary.md)
is optional. It takes the same provider types and settings as Story text, and
its schema verification works in the same way. The Turn intent classification role is retired; new Story
Direction jobs do not use a classifier. Never reuse an endpoint or key across
roles merely because the provider brand is the same.

New [Story text profiles](../nexus-guide/providers/text.md) suggest up to 25,000 output tokens and use a 40,960-token context estimate until a model or operator supplies the context window. Check both limits against the model before saving. Existing profiles keep their settings.

## OpenAI project keys

Native **OpenAI** profiles support **project-scoped API keys only**. Legacy user keys and multi-organization routing are unsupported. Nexus uses [bearer authentication](https://developers.openai.com/api/reference/overview#authentication) without `OpenAI-Organization` or `OpenAI-Project` overrides and offers no custom header controls.

1. In the intended OpenAI organization, [select the project and create a key](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform) under **API Keys**. Check the project's model access, limits and billing. [OpenAI permissions](https://developers.openai.com/api/docs/guides/rbac) distinguish listing models from making requests to `/v1/responses`. A successful listing alone cannot confirm generation access.
2. In the [OpenAI Story text profile](../nexus-guide/providers/text.md#openai), confirm the **Base URL** before entering the key. Use `https://api.openai.com/v1` for direct access. Model discovery and generation send the profile's key only to the configured origin. A custom gateway receives that key. Keep credentials separate for other providers, embeddings and illustrations.
3. Use the same key, endpoint and model for the [native smoke test and schema verification](#verified-structured-output-for-openai) as for execution. The smoke command reads its own environment and cannot compare its key with the encrypted profile key.

Verification records identify the route and schema. They contain no key or project identity. After a key, project or permissions change, use **Refresh endpoint** and repeat verification under the new scope before relying on those records. If listing is restricted, follow the [direct model checks](#operator-verification-records).

## OpenAI and compatible gateway URLs

Use an HTTP or HTTPS base URL with the gateway's path prefix, for example
`https://gateway.example/team` or `https://gateway.example/team/v1/`. Nexus
appends the version once, so model discovery, Chat, Responses and verification
use the same root. The native OpenAI smoke command requires HTTPS. A different
prefix or host requires separate verification. Existing evidence for the exact
saved URL remains valid until it expires.

Keep credentials in the API key field. Queries, fragments and URL credentials
are unsupported in a base URL. Nexus withholds unsafe historical URLs in
Settings and blocks their use. Edit the profile, enter a clean URL and re-enter
its key if credentialed. Rotate any credential previously embedded in the URL.
Refresh the models and rerun the appropriate smoke command before use. Repair
invalid profiles at the source before exporting a System Archive.

## Compatible Chat settings

For **OpenAI-compatible → Story text**, new profiles start with **Modern** and **Legacy JSON**. Existing profiles without a Chat preset keep their original request and response settings. Native OpenAI, native LM Studio, OpenRouter, Manifest, image and embedding routes keep their own behavior.

| Request preset | Token limit | Instruction role | Temperature | Usage when streaming |
| --- | --- | --- | --- | --- |
| Modern | `max_completion_tokens` | `developer` | Omitted | Off |
| Legacy | `max_tokens` | `system` | Configured value | On |

**Server software** says which server the profile talks to, and is saved with it. Use **Other or unknown** when unsure. **Apply recommended settings** fills in these fields for the chosen server:

| Server software | Request preset | Usage when streaming | Structured output |
| --- | --- | --- | --- |
| Other or unknown | Modern | Off | Legacy JSON |
| oMLX | Modern | On | Use schema when verified |
| LM Studio (compatible) | Modern | On | Legacy JSON, with **Request JSON object for Legacy JSON** off |

A new profile gets these settings as soon as you choose a server. On an existing profile, choosing a server changes nothing else until you press the button. The server name and model name alone cannot establish support. Check each deployment and model before requiring schemas. These settings never turn on Story streaming by themselves.

If the model list says that the server is oMLX, the editor suggests it. Nexus never sets it by itself, because a gateway can pass on the list of another server. In the API the setting is `configuration.compatibleServer` with the value `omlx` or `lmstudio`. Naming LM Studio changes no request for text, and existing schema records stay valid. Nexus then also reads the [context sizes](#context-limits) from LM Studio's own model list. For a profile that names oMLX:

- **A story turn with Use schema when verified asks for plain JSON.** oMLX cannot write quotation marks or line breaks in a text with a maximum length, and the older (v1) schemas limit all their texts. Nexus neither sends them to oMLX nor accepts records for them.
- **The other (v2) schemas still have that limit.** With **Require verified schema**, dialogue can lose its quotation marks, and Nexus has to guess the paragraphs. For stories, choose **Use schema when verified** or **Legacy JSON**.
- **Records have to be made again.** The setting is part of the evidence. Records from before do not count.

Let queued turns finish before you change **Server software**. They were prepared for the old configuration.

Before you go back to an older version of Nexus, set **Server software** to **Other or unknown** and save. Older versions drop the setting and refuse a System Archive that contains it. See [ADR 0061](../architecture/0061-named-compatible-server.md).

**A server that ignores the schema.** oMLX enforces a schema only with its optional `grammar` package. Without it, it answers anyway and sends a `Warning` header. Nexus reads that header on every OpenAI-compatible profile. A check then gives no record. With **Require verified schema** the turn stops before any text appears, and the message says that the server did not enforce the schema. With the other policies the answer is used if it passes the ordinary checks. The log has `provider_schema_not_enforced` in each case.

**Override Chat fields** changes individual fields. Turn off **Request JSON object for Legacy JSON** for servers that need a prompt-only JSON request. Changing these fields can invalidate schema verification. For the API, use `configuration.chatCompletions` with a required `preset` of `modern` or `legacy`. Optional overrides are `tokenLimitField`, `instructionRole`, and the booleans `sampling`, `streamUsageOption` and `jsonObject`.

Request overrides are saved through the API only, as `configuration.textExecutionOverrides` on a text profile: `parameters`, such as `temperature`, `max_tokens` and `top_p`, and `conservativeContextWindowTokens`. They count while native text execution is on. A prepared route uses all of them. Plain JSON uses the output limit, the temperature and the context window, in turns and in the work outside turns, but not yet for picture prompts; it does not send the other sampling parameters. An override never raises a limit of the profile, and the **Modern** preset sends a temperature only with `sampling` on.

Apply migration `0163_compatible_chat_settings` before enabling these profiles. Drain revision 5 jobs before rolling back the worker. Retain the migration while saved plans contain Chat settings.

## Context limits

When a profile allows more context than its model holds, a request can fail or the model can miss part of the prompt. Nexus compares three sizes:

| Size | Where it comes from |
| --- | --- |
| Configured | **Context window** in the profile |
| Maximum | What the model supports, from the model list |
| Loaded | What the running instance was loaded with, from the model list. It can be lower than the maximum |

The lower of the last two is the limit. After **Check model inventory** on the Story text card, or **Refresh models** in the editor, a warning names a context window that is too large, or a maximum output that leaves no room for the prompt. The button in the warning fills in values that fit. Nothing is stored until you save the profile.

For LM Studio through an **OpenAI-compatible** profile, choose **LM Studio (compatible)** under **Server software** and refresh the models. Its compatible model list has no sizes, so Nexus also reads `/api/v1/models` on the same server with the same key. Nexus does not ask other servers for that list.

If a server reports no size, Nexus claims nothing. Enter **Context window** yourself. When you load a model with another size in LM Studio, Nexus uses the new one after a minute at most, and at once after a refresh. See [ADR 0062](../architecture/0062-reported-context-limits.md).

## Structured output policy for Story text

The **Structured output** control appears on Story text and Auxiliary profiles. It changes
the policy for new jobs; it never changes an accepted turn or rewrites a pending
job's frozen response selection.

Every new Story text and Auxiliary profile starts with **Legacy JSON**, so it can play
its first turn without further setup. That holds for all provider types, in the editor
and through the API, with native text execution on or off. An OpenRouter preset brings
its own schema and does not use this setting. If you change only the model, the saved
policy stays. If you go from a preset to a model, the profile starts with
**Legacy JSON** again.

| Policy | What a new job does |
| --- | --- |
| Legacy JSON | Asks for plain JSON in the prompt, and Nexus checks the answer. Needs no verification. |
| Use schema when verified | Uses a schema only when the server has current verification for the selected model and operation; otherwise it chooses the compatible JSON path before dispatch. |
| Require verified schema | Refuses a new turn before it is queued unless the server has current verification for the selected model and every operation of the turn. |

An older profile can have no saved policy, and saving it without a change keeps it that
way. While `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION` is `false`, such an LM Studio,
OpenRouter or OpenAI-compatible profile uses plain JSON. With `true`, it requires a
schema. OpenAI and Anthropic profiles without a saved policy always require one.

The policy also applies to the work outside turns: worlds and characters, cast
suggestions, **Organize with AI**, **Flesh out**, scene character suggestions, stories
imported as worlds and picture prompts. **Legacy JSON** always sends plain JSON there.
**Use schema when verified** sends plain JSON if one of the operations that the task
needs has no current verification. **Require verified schema** stops the task before
anything is sent, and the page names this setting. **Flesh out** and scene character
suggestions also log the reason `schema_not_verified`. A Manifest profile without a
saved policy counts as **Legacy JSON**.

A queued world, character or story import stops as **recoverable**, and its proposal
shows the message beside **Retry**. Change the setting or verify the model first, then
choose **Retry**: the proposal goes on with the new setting. A step can be retried
three times, and a retry without a change counts too.

Pictures show no message with **Require verified schema**. A picture is still made: if no
Auxiliary model writes the prompt, the passage itself is the prompt. The log then has
`illustration_text_route_unavailable` with the reason `schema_not_verified`. A picture
prompt keeps the choice that it was queued with, and all pictures of one turn have the
same choice. A new setting counts from the next turn on, and when you make the pictures
of a turn again.

The provider editor shows a server-owned advisory summary for the selected model:
**verified**, **advertised**, **unsupported**, or **unknown**. An advertised
model is not verified. Verification expires, and missing, stale, or failed
metadata is treated as unknown. The editor shows only operation coverage and
timestamps; it does not expose schemas, endpoint routing, credentials, or
operator records.

Some adapters cannot use the full schema because Story tracker objects allow
open-ended values. Nexus reports that limitation as unsupported rather than
altering tracker data. Configure a compatible profile or retain Legacy JSON.

Profile-policy edits apply to future jobs. Because the profile configuration is
part of the compatibility fingerprint, a pending job can require its prior
compatible configuration to resume; discard and explicitly re-enqueue it when
appropriate. Do not assume that a policy toggle guarantees a pending job will
continue.

## Continuity reviewer execution policy

The optional `continuityReviewExecutionPolicy` belongs in the safe
configuration of a **Story text** provider profile. It selects the reviewer
route while retaining that profile's endpoint and credentials; it never stores
credentials and cannot use an illustration or embedding profile. Omitting the
property, setting it to `null`, or removing it disables this rollout for newly
queued jobs and records an explicit disabled snapshot. Existing jobs keep their
already frozen route.

Configure a primary reviewer first and leave automatic fallback off during the
initial rollout:

```json
{
  "continuityReviewExecutionPolicy": {
    "version": 1,
    "primary": {
      "selection": { "kind": "openrouter_preset", "slug": "continuity-reviewer" },
      "overrides": { "parameters": { "temperature": 0 } }
    },
    "maximumAutomaticFallbacks": 0
  }
}
```

`primary.selection` and optional `fallback.selection` use the same Model or
OpenRouter Preset selection shape as the text profile. A fallback requires
`maximumAutomaticFallbacks: 1`; otherwise it is retained as frozen policy data
but is not automatically dispatched. The default is opt-in with
`maximumAutomaticFallbacks: 0`. Each queued job freezes complete primary and
fallback route bases, response-contract bundles, effective limits, and the
reviewer snapshot hash. Later profile changes, including removal or `null`, do
not change a frozen job. Remote preset requests retain their `@preset/<slug>`
identity and use the text profile's server-side credential authority.

### Operator verification records

For new turns with **Require verified schema** and native execution admission enabled, the writer needs a whole Story response for recovery. Streaming profiles also need a streamed Story response with the same schema hash. Storyteller needs `choices` for choice repair. Game needs `rpg_assessment`, `event_trigger_before`, `event_trigger_after`, `scene_coverage` and `event_coverage`. With continuity review enabled, verify `continuity_review` for the reviewer, which defaults to the writer. Jobs already in the queue keep their original set of operations.

A successful model list is cached for 24 hours per process. **Refresh endpoint**
requests fresh discovery. A valid empty inventory is different from an HTML
login form, malformed JSON or an unrecognized reply. These invalid responses
fail discovery and are never cached as healthy inventories.

[OpenAI checks model-read access separately](https://developers.openai.com/api/docs/guides/rbac/).
If a direct OpenAI or OpenAI-compatible text profile receives HTTP 403 or 404
when listing models, Settings reports the listing restriction. Enter the exact
model ID and set conservative context and output limits. New turns can use
those limits without a listing. **Require verified schema** still needs current
probe records for the same route, model, operation, schema and delivery mode.
An explicit negative capability still takes precedence. Invalid credentials,
blocked destinations and malformed lists stop preparation. Presets and
OpenRouter retain their own discovery requirements.

The compatible smoke command reports an unavailable list as a failed check and
still runs the direct requests. Review each step and any resulting records
before installation. Saving an edited form cannot verify schema support.

Runtime roles load an operator-reviewed JSON array from the optional
`TEXT_SCHEMA_VERIFICATION_FILE` environment setting at startup. With no setting,
there are no verified routes. Mount the same reviewed, read-only file into every
API and worker role and restart those roles to reload it; compare their registry
digests before enabling Required. A malformed configured file fails startup
with a safe configuration error. The file is limited to 1 MiB and 1,000 records.

Records bind the concrete model, hashed endpoint and routing configuration,
operation, schema hash, adapter protocol and streaming mode. They carry canonical
UTC verification/expiry timestamps and expire within at most 30 days. OpenRouter
records pin provider routing slugs; Story additionally requires evidence that
native arbitrary nested tracker objects survive unchanged. Advertisements and
mutable preset aliases cannot supply this proof. The planned compatibility
probe produces proposed records for review; it never installs them automatically.
Keep API credentials in their existing secret configuration, outside this file.

For outcome comparisons and the existing repair workflow, see
[Turn validation reporting](../runbooks/turn-validation.md) and
[Generation validation and recovery](../runbooks/deployment.md).
## Structured response evidence limit

For new Story text requests using `auto` or `required` structured responses,
the fully serialized request body must be no more than 1,000,000 UTF-16
characters. An oversized body is rejected before the worker reserves an
invocation or calls the provider, so reduce included context or shorten the
input before retrying. This evidence limit preserves the exact request body
for recoverable provider failures; it does not change the provider context-token
limit. Historical legacy requests keep their existing request path and are
unaffected.

## Chronicle embedding capabilities

The Chronicle embedding worker starts with the provider's runtime descriptor and applies only reviewed, bounded non-secret overrides. Campaign document/query prefixes may override model-aware defaults, but credentials stay inside the embedding-provider boundary and are never projected into retrieval configuration or telemetry.

| Safe override | Allowed value and default |
| --- | --- |
| `embeddingMaxInputTokens` | Integer from 128 through 1,000,000. Default: half the configured context window, capped at 8,192. |
| `embeddingMaxBatchItems` | Integer from 1 through 128. Default: 1 when batch support is unknown. |
| `embeddingMaxBatchTokens` | Integer from 128 through 4,000,000. Default: the effective maximum input tokens. |
| `embeddingDimensions` | Integer from 1 through 16,000. Otherwise dimensions are learned from the first complete batch and pinned for compatibility. |
| `embeddingMaxRetries` | Integer from 0 through 5. Default: 2. |

Invalid or out-of-range overrides are ignored by the safe capability projection. Provider request timeout continues to use the existing provider-profile timeout; it is not a Chronicle capability override. Changing provider, model, dimensions, prefix protocol, or other fingerprinted capability makes old chunk vectors incompatible and requires a derived rebuild. Production falls open to legacy retrieval until the new index is complete.

Disabling or deleting an embedding profile does not affect the story-text or illustration credentials and must not stop story generation. Reassign the campaign to a valid Chronicle embedding profile and rebuild. Do not delete legacy embeddings or vectors as part of provider rotation; retain them for config-only rollback until a separate cleanup is approved.

For Docker Desktop host services, `host.docker.internal` is commonly available. Linux Engine and Swarm installations need a stable address resolvable and reachable from the container or every worker node.

### Verified structured output for LM Studio

Use a text profile of type **LM Studio** and select a concrete model. In **Advanced model and provider settings**, **Require verified schema** checks the current Nexus schema for each required operation and delivery mode. Nexus sends admitted schemas to LM Studio through `/v1/chat/completions`. **Use schema when verified** uses native chat for operations without verification. **Legacy JSON** uses native chat throughout.

Probe a disposable synthetic prompt for each Nexus schema with the same endpoint URL that is saved in the profile. Run the command where that URL resolves to the intended LM Studio server.

```sh
pnpm exec tsx scripts/probe-lmstudio-structured-output.ts http://host.docker.internal:1234 MODEL_ID > lmstudio-schema-verification.json
```

Pass operation names after the model to limit the probe. The default probes the full operation catalog, including streamed and non-streamed story. Set `LM_STUDIO_API_KEY` if the endpoint requires it. The probe defaults to a streaming profile with Required policy. Set `LM_STUDIO_STREAMING=false` for a profile with streaming disabled or `LM_STUDIO_SCHEMA_POLICY=auto` for the automatic policy. Review the results printed to stderr and the records written to stdout. Only passing tuples produce records. Point `TEXT_SCHEMA_VERIFICATION_FILE` at the reviewed registry in the runtime environment and restart the affected runtime roles. Re-probe after a model or endpoint change and before evidence expires.

With native text execution admission enabled, the probe uses separately versioned LM Studio grammars for Nexus strings whose nonblank regex the local server cannot compile. Nexus still checks the original string constraint on the returned JSON. For deployments using the v1 Required path, set `LM_STUDIO_INCLUDE_LEGACY_SCHEMA=true` to also probe the historical wire schema. That schema can produce LM Studio's nonblank regex warning.

The LM Studio form of a schema also leaves out `uniqueItems`, which LM Studio's MLX engine refuses ("Unimplemented keys"). Nexus checks uniqueness itself on the returned JSON. Only the continuity review schema uses the keyword.

Both LM Studio and OpenAI-compatible schema requests require visible assistant content. Reasoning alone fails verification, even when it contains valid JSON. Re-run the probe for older records without `visibleAnswer: true`. Never add the flag manually. To run without a verified schema, explicitly select **Legacy JSON** in the profile and save it. Required never switches automatically.

### Smoke tests for LM Studio and OpenAI-compatible servers

Two commands send real requests to a server you name and report what it accepted. Each lists the server's models, sends the request a story turn sends (whole and streamed), the request world authoring sends, one long prompt twice, and then one schema-bound request for each operation.

```sh
pnpm exec tsx scripts/smoke-lmstudio.ts http://host.docker.internal:1234 MODEL_ID > lmstudio-schema-verification.json
pnpm exec tsx scripts/smoke-openai-compatible.ts http://host.docker.internal:1234/v1 MODEL_ID > compatible-schema-verification.json
```

The first tests a profile of type **LM Studio**; the second tests a profile of type **OpenAI-compatible** against any server that speaks Chat Completions, such as LM Studio's own compatible endpoint. Pass operation names after the model to limit the schema-bound requests, or `none` to send none. Set `LM_STUDIO_API_KEY` or `OPENAI_COMPATIBLE_API_KEY` if the server needs a key; it is never written to the output. Set `LM_STUDIO_STREAMING=false` or `OPENAI_COMPATIBLE_STREAMING=false` when the profile has streaming turned off, because a record binds that setting.

The compatible smoke command defaults to Modern. Set `OPENAI_COMPATIBLE_CHAT_SETTINGS` to the same JSON object as the saved Chat settings. Use `{"preset":"legacy"}` for an unchanged older profile, `{"preset":"modern","streamUsageOption":true}` for the recommended oMLX settings, or `{"preset":"modern","streamUsageOption":true,"jsonObject":false}` for the recommended LM Studio settings. Use matching settings when collecting evidence before switching from Legacy JSON to a schema policy. Set `OPENAI_COMPATIBLE_SERVER=omlx` if the profile names oMLX as its **Server software**. For **LM Studio (compatible)** you can set `lmstudio` or leave it unset, because the records are the same. The line for the model list reminds you if the list names oMLX and the variable does not.

Both smoke commands default to streaming enabled and **Required**. For **Use schema when verified**, set `LM_STUDIO_SCHEMA_POLICY=auto` or `OPENAI_COMPATIBLE_SCHEMA_POLICY=auto`. Automatic mode sends additional v1 schema requests for each selected story, choices and continuity review operation after its v2 checks pass. Keep both sets of passing records. Automatic story generation can use v1 while other operations use v2. With `OPENAI_COMPATIBLE_SERVER=omlx` no v1 request is sent and no v1 record is written.

Creating a text profile through the API without a policy saves Legacy JSON. For matching records, a missing policy on a stored profile still counts as Required. A saved `streaming` choice takes precedence over the older `streamingSupport` flag. If neither exists, delivery is non-streamed. Verification distinguishes both the effective policy and the streaming choice. Changing either requires matching evidence. Records made with explicit `streaming` and policy alone stay valid. Repeat verification for records made with missing settings or with the older flag, including previous OpenRouter probes that wrote both flags. Let queued jobs finish with their original registry before replacing `TEXT_SCHEMA_VERIFICATION_FILE` with the reviewed records and restarting affected services.

Progress is written to the error stream, one line for each check: `ok`, `FAIL` with the reason, or `skip` when the request was not sent. If the first story turn fails, nothing else is sent. When a server refuses one form of a schema and passes another, the line names both. The command exits with a failure unless every check passed. The repeated prompt reports the cached tokens the server states; a server that states none still passes. The output holds records only for operations whose required delivery modes passed with the same schema hash.

Both commands and the standalone LM Studio probe use the [same schema selection rules](../review/provider-api-sources/chat-schema-selection.md). Compatible servers try the registered form first, then an available LM Studio grammar or strict Chat form. LM Studio starts with its preferred grammar. A different encoding of the same version is tried only on an HTTP 400 or 422 with a specific schema rejection, such as `invalid_json_schema`, or when the server says that it did not enforce the schema. A generic rejection, refusal, invalid answer, cutoff or wrong model stops that operation. When a stream rejects a schema, the alternative must pass both whole and streamed requests. With streaming off, only whole schema answers are required.

For a repeatable check, run the relevant command with `story choices` after the model ID. Record the runtime version, model build, chat template, profile settings, operation, schema hash and delivery mode. Compare a second runtime or model family when available. Keep endpoint addresses, credentials, prompts and raw output private. Restart the affected roles after replacing the registry and confirm the profile reports the operation as verified.

Review the verification records and add them to the file named by `TEXT_SCHEMA_VERIFICATION_FILE`, as for the LM Studio probe. With native text execution admission enabled, a profile of the tested type with the same endpoint URL, model and streaming setting and the **Require verified schema** policy then sends each operation the schema form its record names, and the provider editor shows that operation as verified. OpenAI's model list names no parameters; `supported_parameters` is an OpenRouter field. A record is therefore enough for an OpenAI-compatible profile when the server's list states no parameters, as LM Studio's `/v1/models` does. When the list does state parameters and leaves out `response_format`, the profile is refused a schema whatever the records say. OpenRouter profiles are unchanged: their model list must advertise the parameters.

For the combined Docker Compose role, layer a local override onto the deployment's existing Compose files. Bind only the reviewed registry file, read-only.

```yaml
services:
  infinitequest-app:
    environment:
      TEXT_SCHEMA_VERIFICATION_FILE: /run/nexus/lmstudio-schema-verification.json
    volumes:
      - ./lmstudio-schema-verification.json:/run/nexus/lmstudio-schema-verification.json:ro
```

### Compare a small model with the story model

An **Auxiliary model** is a smaller, faster model that can take over short tasks from the story model. This command shows which tasks it does well enough, and how much time that saves. It sends the same made-up requests to both models, lets the application's own code check the answers, and prints a table. It reads and changes no campaign.

Through a running Nexus, with the ID of a text profile whose server offers both models:

```sh
pnpm compare:auxiliary --nexus-url http://localhost:8080 --profile PROFILE_ID --auxiliary-model SMALL_MODEL --story-model STORY_MODEL --output ../auxiliary-comparison.json
```

Straight to an OpenAI-compatible server. This way also measures the time to the first output:

```sh
pnpm compare:auxiliary --base-url http://localhost:1234/v1 --auxiliary-model SMALL_MODEL --story-model STORY_MODEL --output ../auxiliary-comparison.json
```

The second form reads the key from `OPENAI_COMPATIBLE_API_KEY` and the Chat settings from `OPENAI_COMPATIBLE_CHAT_SETTINGS`, like the smoke test above. Many servers state cached tokens only with `"streamUsageOption":true`.

| Option | Meaning | Default |
| --- | --- | --- |
| `--mode` | `idle`: one request at a time. `cache`: what the server reuses between three story turns, with nothing, the story model or the Auxiliary model at work in between. `busy`: small requests to the Auxiliary model while the story model writes. `all`: all three. | `idle` |
| `--runs` | How often each request is sent. Each run uses other names. Use three or more. | 3 |
| `--tasks` | Only these tasks, separated by commas. `--help` lists them. | all |
| `--timeout` | Seconds one request may take. | 600 |
| `--context-tokens` | Size of a full story context, at four characters a token. A server often counts more. | 20000 |
| `--output` | Writes the result as JSON after each task, so an interrupted run keeps what it has. | none |

With three runs, `idle` takes about 25 minutes when the story model writes 30 tokens a second, and about 45 minutes at 15. The world characters and the story turns take most of it. Use `--tasks` to measure in parts.

Do nothing else with the server during the run. A Nexus takes 10 provider requests a minute unless `API_RATE_LIMIT_PROVIDER_REQUESTS` says otherwise. The command waits when Nexus refuses a request, and does not count the wait. `busy` sends two requests at once, which is also the default limit of Nexus.

How to read the table:

| Column | Meaning |
| --- | --- |
| Valid | The application accepts the first answer. |
| Repair | The application would send a second request. The command does not send it, so the time is that of the first request alone. |
| Invalid | The application would refuse the answer and has no repair for it. The JSON file names the broken rules. |
| Failed | No answer came. The JSON file gives the kind of failure. |
| Correct | Answers that match the known answer. Only checks have one. |
| Wrongly passed | The check says yes where the known answer is no, for example a missing scene that counts as told. |
| Wrongly failed | The check says no where the known answer is yes. In a story this costs a needless rewrite. |
| As story | How often the Auxiliary model gives the same answer as the story model. |

Below the table:

- **A whole Storyteller turn** compares a turn written at once, as today, with a turn in two steps: the story model writes the text, then the Auxiliary model writes the choices, the suggestion and the picture prompt. **Text ready** is the time until the player could read. The parts of a split turn are added run by run, and **Runs** counts the runs in which each part and the turn written at once were valid. The requests for the second step, and those for separate story notes, belong to this comparison. Nexus never moves the notes.
- **Details** gives averages for each task. `wroteFollowUps` and `wroteMore` show how often the story model wrote parts that it was told to leave out, which costs the time that the split should save. `modifierAsExpected` shows how often the action assessment makes an easy action easier and a hard one harder.
- **Facts in the story notes** shows which facts of the turn the notes keep, lose or get wrong.
- **Event triggers after the story** shows whether the check finds the same events with a short context: the rules, the world, the story notes and the latest scene. An event that depends on something from long ago is still found if the notes have it. If only the old narration says it, the check needs the full context.
- **Three story turns in a row** shows how many tokens the server took from its cache. If the number falls when small requests run in between, those requests push the story out of the cache.
- **First reading** is a rule of thumb. Read the numbers before you decide.

Limits of the comparison:

- Character tracking normally requires a response schema. Here the schema is only part of the prompt, so the share of valid answers can be lower than with a server that enforces it. Two keys that an enforced schema always writes are added when they are missing, and counted as `missingKeys`. `waitingPeople` counts the people that the player would have to decide about, and `refusedPeople` those that Nexus would drop. The JSON output names the reason for each answer.
- A Nexus uses the temperature and the output limit of the profile, and starts the input with `user:`. The direct way uses the defaults of a new profile.
- The first story turn of a comparison reads the long context for the first time, and the turns after it reuse that. With fewer than three runs this favors the split turn. The length of the stories varies too: the same split was 11% faster in one batch of eight runs and 5% in the next. Take ten runs or more before you rely on a small difference.
- A server may reuse a prompt it has seen. A second comparison right after the first can look faster.

The result holds counts, times, the model names and the settings. It holds no address, no key and no text from a model. Keep it outside the repository.

### Anthropic prompt cache

::: warning Experimental, not implemented yet
Do not rely on Anthropic profiles. Nexus has code for Anthropic, but no request has been tried with a real Anthropic account. What this page says about Anthropic is how it is meant to work.
:::

A story request to an Anthropic profile marks the end of the world's rules and canon for Anthropic to cache, so the next turn of the campaign reads that part from the cache. **Prompt cache lifetime** in the profile's advanced settings is one hour by default, or five minutes. A one-hour cache costs more to write than a five-minute one and survives a longer pause between turns. Jobs queued by an earlier build send no marker. Usage records the tokens read from and written to the cache.

### Smoke test for OpenRouter

Supply the OpenRouter inference key through `OPENROUTER_API_KEY` in the process environment. Keep the key out of command arguments, files and shell history. A full run sends up to **27 billable requests** to `https://openrouter.ai/api/v1`, each capped at 2,048 completion tokens, plus a model listing. Check prices and account limits first. All prompts are synthetic.

```sh
pnpm exec tsx scripts/smoke-openrouter.ts MODEL ROUTE MARKER_MODEL AUTOMATIC_MODEL > openrouter-schema-verification.json
```

Use concrete OpenRouter model IDs in `vendor/model` form. Choose a primary `MODEL` that supports structured outputs and its provider routing slug for `ROUTE`. The command sends a whole turn and a streamed turn with the current Chat dialect (`max_completion_tokens`, no `stream_options`). If the first fails, it skips everything else.

For `MARKER_MODEL`, choose a model with a positive cache-write price in the model list. For `AUTOMATIC_MODEL`, choose a different model that caches automatically and has no positive cache-write price. The command checks these selections against the list and repeats a long prompt on each, marking the world canon only for the first model. Each repeat needs a reported cache read to pass. A miss can occur if the upstream changes or the prompt falls below the model's cache threshold.

The command pins schema checks to `ROUTE` and tests each operation, including Story in both delivery modes. Character tracking tests the strict policy by default. Set `OPENROUTER_CAST_POLICY=outfit_v3` to test the policy that new tracking jobs use, or `sentence_v2` for the one before it. A record requires the requested model, a matching provider slug (ignoring case), a completed answer and successful schema and application checks. A provider display name that differs from its routing slug cannot confirm the route.

Standard error shows `ok`, `FAIL` or `skip` for each check, along with reported usage, cache reads and writes and cost when available. Missing counts appear as `unreported`. The command exits nonzero if any check fails or is skipped. Standard output contains only passing verification records for a streaming-enabled **Require verified schema** profile. Review these before adding them to `TEXT_SCHEMA_VERIFICATION_FILE`. The command does not update the running registry.

### OpenRouter prompt cache markers

Some models on OpenRouter, such as Claude, cache a prompt only when the request marks it. Nexus reads the model listing when a turn is queued: a model whose listing has a cache-write price gets a marker at the end of the world's rules and canon, with the upstream's default lifetime. A model that caches automatically gets no marker, and neither does a preset. If the listing cannot be read, the turn is sent without a marker. Usage records the tokens read from and written to the cache.

### Choosing structured output for OpenAI and Anthropic

Open **Settings → Providers** and edit the story text profile. **Model Configuration** shows whether native V2 admission is enabled on the running server. New profiles start with **Legacy JSON** and need nothing more. If you choose **Require verified schema**, saving keeps that choice even while admission is disabled, the default for Compose.

- To use **Require verified schema**, set `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true` and mount the reviewed records as `TEXT_SCHEMA_VERIFICATION_FILE` using the Compose override above with your registry filename. Recreate the app container. The records must cover the provider, endpoint, model, streaming setting and every required operation and delivery mode. The sections below describe how to generate them.
- To run without verified schemas, open **Advanced model and provider settings → Structured output**, select **Legacy JSON** and save the profile.

If admission is disabled or verification is missing, Nexus rejects a new turn that requires a schema before it queues a job. It never switches to Legacy JSON automatically. Jobs already queued keep their original policy. These instructions apply to the native **OpenAI** and **Anthropic** provider types. **OpenAI-compatible** also supports version 1 contracts.

### Verified structured output for Anthropic

::: warning Experimental, not implemented yet
Do not rely on Anthropic profiles. Nexus has code for Anthropic, but no request has been tried with a real Anthropic account. What this page says about Anthropic is how it is meant to work.
:::

Use a text profile of type **Anthropic** and select a concrete model. Follow the [structured output setup](#choosing-structured-output-for-openai-and-anthropic) above.

Anthropic's schema output rejects a request whose schema has a string length limit, a pattern, a number range, an array size limit other than a minimum of 0 or 1, `oneOf`, or an object whose keys are not listed. Nexus therefore registers an Anthropic wire version of each schema, named with the suffix `-anthropic-wire`:

- The limits Anthropic rejects are left out. Nexus checks them itself on the returned JSON and rejects a response that breaks one.
- `oneOf` is sent as `anyOf`.
- An object with free keys, such as a tracker update, is sent as a list of `key` and `value` pairs with string values. Nexus turns the pairs back into the object before it uses the response. A value that is not a string cannot be returned this way.

A verification record for Anthropic has `"providerType": "anthropic"`, `"version": 2`, `"adapterProtocol": "text-schema-adapter-v2"`, an empty `providerRoutingSlugs` list and the schema hash of the Anthropic wire version. The profile editor shows that hash for each operation. There is no version 1 record for Anthropic.

The smoke test sends real requests to an Anthropic account and writes the records. It sends a plain turn, streamed and not streamed, and then one schema-bound request for each operation. Each request is billed to the account. Set the API key in the environment so that it is not stored in the shell history, and run:

```sh
pnpm exec tsx scripts/smoke-anthropic.ts MODEL_ID > anthropic-schema-verification.json
```

Pass operation names after the model to limit the run. Progress is written to the error stream, one line for each request with the stop reason and token counts, or with a sanitized failure reason and the HTTP status when available. The command exits with a failure if any request fails. The output file holds a record for each schema-bound request that completed and passed the checks Nexus applies. Set `ANTHROPIC_STREAMING=false` when the profile has streaming turned off, because a record binds that setting, and `ANTHROPIC_BASE_URL` for a custom base URL. Review the file before mounting it as `TEXT_SCHEMA_VERIFICATION_FILE`.

Nexus checks a schema before it sends the request. A schema that is not an Anthropic wire version, or that uses a feature Anthropic rejects, stops the request with a message that names the feature. If Anthropic itself rejects a schema, for example as too complex, the job reports an unsupported schema.

### Verified structured output for Manifest

Leave `auto` on **Legacy JSON**. To [require a verified schema](../review/assets/manifest-verified-routes/named-schema.png), select a named `provider/model` on the Manifest Story text profile. Check the gateway's routing rules first. The smoke test sends potentially billable synthetic requests to both that model and `auto`.

1. Supply the profile's gateway URL in `MANIFEST_BASE_URL` and its dedicated key in `MANIFEST_API_KEY` through the process environment. Set `MANIFEST_STREAMING` to match the profile (`true` by default). The default `MANIFEST_SCHEMA_POLICY` is `required`.
2. From the repository root, replace `PROVIDER/MODEL` with the discovery name and run the Storyteller checks below. Include [all operations needed by your mode and reviewer](#operator-verification-records). Omit the operation list to probe all registered operations.

```sh
pnpm exec tsx scripts/smoke-manifest.ts PROVIDER/MODEL story choices continuity_review
```

3. Review standard error for whole and streamed delivery, gateway headers, usage, reported charges, JSON controls, cached tokens and individual schema results. The first failed named turn stops the run. A nonzero exit indicates failed or unrun checks. Reported cache tokens alone cannot establish a saving. The probe skips price lookups.
4. Standard output contains a JSON array of successful operation records. Review it and merge the applicable records into `TEXT_SCHEMA_VERIFICATION_FILE` for both API and worker, preserving unrelated entries. The command never installs records. A small control, a model listing or a passing `cast_discovery` probe cannot qualify Story. The diagnostic `legacy` policy is limited to cast probes and does not enable Manifest as a character tracking provider.

Records expire after 30 days. Repeat verification when the gateway, model, upstream, delivery settings or schema changes. A streamed profile also needs whole Story evidence for recovery. Missing coverage blocks Required generation. A fallback or changed upstream stops the response before any text is shown. Review the gateway routing and verify again before retrying.

### Verified structured output for OpenAI

Use a text profile of type **OpenAI** and select a concrete model. Follow the [structured output setup](#choosing-structured-output-for-openai-and-anthropic) above. Nexus sends the schema in the request's `text.format` field with `strict: true`.

OpenAI's strict structured output keeps string lengths and patterns, number ranges and array sizes, but requires every object to list its keys and close them, and does not list `oneOf` or `uniqueItems` among the keywords it supports. Most schemas meet these rules and are sent as they are. Story uses `-openai-wire-v2` and the two event trigger checks use `-openai-wire`. Both Character tracking schemas and continuity review use `-openai-typed-v1` with explicit literal types. Verify the exact new hash before using any of these three forms. Include `cast_discovery` to probe both Character tracking schemas separately. Existing frozen bindings retain their original bytes.

For fine-tuned models (`ft:`), Nexus checks each operation for [unsupported constraints](https://developers.openai.com/api/docs/guides/structured-outputs) before dispatch. These include string lengths, `pattern`, `format`, `minimum`, `maximum`, `multipleOf`, `patternProperties`, `minItems` and `maxItems`. The probe names the affected operation and keyword. All currently registered OpenAI schemas use at least one of these constraints. For example, Story requires exactly four choices. If no registered version works, Nexus names the operation and keeps **Require verified schema** in force. It does not strip constraints. Any eligible version still needs independent evidence for that exact model. A base model's record cannot qualify its fine-tune.

If the provider rejects the prompt, review the input before retrying. A policy refusal ends the request. If a credit or spending limit is exhausted, check the account balance, organization, project and API key limits. Retrying cannot restore credit. For temporary rate limits respect the reported delay.

- Game Tracker updates and trigger reasons are lists of `key` and `value` pairs. A reason is a string. A tracker value keeps its JSON type. Arrays hold values directly and nested objects use a `pairs` list. Nexus rejects duplicate keys, malformed values and tracker values deeper than 64 levels. Run the probe again for new Story jobs if you have only the older string-only OpenAI record. Frozen jobs retain their original schema.
- `oneOf` is sent as `anyOf`.
- `uniqueItems` is left out. Nexus checks it itself on the returned JSON and rejects a response that breaks it.

A verification record for OpenAI has `"providerType": "openai"`, `"version": 2`, `"adapterProtocol": "text-schema-adapter-v2"`, an empty `providerRoutingSlugs` list and the schema hash of the version OpenAI is sent: the OpenAI wire version where there is one, otherwise the schema itself. The profile editor shows that hash for each operation. There is no version 1 record for OpenAI.

The smoke test sends billable requests. It runs a plain turn in each delivery mode, asks two questions with a shared prefix to check prompt caching, then tests the selected schemas. Story runs in both delivery modes.

Supply the [profile's project-scoped key](#openai-project-keys) as `OPENAI_API_KEY` in the smoke command's environment. Keep it out of command arguments, shell history and verification files. Check `OPENAI_BASE_URL` before running the command. Leave it unset for direct access to `https://api.openai.com/v1`.

```sh
pnpm exec tsx scripts/smoke-openai.ts MODEL_ID > openai-schema-verification.json
```

Match `OPENAI_REASONING_EFFORT` to the saved native profile. Leave it unset for the model default. Unsupported settings fail before dispatch. The smoke command uses an 8,192-token output cap and a 180-second timeout (idle for streams, total otherwise). These checks use synthetic data. They do not change saved limits. The [prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) describes how prefix reuse works. The two cache checks report read and write counts separately and distinguish an omitted count from zero.

Pass operation names after the model to limit the schema-bound requests. Each check writes one line to standard error. `ok` includes the status and token counts. `FAIL` includes a sanitized reason and the HTTP status when available. `skip` means no request was sent. If the first plain turn fails, nothing else is sent. The second cache check requires a reported read. A single miss does not establish that the model lacks caching. The command exits with a failure unless every check passed. The key is never written to the output or the progress lines. The output file holds a record for each schema-bound request that completed and passed the checks Nexus applies. Set `OPENAI_STREAMING=false` when the profile has streaming turned off, because a record binds that setting. For a custom gateway, set `OPENAI_BASE_URL` to the profile's HTTPS base URL. Review the file before mounting it as `TEXT_SCHEMA_VERIFICATION_FILE`.

Nexus checks a schema before it sends the request. A schema that OpenAI would reject, such as an Anthropic wire version, stops the request with a message that names the problem. If OpenAI itself rejects a schema (`invalid_json_schema`), the job reports an unsupported schema.

Saving an API key requires a non-empty, stable `CREDENTIAL_ENCRYPTION_KEY`. Provider keys are encrypted in PostgreSQL and are not returned to the browser.

For Sogni Creative Workflow or Sogni Supernet SDK, create an API key in the [Sogni account dashboard](https://dashboard.sogni.ai/api-key), then create an **Illustrations** profile. The Creative Workflow adapter appends `/v1/creative-agent/workflows` for generation and `/api/v1/models/list` for its catalog. The separate Supernet SDK adapter uses Projects and requires the `https://api.sogni.ai` origin. Its model/network controls, deadline, and submission-recovery limits differ. Leave the key field blank while editing to retain the encrypted credential; Nexus never repopulates it. See [Configure Sogni](../nexus-guide/providers/sogni.md) for image, retry, polling, and artifact-handling details.

## Reconfigure providers after System Import

System Archive preserves only allowlisted, non-secret provider configuration and assignments, including the model prices entered on a profile whose provider lists none (see [Model prices](../nexus-guide/providers/text.md#model-prices)). Imported text, Auxiliary, image, and embedding profiles remain separate, disabled, credentialless, and at unknown health. Nexus does not copy encrypted credentials, reuse one role's key for another, or automatically match a destination profile by name.

After System Import:

1. Review the disabled-provider count in the durable Import Report.
2. Supply the destination credential for each text, image, and embedding profile independently.
3. Verify endpoint health and model discovery. For restricted text listings, follow the [direct model checks](#operator-verification-records) and confirm the configured limits.
4. Explicitly enable the profile and review assignments before generating or rebuilding.
5. Rebuild Chronicle indexes only after the embedding profile, model, dimensions, and prefix protocol are correct.

Share links, sessions, OIDC bindings, and other external access are not provider credentials and do not transfer either; recreate those relationships separately. See [System data transfer](../nexus-guide/operations/system-data-transfer.md#import-report-and-destination-recovery).
