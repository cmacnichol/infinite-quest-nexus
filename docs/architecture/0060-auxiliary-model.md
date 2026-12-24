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

**Work moves one task at a time.** Flesh out, on request and automatic, and scene character suggestions came first, then the choice repair of a Storyteller turn. The provider settings name the tasks that use the Auxiliary model now. A request for text through the API and every other request of a story turn stay with the story model.

### Inside a turn

**The Auxiliary model repairs the choices of a Storyteller turn, and nothing else.** When the four choices of a story are not valid, the player can select Retry. The Auxiliary model then writes new choices (`story_choice_repair`). The server can check what matters: there have to be four different choices, and the story text cannot change. When an answer does not pass, the story model takes over.

**A Game turn uses no Auxiliary model.** Its five small checks were measured with synthetic content:

| Check | Story model | Auxiliary model |
| --- | --- | --- |
| The text contains the requested scene (`scene_coverage_validation`) | 36 of 36 right | 32 of 36 right |
| The text contains the events that were due (`event_coverage_validation`) | 36 of 36 right | 33 of 36 right |
| Events after the story (`event_trigger_after`) | None missed, 9 s | 7 of 48 missed, 3.6 s |
| Events before the story (`event_trigger_before`) | 126 of 126 right, 10.7 s | 128 of 132 right, 4.7 s |
| Assessment of the action (`rpg_assessment`) | 28 of 28 right, 8.9 s | 23 of 28 right, 3.7 s |

The mistakes matter more than their number, because nothing notices them:

- All seven mistakes in the first two checks passed a text in which something required was missing. A reported gap can be checked again, but a pass is final, so the turn is saved with the gap. If the story model checked each pass as well, the Auxiliary model would save nothing.
- A missed event does not happen in the story, and nothing reports it. All four mistakes before the story missed the same condition, one that the latest scene meets and the new action does not mention.
- The assessment named another ability of the character three times, an unknown one once, and could not be read once. Only the last two can be noticed.

**A Storyteller turn saves its Auxiliary model when it is queued.** `auxiliaryTextExecution` in the private data of the job holds the profile ID, the model, the revision of the profile and, for a native route, the prepared route with its answer format. It holds no address and no key, and nothing can change it. Restarts, retries and reviews use the same model, and a turn that was queued without one stays without one. If the profile was deleted, disabled, or got another address or key, the story model repairs the choices.

**A problem never holds up a turn.** The model is chosen before the transaction that queues the turn, because it can need a request to the provider. If that fails or takes more than five seconds, the turn is queued without it.

**The request stays out of the ledger of the turn.** That ledger is only for the frozen route of the story model. An accepted answer is saved with the finished story. If the worker stops before that, the Auxiliary model is asked again. The worker confirms that it still owns the turn before it asks either model.

**The turn records who repaired its choices.** `auxiliaryChoiceRepair` holds the model and a result: `accepted`, `too_large`, `provider_failed`, `invalid_output` or `unavailable`. The Story context preview shows it. The cost record alone is not enough, because it exists only when a provider reports a price.

### The event check after the story gets a short context

This is a change for the story model, and it came out of the same work. Both trigger checks now get the rules, the facts of the world, the current state with the continuity summary, open threads and canonical facts, and the latest turn. The one after the story also gets the new text. Before, it got the complete context of the story request. That one is still used if the short one does not fit the model, which can happen when a long campaign has a very large state.

| | Complete context | Short context |
| --- | --- | --- |
| Size | About 26,500 tokens | About 1,200 tokens |
| Time | 73 s | 9 s |
| 16 answers that do not depend on old narration | | All the same |
| An event whose condition only very old narration mentions | Found in 2 of 2 runs | Not found, 0 of 6 runs |

So a condition can no longer refer to something that only the text of an old turn mentions. What the continuity summary, the threads or the facts say is still found. The check before the story always had this limit.

## Consequences

- A task can cost two models when the first one fails. That is the price of a result that does not depend on the Auxiliary model.
- With native text execution, an Auxiliary profile with **Require verified schema** needs its own verification records. Without them the task falls back each time, which the log shows.
- An older version cannot read an Auxiliary profile: its provider list fails. All of them have to be deleted before a rollback, and the down migration refuses while one exists.
- A System Archive with an Auxiliary profile needs a version with this role. The records of an archive without one did not change, so a version without the role can read them. Its import check still compares the migrations, as for every release.
- Branches and transfers copy the campaign's choice. A System Archive carries it only when it is not **Default**, so that other campaign records keep their content. A profile that is missing after the import becomes **Story model**. A Campaign Archive does not carry the choice, as it carries no other provider.
- An older version ignores the choice. Its down migration refuses while a campaign is not on **Default**.
- An older worker ignores the saved Auxiliary model of a turn and repairs the choices with the story model.
- A later task needs only a call of the resolver and its own check of the answer. If it belongs to a campaign, it has to name the campaign. If it is queued, it has to store what was chosen.
