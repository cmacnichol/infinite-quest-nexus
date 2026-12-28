# ADR 0062: Reported context limits keep their meaning

## Status

Accepted on 25 December 2026.

## Context

A text profile says how much context Nexus may use. The server says how much a model holds. In one case an OpenAI-compatible profile allowed 100,000 context tokens and 25,000 output tokens, while LM Studio had the model loaded with 8,192 ([#448](https://github.com/cmacnichol/infinite-quest-nexus/issues/448)). Nothing in the settings said so:

1. **Two sizes became one number.** A model supports a maximum, and a running instance can be loaded with less. Nexus kept the first number it found.
2. **LM Studio's compatible list has no sizes.** Its documentation gives them only for its own list, `/api/v1/models`.
3. **Instances shared a name.** Two loaded instances of one model came back with the same ID, so the size of one could be taken for the other's.
4. **A loaded size could be a day old.** The model list is kept for 24 hours, but a model can be loaded again at any time.
5. **The editor compared only after a model was chosen.** A saved profile that did not fit looked fine, also after a refresh.

## Decision

**A listed model carries `contextLimits`.** It has `maximumTokens` for what the model supports, `loadedTokens` for what the running instance was loaded with, and `source` for the list that said so. A size that was not stated is absent. What the profile allows stays a setting of the profile and is not mixed in. The type and the comparison are in `packages/contracts/src/model-context-limits.ts`. The API, the worker and the browser get the same record. The single number that existed before, `contextWindowTokens`, is the lower of the two sizes.

**Only a profile that names LM Studio is asked for LM Studio's own list.** The table of [ADR 0061](./0061-named-compatible-server.md) says where a server states its sizes. Another server may answer that address with something else. The request goes to the same server with the same credential, and only the path differs. It may take three seconds. If it fails, the model list stays as it is, without sizes. A refresh in the editor follows the server chosen there, also before it is saved. The server reads the list with the saved address and credential, and keeps nothing of it, because jobs run with the saved choice.

**Every name that a request can use has one row.** With several loaded instances each instance has its own row and size. If none of them has the name of the model, that name does not say which instance answers. Its row then states the maximum only.

**Loaded sizes are kept for one minute.** This holds for native LM Studio profiles, for profiles that name LM Studio and for every list that states a loaded size. The age is judged when the list is used, so naming the server takes effect in every process at once. Other lists are kept for 24 hours as before.

**The editor names a mismatch and changes nothing by itself.** The warning says which value does not fit, what the model holds and which list said so. One button fills in values that fit and shows them. They are stored only when the profile is saved. The Story text card shows the same warning after **Check model inventory**. Saving a profile that does not fit stays possible.

**Choosing a model still applies its size.** The message now names the resulting values. If the output does not fit, half of the window is kept for the prompt. Before, the output was cut so that 513 tokens were left, which no story prompt fits.

## Consequences

- An LM Studio server is asked for its list more often: at most once a minute for each profile and process while it is used.
- Without a named server, an LM Studio behind a compatible profile still reports no sizes. The editor says how to change that.
- Nothing stops an oversized story request yet. Work outside turns and prepared story routes use the lower size. Plain JSON turns without native text execution use only the limits of the profile and of the request. [#449](https://github.com/cmacnichol/infinite-quest-nexus/issues/449) is about that.
- The automated tests use made-up servers that answer as LM Studio's documentation describes. On 28 December 2026 we also checked it with a running LM Studio 0.4.32, see below.

## Check with a running LM Studio

An OpenAI-compatible profile that names LM Studio, without an API key:

- A model loaded with less than it supports showed both sizes. The warning appeared in the editor and on the Story text card, and the offered values were stored only on save.
- Two loaded instances of one model, with 4,096 and 8,192 tokens, each had its own row and size. The name of the model stated the maximum only.
- A model that was not loaded stated the maximum only.
- A size changed by loading the model again appeared after the one-minute cache.
- Without a named server, Nexus asked only for the compatible list and claimed no size.

Not checked with a running server: an LM Studio that requires an API key, and what a story turn uses ([#449](https://github.com/cmacnichol/infinite-quest-nexus/issues/449)).
