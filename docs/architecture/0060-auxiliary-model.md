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

**Work moves one task at a time.** Flesh out, on request and automatic, and scene character suggestions came first, then some of the small checks inside a turn. The provider settings name the tasks that use the Auxiliary model now. A request for text through the API, the story itself, its rewrites, the checks of its text and the continuity review stay with the story model.

### The small checks inside a turn

| Check | Operation in logs and costs | Runs in |
| --- | --- | --- |
| Assessment of the player's action | `rpg_assessment` | Game |
| Which events trigger, before and after the story | `event_trigger_before`, `event_trigger_after` | Game |
| New choices for a story whose choices are not valid, after the player selects Retry | `story_choice_repair` | Storyteller |

`AUXILIARY_TURN_INVOCATION_KEYS` in `packages/contracts/src/auxiliary-text-execution.ts` is the one list of these checks.

**The story model checks the text itself.** Two checks decide if the text contains the scene that the player asked for (`scene_coverage_validation`) and the events that were due (`event_coverage_validation`). Both were measured with six runs for each case:

| Right answers | Story model | Auxiliary model |
| --- | --- | --- |
| Scene | 36 of 36 | 32 of 36 |
| Events | All | 33 of 36 |

All seven mistakes passed a text in which something required was missing. That is the harmful direction. The story model could check a reported gap again, but nothing checks a pass again, so the turn would be saved with the gap. If the story model checked each pass as well, the Auxiliary model would save nothing.

**A turn saves its Auxiliary model when it is queued.** `auxiliaryTextExecution` in the private data of the job holds the profile ID, the model, the revision of the profile and, for a native route, the prepared route with its answer formats. It works like the saved route of a separate continuity reviewer: no address, no key, and nothing can change it. Retries, restarts and reviews use the same model. The worker loads the profile by its ID. If the profile was deleted, disabled, or got another address or key, the story model does the checks of that turn.

**A problem never holds up a turn.** The model is chosen before the transaction that queues the turn, because it can need a request to the provider. If that fails or takes more than five seconds, the turn is queued without it.

**An answer that does not fit the turn is not used.** An unknown event, an unknown stat, or choices that are not four different ones go to the story model. If its answer is of no use either, the rules from before apply: a local assessment, no events, or a review by the player.

**The checks of the Auxiliary model stay out of the ledger of the turn.** That ledger is only for the frozen route of the story model. An accepted answer is saved where the answer of the story model would be. After a restart, a check without a saved result starts again with the Auxiliary model. If its server cannot be reached, the worker does not ask it again until the turn is claimed anew.

**The check after the story gets a short context.** Both trigger checks get the rules, the facts of the world, the current situation and the latest turn. The one after the story also gets the new text. Before, it got the complete context of the story request. That one is still used if the short one does not fit the story model, which can happen when a long campaign has a very large state. This applies to the story model too, and it is the only change to a turn without an Auxiliary model.

**The job records who did each check.** `auxiliaryChecks` holds the operation, both model names and a result: `accepted`, `too_large`, `provider_failed`, `invalid_output` or `unavailable`. The Story context preview shows it for each turn. The cost record alone is not enough, because it exists only when a provider reports a price.

## Consequences

- A task can cost two models when the first one fails. That is the price of a result that does not depend on the Auxiliary model.
- With native text execution, an Auxiliary profile with **Require verified schema** needs its own verification records. Without them the task falls back each time, which the log shows. For a turn, only the checks without a record stay with the story model.
- A turn with an Auxiliary model writes its private data once more for each check. That write also confirms that the worker still owns the turn before the story model is paid for the same check.
- An older worker ignores the saved Auxiliary model of a turn and does the checks with the story model.
- An older version cannot read an Auxiliary profile: its provider list fails. All of them have to be deleted before a rollback, and the down migration refuses while one exists.
- A System Archive with an Auxiliary profile needs a version with this role. The records of an archive without one did not change, so a version without the role can read them. Its import check still compares the migrations, as for every release.
- Branches and transfers copy the campaign's choice. A System Archive carries it only when it is not **Default**, so that other campaign records keep their content. A profile that is missing after the import becomes **Story model**. A Campaign Archive does not carry the choice, as it carries no other provider.
- An older version ignores the choice. Its down migration refuses while a campaign is not on **Default**.
- A later task needs only a call of the resolver and its own check of the answer. If it belongs to a campaign, it has to name the campaign. If it is queued, it has to store what was chosen.
