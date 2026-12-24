# ADR 0060: An Auxiliary model does supporting work

## Status

Accepted on 24 December 2026.

## Context

Every text request of a campaign goes to its story model: the story itself, and also small tasks such as completing a character or suggesting one for a scene. The model that writes the best story is often slow or expensive, and these tasks do not need it. On a local server they also take the place of the story in its prompt cache.

## Decision

**The Auxiliary model is a provider role of its own.** `auxiliary` stands beside `text`, `image` and `embedding`. An Auxiliary profile has its own endpoint, credential, model, limits and prices. Every provider type that can write text can have one, with the settings of a Story text profile. It never writes a turn, so it cannot be chosen as a story provider. The list under **Tracking provider** has only text profiles too: a campaign gets the Auxiliary model for character tracking through **Default**.

**One default for each owner.** A sole enabled profile counts as the default, as it does for the other roles. The default applies to all campaigns, also to those with a story model of their own. That model was chosen for the story, and the small tasks are the same in every campaign.

**A campaign can choose for itself.** Its setting **Auxiliary model** is **Default**, **Story model** or one Auxiliary profile. It is one choice for all supporting work of the campaign, not one for each task. Every campaign starts on **Default**. The setting exists because a campaign may use a local story model on purpose, and a default Auxiliary model on another server would get its text all the same. The first of these that applies is used:

1. For character tracking only: the profile named in a scan, then the campaign's **Tracking provider**. It stays the more specific choice, because tracking has requirements of its own. It can also be **Story provider**, which is always the story model. **Default** there goes on with the next item.
2. The campaign's choice.
3. The default Auxiliary model. Work on a world has no campaign and starts here.
4. The story model.

**The default never stands in for a campaign's choice.** If the named profile is disabled or fails, the story model of the campaign does the work, because it already receives that text. The same happens if the choice cannot be read. Deleting a named profile sets its campaigns to **Story model** in the same transaction, and the question before the deletion says so. A foreign key refuses any other way to delete it.

**A queued job keeps the choice.** Automatic Flesh out stores the campaign's choice when it is queued. A new choice counts from the next job on. Picture prompts and character jobs store both models themselves, because they already store the story model:

- **A picture prompt** has the Auxiliary profile, its model and its prepared route beside those of the story model, and which of the two is asked next. Each model is asked once. The change to the story model is saved before that model is asked, so a worker that stops in between does not start again with the Auxiliary model. All passages of a turn get the same models, also those that are queued after it was accepted. If the turn began without an Auxiliary model, it stays without one. If both models fail, the passage itself is the prompt, as before.
- **A character job** has the Auxiliary model inside its execution snapshot. The first worker that takes the job stores it, together with the story model. The rest of the snapshot is the one of a job without an Auxiliary model, byte for byte, so older jobs and their hashes stay valid. After a restart the job uses the stored models. A prepared request whose outcome is unknown is not sent again: the story model does the work.
- **A character tracking job or scan** has always stored its complete request route. It stores the story model for the fallback beside it. A job or scan without that second model began without an Auxiliary model, or already uses the story model, and nobody looks for one again. The jobs from before this decision are the same.

**No Auxiliary model means no change.** Without an enabled one, the same story model receives the same request as before. A missing Auxiliary model is not a setup problem, and no page reports one.

**A task asks for the model by what it does.** `services/runtime/src/auxiliary-text.ts` is the only place that chooses. It returns the Auxiliary model, if there is one that can be used and the campaign did not choose its story model, and the story model: the one of the campaign, or the default one for work without a campaign.

**The story model is the only fallback, and it is asked once.** It takes over in three cases:

| Reason in the log | When |
| --- | --- |
| `too_large` | The request does not fit the context window of the Auxiliary model. Nothing was sent to it |
| `provider_failed` | The request failed, or the profile could not prepare it |
| `invalid_output` | The answer could not be used after the ordinary repair, it was incomplete, or it offered nothing new |

The story model then gets the same task from the start, with its ordinary checks and repairs. It does not see the rejected answer. The log has `auxiliary_model_fallback` with the task, the reason and the two profile IDs, never story text. A profile that cannot be loaded is skipped and logged as `auxiliary_model_unavailable`.

**Character tracking checks the model first.** A model tracks characters only if its provider type can do it, its settings name a model, and Nexus has a passed check of the answer format. The default Auxiliary model needs the same. Without that the story model tracks as before, the log has `auxiliary_model_unavailable`, and the character settings say which model tracks and why, with a button that checks again. Accepting a turn does not wait for a check: the story model reads that turn, and the check runs beside it.

**A small model tracks faster, but not as well.** We measured 24 requests for each model with three made-up scenes. The Auxiliary model had 26 billion parameters with 4 of them active (4-bit), and the story model 31 billion:

| | Story model | Auxiliary model |
| --- | --- | --- |
| Time, median | 42 s | 12 s |
| Usable answers | 24 of 24 | 19 of 24 |
| Characters accepted in each usable answer | 1.9 | 1.4 |
| Characters that wait for the player in each usable answer | 0.2 | 1.0 |
| Characters refused because of a wrong quote in each usable answer | 0.1 | 0.2 |

- The comparison cannot enforce the answer format. Real tracking asks the server to enforce it, so fewer answers should be unusable in the application.
- A server that ignores this request makes the Auxiliary model useless for tracking. We tried that in the application with longer turns and a connection that only added the format to the prompt: 1 of 11 first answers was usable. The story model then read the turns, so each took two requests. The check before tracking does not find this, because its short text is easy to copy.
- Most characters that waited were the right ones, but the model wrote their full name where the text has only the first. Nexus can correct that itself ([#498](https://github.com/cmacnichol/infinite-quest-nexus/pull/498)). With that change, 0.2 characters wait in each answer (17 new answers).
- A refused character is missing until another turn names them. That is the disadvantage that stays, and **Story provider** in the campaign avoids it.

**Character tracking keeps its allowance of two requests for each part of a turn.** The first belongs to the Auxiliary model and the second to the story model. The job changes to the story model in the transaction that starts the second try, so this holds also when a worker stops and nobody knows whether the first request arrived. Characters are only recorded with the end of a part, so no turn counts twice. The story model reads the rest of that turn. After three turns in a row that needed the story model, the rest of a scan stays with it, so that a long scan does not pay for a model that cannot do it. One odd answer does not change a scan.

**A named tracking provider has no fallback.** That is so for the campaign's **Tracking provider** and for the profile named in a scan. If it cannot be used, the turn stays unread until the player decides. The limit on tracking requests at once is the one of the profile that is asked.

**Work that may send one request keeps that limit.** Automatic Flesh out falls back only if nothing was sent. After a request was sent, a failure is final, because the outcome and the cost of that request are not always known.

**Both models pass the same checks.** The prompt, the response format and the validation belong to the task and not to the model. An answer of the Auxiliary model gets no exception. It has one more condition, because there is still somebody to ask: it has to be complete. A character with empty fields, an organized text without one filled field and a cast without a new person go to the story model, whose answer is shown as it is. Costs, activity and the stored run name the profile and the model that did the work.

**Work moves one task at a time.** The provider settings name the tasks that use the Auxiliary model now:

- Flesh out, on request and automatic, and scene character suggestions
- Picture prompts, and a new description of a picture
- One character of a world: writing it, completing an imported one, organizing it and suggesting a cast. Organizing the Starting Character of a campaign follows the campaign's choice
- Character tracking in new turns and in scans, for a campaign whose **Tracking provider** is **Default**

A whole world with its characters, an imported story, a request for text through the API and every request of a story turn stay with the story model. An import for which the author names a provider uses that one alone.

## Consequences

- A task can cost two models when the first one fails. That is the price of a result that does not depend on the Auxiliary model.
- With native text execution, an Auxiliary profile with **Require verified schema** needs its own verification records. Without them the task falls back each time, which the log shows.
- An older version cannot read an Auxiliary profile: its provider list fails. All of them have to be deleted before a rollback, and the down migration refuses while one exists.
- A System Archive with an Auxiliary profile needs a version with this role. The records of an archive without one did not change, so a version without the role can read them. Its import check still compares the migrations, as for every release.
- An empty tracking provider meant the story model before, and nobody can tell now whether that was a choice. All campaigns that showed **Story provider** are therefore on **Default** after the upgrade and follow the Auxiliary model as soon as there is one. The deployment guide says so.
- A tracking provider that goes away leaves **Story provider** and not **Default**, so that no text starts going to an Auxiliary model unnoticed. That holds for a deleted profile and for one that is missing after an import.
- The choice is a column of its own beside the profile of the tracking provider, without a check between the two. An older version can then go on writing the profile when the migration is already applied.
- An older client sends an empty tracking provider for **Story provider**, and it is stored as that choice.
- A System Archive names the tracking choice only for a campaign on **Story provider**. The down migration refuses while there is such a campaign.
- Branches and transfers copy the campaign's choice. A System Archive carries it only when it is not **Default**, so that other campaign records keep their content. A profile that is missing after the import becomes **Story model**. A Campaign Archive does not carry the choice, as it carries no other provider.
- An older version ignores the choice. Its down migration refuses while a campaign is not on **Default**.
- An older version goes on with the story model of a queued picture prompt. It cannot read a character job that stored an Auxiliary model, so its down migration refuses while one is open.
- A character job still needs a story model to start, as before. The other tasks work with an Auxiliary model alone.
- With an Auxiliary model, a picture prompt has two tries, whatever number the campaign has set.
- A later task needs only a call of the resolver and its own check of the answer. If it belongs to a campaign, it has to name the campaign. If it is queued, it has to store what was chosen.
