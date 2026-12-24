# ADR 0060: An Auxiliary model does supporting work

## Status

Accepted on 24 December 2026.

## Context

Every text request of a campaign goes to its story model: the story itself, and also small tasks such as completing a character or suggesting one for a scene. The model that writes the best story is often slow or expensive, and these tasks do not need it. On a local server they also take the place of the story in its prompt cache.

## Decision

**The Auxiliary model is a provider role of its own.** `auxiliary` stands beside `text`, `image` and `embedding`. An Auxiliary profile has its own endpoint, credential, model, limits and prices. Every provider type that can write text can have one, with the settings of a Story text profile. It never writes a turn, so it cannot be chosen as a story provider or for character tracking.

**One default for each owner.** A sole enabled profile counts as the default, as it does for the other roles. The default applies to all campaigns, also to those with a story model of their own. That model was chosen for the story, and the small tasks are the same in every campaign.

**No Auxiliary model means no change.** Without an enabled one, the same story model receives the same request as before. A missing Auxiliary model is not a setup problem, and no page reports one.

**A task asks for the model by what it does.** `services/runtime/src/auxiliary-text.ts` is the only place that chooses. It returns the Auxiliary model, if there is one that can be used, and the story model: the one of the campaign, or the default one for work without a campaign.

**The story model is the only fallback, and it is asked once.** It takes over in three cases:

| Reason in the log | When |
| --- | --- |
| `too_large` | The request does not fit the context window of the Auxiliary model. Nothing was sent to it |
| `provider_failed` | The request failed, or the profile could not prepare it |
| `invalid_output` | The answer could not be used after the ordinary repair, or it offered nothing new |

The story model then gets the same task from the start, with its ordinary checks and repairs. It does not see the rejected answer. The log has `auxiliary_model_fallback` with the task, the reason and the two profile IDs, never story text. A profile that cannot be loaded is skipped and logged as `auxiliary_model_unavailable`.

**Work that may send one request keeps that limit.** Automatic Flesh out falls back only if nothing was sent. After a request was sent, a failure is final, because the outcome and the cost of that request are not always known.

**Both models pass the same checks.** The prompt, the response format and the validation belong to the task and not to the model. An answer of the Auxiliary model gets no exception. Costs, activity and the stored run name the profile and the model that did the work.

**Work moves one task at a time.** Flesh out, on request and automatic, and scene character suggestions come first. The provider settings name the tasks that use the Auxiliary model now. A request for text through the API and every request of a story turn stay with the story model.

## Consequences

- A task can cost two models when the first one fails. That is the price of a result that does not depend on the Auxiliary model.
- With native text execution, an Auxiliary profile with **Require verified schema** needs its own verification records. Without them the task falls back each time, which the log shows.
- An older version cannot read an Auxiliary profile: its provider list fails. All of them have to be deleted before a rollback, and the down migration refuses while one exists.
- A System Archive with an Auxiliary profile needs a version with this role. The records of an archive without one did not change, so a version without the role can read them. Its import check still compares the migrations, as for every release.
- A later task needs only a call of the resolver and its own check of the answer.
