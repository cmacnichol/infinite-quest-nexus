# ADR 0060: An Auxiliary model does supporting work

## Status

Accepted on 24 December 2026.

## Context

Every text request of a campaign goes to its story model: the story itself, and also small tasks such as completing a character or suggesting one for a scene. The model that writes the best story is often slow or expensive, and these tasks do not need it. On a local server they also take the place of the story in its prompt cache.

## Decision

**The Auxiliary model is a provider role of its own.** `auxiliary` stands beside `text`, `image` and `embedding`. An Auxiliary profile has its own endpoint, credential, model, limits and prices. Every provider type that can write text can have one, with the settings of a Story text profile. It never writes a turn, so it cannot be chosen as a story provider or for character tracking.

**One default for each owner.** A sole enabled profile counts as the default, as it does for the other roles. The default applies to all campaigns, also to those with a story model of their own. That model was chosen for the story, and the small tasks are the same in every campaign.

**A campaign can choose for itself.** Its setting **Auxiliary model** is **Default**, **Story model** or one Auxiliary profile. It is one choice for all supporting work of the campaign, not one for each task. Every campaign starts on **Default**. The setting exists because a campaign may use a local story model on purpose, and a default Auxiliary model on another server would get its text all the same. The first of these that applies is used:

1. For character tracking only: the profile named in a scan, then the campaign's **Tracking provider**. It stays the more specific choice, because tracking has requirements of its own. Tracking does not use the Auxiliary model yet: without a provider of its own it stays with the story model.
2. The campaign's choice.
3. The default Auxiliary model. Work on a world has no campaign and starts here.
4. The story model.

**The default never stands in for a campaign's choice.** If the named profile is disabled or fails, the story model of the campaign does the work, because it already receives that text. The same happens if the choice cannot be read. Deleting a named profile sets its campaigns to **Story model** in the same transaction, and the question before the deletion says so. A foreign key refuses any other way to delete it.

**A queued job keeps the choice.** Automatic Flesh out stores the campaign's choice when it is queued. A new choice counts from the next job on.

**No Auxiliary model means no change.** Without an enabled one, the same story model receives the same request as before. A missing Auxiliary model is not a setup problem, and no page reports one.

**A task asks for the model by what it does.** `services/runtime/src/auxiliary-text.ts` is the only place that chooses. It returns the Auxiliary model, if there is one that can be used and the campaign did not choose its story model, and the story model: the one of the campaign, or the default one for work without a campaign.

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
- Branches and transfers copy the campaign's choice. A System Archive carries it only when it is not **Default**, so that other campaign records keep their content. A profile that is missing after the import becomes **Story model**. A Campaign Archive does not carry the choice, as it carries no other provider.
- An older version ignores the choice. Its down migration refuses while a campaign is not on **Default**.
- A later task needs only a call of the resolver and its own check of the answer. If it belongs to a campaign, it has to name the campaign. If it is queued, it has to store what was chosen.
