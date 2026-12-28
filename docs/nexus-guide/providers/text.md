# Configure a story text provider

1. Open **Settings → Providers** and select **New provider profile**.
2. Enter a **Profile name**.
3. Under **Provider**, choose LM Studio native, OpenRouter, Anthropic (experimental, not implemented yet), OpenAI, Manifest, or OpenAI-compatible.
4. Keep the **Story text** role.
5. Enter the **Base URL** and role-specific API key where required.
6. Select **Refresh models** and choose the **Default model**.
7. Open **Advanced model and provider settings** and review **Context window**, **Maximum output**, **Temperature**, **Streaming**, and **Request timeout (minutes)**. An Anthropic profile has no **Temperature** setting, and an OpenAI profile has one only for some models (see below).
8. Keep **Profile enabled** selected, and select **Use as my default profile for this role** if all campaigns should use it.
9. Select **Save provider**.
10. On the **Story text** card, select **Check model inventory**. The card then says whether the profile is ready.

New Story text profiles start with a **25,000-token maximum output** and a **40,960-token context estimate**. Check both limits against your model. If the model advertises a smaller context or you enter one, Nexus reduces the suggested output to leave room for the prompt, schema and history. For example, a 32,768-token context suggests 20,480 output tokens. Very small contexts may still be unable to fit a Story request. You can change the output limit under **Advanced model and provider settings**. Existing profiles keep their saved limits.

**Structured output** starts with **Legacy JSON** for every provider type, so a new profile can play its first turn without further setup. **Require verified schema** refuses every turn until the server has verification records for the model; see [Structured output policy](../../installation/provider-configuration.md#structured-output-policy-for-story-text).

Schema verification matches the saved streaming setting and response format policy. If the editor reports a policy mismatch, check **Use schema when verified** or **Require verified schema** against the policy you tested. To keep the selected policy, [repeat verification with matching settings](../../installation/provider-configuration.md#smoke-tests-for-lm-studio-and-openai-compatible-servers).

## OpenAI-compatible

Choose **Modern** for a new Chat Completions server. It uses the developer role and omits temperature. **Legacy** uses the system role and sends the configured temperature. Older profiles keep these original settings until you change them.

Under **Server software**, choose the server only when you know which one is running. For a new profile the editor then fills in the recommended settings. oMLX and LM Studio get usage reporting when streaming. oMLX also gets **Use schema when verified**, and LM Studio's compatible endpoint gets prompt-only **Legacy JSON**. Naming oMLX keeps the quotation marks of story turns and the paragraphs of the model. Native LM Studio remains a separate provider.

If you already have a profile, choosing a server changes only its name. Press **Apply recommended settings** to fill in the other fields too. The editor suggests oMLX when the model list names it. Let queued turns finish before you change the server. After you choose oMLX, [repeat the schema verification](../../installation/provider-configuration.md#compatible-chat-settings).

For other servers, start with **Legacy JSON** and adjust **Override Chat fields** as needed. Match the [Chat settings](../../installation/provider-configuration.md#compatible-chat-settings) when you verify schemas.

## Manifest

Choose **Manifest** and **Story text**. Check the **Base URL** before entering a key. Saved profiles keep their own URL.

- **Cloud.** New profiles suggest `https://app.manifest.build/v1`.
- **Self-hosted.** Use `http://<gateway-host>:2099/v1` with a host the Nexus API and worker can reach. [Manifest's Docker setup](https://manifest.build/llm-gateway/docs/self-hosted) binds to loopback by default. Nexus allows `http://localhost:2099/v1` by default, but inside a container `localhost` points to the container itself.
- **Private network.** For a gateway at `http://10.20.30.40:2099/v1`, add `10.20.30.40` to [`PROVIDER_NETWORK_ALLOWLIST`](../../installation/environment-configuration.md) on both the API and worker, or on the combined service. Use a comma-separated list of trusted hostnames or IP addresses without ports or paths. Recreate the affected containers, then refresh the model list. Use HTTPS outside a trusted local network.
- **API key.** Enter the [Manifest agent key](https://manifest.build/blog/deprecating-rule-based-routing/) beginning with `mnfst_` for this gateway. Keep upstream provider keys in Manifest.
- **Default model.** Choose `auto` to let Manifest route each request according to the agent's settings. Choose a named model to request it directly.
- **Structured output.** Automatic routing uses Legacy JSON. For a named model, [verify the route and each operation](../../installation/provider-configuration.md#verified-structured-output-for-manifest) before requiring schemas. **Require verified schema** stays selected when you switch between named models. A missing verification or fallback stops generation.

## Anthropic

::: warning Experimental, not implemented yet
Do not rely on Anthropic profiles. Nexus has code for Anthropic, but no request has been tried with a real Anthropic account. What this page says about Anthropic is how it is meant to work.
:::

An **Anthropic** profile sends requests to Anthropic's own Messages API.

- **Base URL.** The editor fills in `https://api.anthropic.com`. Change it only to send requests through a gateway that accepts the same API. No host has been tried, including Anthropic's own.
- **API key.** Enter an Anthropic API key. Nexus stores it encrypted and sends it only to the profile's Base URL.
- **Models.** Model discovery reads Anthropic's model list, with each model's context window. The list has no prices; enter them under **Model prices** to see turn cost (see below).
- **No sampling settings.** Anthropic's current API version rejects temperature and the other sampling parameters, so the profile does not offer them and Nexus sends none.
- **Streaming.** With streaming turned on, narration appears as Anthropic sends it. The model's thinking is not shown. If Anthropic reports an error after the response has begun, or the connection closes before the response is complete, the turn fails and the text shown so far is kept with the failure.
- **Structured output.** With **Require verified schema**, Nexus asks Anthropic for a response that follows the schema of the operation. This needs native text execution admission and a verification record for the model; see [Verified structured output for Anthropic](../../installation/provider-configuration.md#verified-structured-output-for-anthropic). **Use schema when verified** is not offered, because Anthropic has no JSON-object mode to fall back to. **Legacy JSON** asks for JSON in the prompt only.
- **Roles.** An Anthropic profile generates text. It cannot be an illustration or an embedding provider.

## OpenAI

An **OpenAI** profile sends requests to OpenAI's own Responses API. Requests are stateless: each one carries the whole prompt and asks OpenAI not to store the response.

- **Base URL.** The editor fills in `https://api.openai.com/v1`. Change it only to send requests through a gateway that accepts the same API; a Base URL without `/v1` gets it added. Only OpenAI's own host is tested.
- **API key.** Use a [project-scoped key](../../installation/provider-configuration.md#openai-project-keys) from the OpenAI project that should pay for these requests. Legacy user keys and multi-organization routing are unsupported. Nexus offers no organization, project or custom header overrides.
- **Keep the same project.** Nexus encrypts the saved key and uses it for model discovery and generation only at the configured origin. Use the same key for the operator's smoke test and schema verification. If you switch projects, enter a key from the new project, refresh the models and repeat verification.
- **Models.** Model discovery reads OpenAI's model list. The list gives no context window and no prices, so enter the model's **Context window** yourself. To see a cost for an OpenAI request, enter the model's prices under [Model prices](#model-prices). Input tokens include the tokens OpenAI read from or wrote to its prompt cache, and output tokens include the model's reasoning tokens, which OpenAI bills as output.
- **Maximum output.** OpenAI [recommends starting with at least 25,000 tokens](https://developers.openai.com/api/docs/guides/reasoning#allocating-space-for-reasoning) for reasoning and visible output combined. A reasoning model can use the entire limit before returning any visible text.
- **Reasoning effort.** For recognized reasoning models, choose a [supported effort level](https://developers.openai.com/api/docs/guides/reasoning#reasoning-effort) or leave **Model default** to omit the setting. For example, GPT-5 mini offers **minimal** and GPT-5.4 offers **none**. The control is hidden for unknown and unsupported models. If you use verified schemas, verify the model and operations again after changing effort.
- **Request timeout.** Allow time for reasoning before the first visible output. Higher effort can increase both waiting time and output token use. Nexus does not request reasoning summaries. For a streamed story, the timeout must cover pauses between incoming events, including during reasoning.
- **Prompt caching.** Starting with request dialect revision 6, Nexus sends application instructions in a developer message. When a story has reusable context, Nexus sends that context and the changing turn as separate user messages, in that order. This lets OpenAI [cache a matching prompt prefix](https://developers.openai.com/api/docs/guides/prompt-caching). Cache reuse is not guaranteed.
- **Temperature only for some models.** OpenAI does not say which models reject a temperature. Nexus sends one only to models of the GPT-3.5 and GPT-4 families (names that start with `gpt-3.5`, `gpt-4`, such as `gpt-4o` and `gpt-4.1`, or `chatgpt-4o`, and fine-tunes of them). For every other model, including the o-series and GPT-5 and later, the **Temperature** setting is hidden and Nexus sends none, so the model's default applies.
- **Streaming.** With streaming turned on, narration appears as OpenAI sends it, and the **Request timeout** is then the longest wait for the next part of the response. The model's reasoning is not shown. If OpenAI reports an error or a failed response after the response has begun, or the connection closes before the response is complete, the turn fails and the text shown so far is kept with the failure.
- **Structured output.** With **Require verified schema**, Nexus asks OpenAI for a response that follows the schema of the operation, as strict structured output. This needs native text execution admission and a verification record for the model; see [Verified structured output for OpenAI](../../installation/provider-configuration.md#verified-structured-output-for-openai). **Use schema when verified** is not offered, because Nexus does not use OpenAI's JSON-object mode as a fallback. **Legacy JSON** asks for JSON in the prompt only.
- **Refusals and cut-off responses.** A response that OpenAI refuses or stops with its content filter fails as a refusal, also when the response was bound to a schema. A response cut at the **Maximum output** is reported as cut off, as with other providers.
- **Roles.** An OpenAI profile generates text. It cannot be an illustration or an embedding provider.

## OpenAI-compatible

An **OpenAI-compatible** profile sends Chat Completions requests to any server that speaks that API, such as LM Studio's compatible endpoint.

- **Structured output.** With **Require verified schema**, Nexus sends a schema only when the operator's verification file has a current record for the model, operation and delivery mode. This needs native text execution admission. The smoke test writes these records; see [Smoke tests for LM Studio and OpenAI-compatible servers](../../installation/provider-configuration.md#smoke-tests-for-lm-studio-and-openai-compatible-servers). A record is enough when the server's model list states no parameters, as a list that follows OpenAI's standard does. When the list states parameters and leaves out `response_format`, the model is not sent a schema. The provider editor shows each operation with a current record as verified. A model without records works with **Legacy JSON** or **Use schema when verified**; see [Structured output policy](../../installation/provider-configuration.md#structured-output-policy-for-story-text).

## Model prices

Anthropic and OpenAI do not send a cost with a response and do not list prices with their models. An Anthropic or OpenAI profile therefore has a **Model prices** section, where you enter the prices of each model you use. With a price entered, the turn cost appears where it appears for a provider that reports cost, such as OpenRouter. Without one, Nexus records token counts and no cost.

- Choose **Add model price**. The row starts with the profile's default model, if it has no price yet. A model chosen for a single campaign or task needs its own row, under the same model id.
- Enter rates in US dollars per million tokens. **Input** (uncached) and **Output** are required. Enter **Cache read** for tokens retrieved from the prompt cache.
- For Anthropic, enter **5m cache write** (five minutes) and **1h cache write** (one hour) separately. Both start blank. A queued story request keeps its original **Prompt cache lifetime**. A continuity review can use one hour even when the story uses five minutes.
- For OpenAI, enter the single **Cache write** rate.
- Leave an unknown cache rate blank. Enter zero only for a free category. If a call uses a category without a rate, Nexus keeps the token counts and leaves that call's cost unknown.
- To change a price, edit the row and save the profile. To clear it, choose **Remove** and save. Editing a price leaves queued turns and previously recorded costs intact.

Nexus uses Anthropic's reported token counts for each cache lifetime when available. If Anthropic reports only a write total, Nexus uses the lifetime sent with that request. If the lifetime is unclear, the call has no recorded cost.

Entered prices require valid input and output counts. A reported zero is valid. If a count is missing or the usage details conflict, Nexus keeps the available counts and leaves the cost unknown. A valid charge from the provider takes precedence even with partial usage. Missing cost information never blocks a turn.

Nexus computes the cost of each call from the token counts the provider reports: input that was not read from or written to the cache at the input price, cache reads and cache writes at their own prices, and output at the output price. No token is charged twice. A call that fails after the provider reported its usage is costed the same way, as a reported cost is kept for a failed call.

Prices are a Portable Setting: they are kept with the profile in a System Archive and restored by System Import. They are not shown on a profile whose provider reports its own cost.

## Request timeout

**Request timeout (minutes)**, under **Advanced model and provider settings**, limits how long Nexus waits on one request to the provider. How it is counted depends on whether the request is streamed.

- **Streamed story requests.** The timeout is an idle limit. Nexus closes the request only when nothing arrives from the provider for that long. Each part of the response that arrives restarts the count, so a long story that keeps arriving is never cut off, however long it takes in total. With LM Studio, the model-load and prompt-processing progress that it reports before the story begins also counts, so a slow model load does not end the request while LM Studio is still reporting progress.
- **All other requests.** The timeout is a total limit. Nexus closes the request when it has taken that long from start to finish, whether or not a response was arriving. This applies to story requests sent without streaming, character tracking, model discovery, embeddings and images.

For a streamed request, the timeout also limits two waits before the response begins: the wait for a free request slot when the installation limits how many text requests run at once, and the time left to try another model after one has failed. Neither ends a response that is already arriving.

When a streamed request is closed for silence, the error says the request went idle and gives the limit. When another request is closed, the error says it timed out. In both cases, raise the timeout if the model needs longer.

## Character tracking on its own provider

A campaign can track characters with a different text profile than the one that writes its story. This lets a slower or cheaper model, such as one on your own computer, read the story for characters while the story provider keeps writing. If you want this for all campaigns, set up an [Auxiliary model](./auxiliary.md#character-tracking) instead: campaigns on **Default** use it by themselves.

1. Create a text profile of type **OpenAI-compatible** or **OpenRouter**. For a local server, enter its OpenAI-compatible **Base URL**, for example `http://localhost:1234/v1`, and choose the model. LM Studio native and Manifest profiles cannot track characters.
2. Under **Advanced model and provider settings**, set **Request timeout (minutes)** to the longest time one request may take. Tracking requests are not streamed, so this is a limit on the whole request. Tracking allows at least 5 minutes and at most 60.
3. Set **Character tracking requests at once** to the number of requests the server can run together. Use 1 for a local server that runs one request at a time. Leave it empty to use the installation's shared limit. The limit counts only character tracking on this profile; story requests are not counted and do not wait for it.
4. Save and enable the profile.
5. Open **Campaigns**, then the campaign, then **Characters**. Under **Character tracking and matching**, choose the profile as **Tracking provider**. The change is saved at once. **Default** goes back to the campaign's Auxiliary model, or to the story model without one. **Story provider** is always the provider that writes the story.

The choice applies to turns from then on. If the profile is later disabled, the list shows it as unavailable and new turns are not tracked until you enable it or choose another provider. The story is never sent to a different provider in its place, also not to the Auxiliary model. If you delete the profile, its campaigns change to **Story provider**.

On an **OpenAI-compatible** profile, a tracking answer may have at most 4,096 tokens, or fewer when the profile's output limit is lower. The longest answer we have seen for a real turn has about 2,000. When a turn needs a longer answer, Nexus asks for it in halves. A model that thinks before it answers can use up the 4,096 tokens on its thoughts. Turn thinking off for it, or choose another model. OpenAI and OpenRouter profiles keep the output limit of the profile, because these services count thinking as output.

### A model that does not stop writing

Some models sometimes lose the thread. They repeat the same entry again and again, or they generate tokens that contain no text at all, until the output limit ends the answer. Your model server then shows a long request with thousands of tokens, and Nexus gets nothing it can use.

Nexus recognises both cases and asks for the turn again: the story model when the Auxiliary model failed, and else the same model once more. After three such answers, none more than a week after the one before, the status at the top of **Characters** in the story turns into a warning that names the model. Choose another model then. The warning goes away when the campaign uses another model, or after a week without such an answer.

- A turn that failed for this reason says so in the line **First tracking gap** in the story's **Characters**.
- A picture prompt that failed for this reason names the model in the error of the picture.
- The server log has `cast_discovery_runaway_answer` and `illustration_prompt_runaway_answer` with the model and the number of tokens, and no story text.

The number of tracking requests at once is a Portable Setting: it is kept with the profile in a System Archive and restored by System Import.

The advertised loaded-model context length is used when available, and the editor warns when a profile [allows more than its model holds](../../installation/provider-configuration.md#context-limits). A provider profile is user-owned and its key is encrypted before database persistence. The API never returns the stored key.

## OpenRouter saved presets

Nexus supports preset response caching through `cache_enabled` (boolean) and
`cache_ttl_seconds` (an integer from 1 through 86400). These settings are frozen
with queued work and sent as OpenRouter cache headers for each selected route.
They do not replace the structured-output JSON schema. Omitted settings retain
OpenRouter's defaults; explicit `false` disables response caching.

Saved OpenRouter preset routes must use concrete model IDs that can be frozen with a queued generation. Nexus rejects OpenRouter's `~` family aliases, `openrouter/auto`, and `openrouter/free`, including surrounding whitespace. It does not reject another concrete ID merely because it contains `latest` or begins with `openrouter/`.

When an OpenRouter preset includes one of the deliberately unsupported public configuration fields `tools`, `stop`, or `transforms`, the provider response identifies that field by name. Other unknown or private configuration names remain the generic `config` diagnostic, and Nexus does not expose remote configuration values or messages.

Changing a campaign's text profile affects its next request, which still bootstraps from authoritative campaign state.

The campaign's effective Story text profile generates Action and Story Direction
turns. Story Direction uses its frozen story-only prompt snapshot and does not
make a classifier preflight request.

## Prompt caching

Each story turn sends a long prompt, and much of it repeats the turn before. A provider that keeps the start of the last prompt can charge less for the repeated part, or answer sooner. There is nothing to turn on. Nexus sends the parts that rarely change first, so that more of the prompt repeats. An operator can [measure the effect](../../runbooks/story-memory-rollout.md#measure-prompt-caching).

- **OpenRouter.** Most of its providers cache prompts automatically. Claude and Alibaba models need markers in the request, which Nexus does not send, so they do not cache story prompts.
- **One campaign tends to stay on one OpenRouter provider.** Each provider has its own cache, so Nexus sends OpenRouter a session value that is the same for every turn of a campaign. A preset with its own provider `order` keeps that order instead. OpenRouter can use the value to link the turns of one campaign; see [Security posture](../../operations/security.md#what-openrouter-can-link).
- **OpenRouter response caching is a different feature.** `cache_enabled` in a saved preset returns a whole earlier answer when exactly the same request is sent again. It does not make the next turn cheaper.
- **LM Studio** reuses a matching start automatically, as long as the same model stays loaded. Another request to that model between two turns can remove the gain:
  - **Automatic character tracking** sends a request after accepted turns when an **OpenAI-compatible** profile points at LM Studio. It does not run with an **LM Studio native** profile, so prefer that profile for a local model.
  - **Flesh out**, scene character suggestions and picture prompts also send requests, with every profile type. An [Auxiliary model](./auxiliary.md) on another server keeps them away from the story model.
  - Do not turn character tracking off for this reason. Campaigns without it do not get the order that makes the prompt repeat.
