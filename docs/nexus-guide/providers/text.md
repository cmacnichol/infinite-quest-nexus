# Configure a story text provider

1. Open **Setup → Provider Setup** and select **New provider profile**.
2. Enter a **Profile name**.
3. Choose LM Studio native, OpenRouter, Manifest, or OpenAI-compatible.
4. Select the **Story text** role.
5. Enter the **Base URL** and role-specific API key where required.
6. Discover and choose the **Default model**.
7. Review **Context window**, **Maximum output**, **Temperature**, streaming, and advanced timeout settings.
8. Enable the profile and optionally make it the role default.
9. Select **Save provider**.

The advertised loaded-model context length is used when available. A provider profile is user-owned and its key is encrypted before database persistence. The API never returns the stored key.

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
  - **Flesh out** and scene character suggestions also send requests, with every profile type.
  - Do not turn character tracking off for this reason. Campaigns without it do not get the order that makes the prompt repeat.
