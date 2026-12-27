# Campaign cast operations

## Discovery rollout status

Automatic discovery has passed the phase-04 legacy-surface acceptance audit. `CAST_DISCOVERY_ENABLED` defaults to `true` in runtime configuration, Compose and Swarm (see the [deployment note](deployment.md#tracking-r1-release-2)). It takes effect only while `CAST_EDITING_ENABLED` is also `true`. The worker and combined runtime roles process durable discovery jobs through a capacity-one optional lane when enabled. The API-only role does not run that lane. Accepted append and replacement commits enqueue discovery atomically using preparation saved outside the commit transaction. If preparation is unavailable, the story still commits with a failed discovery job labeled `admission_unavailable`. Lifecycle, coverage, retry controls, and physical-attempt limits are implemented. See the [acceptance evidence](../review/campaign-cast/phase-04-acceptance.md). Deployment remains an explicit operator action.

When discovery is enabled, API and worker text calls share PostgreSQL capacity leases. Apply migration `0109_text_provider_capacity` first. Set `TEXT_PROVIDER_CONCURRENCY` consistently on every API/worker replica (default `2`, range `1`–`1000`) and enable discovery consistently across those replicas; a replica with discovery disabled does not participate in this guard. The limit covers text/intent generation, including text preparation for illustrations, but not image or embedding requests. Waiting consumes the request deadline and does not reserve or dispatch a prepared physical attempt. Sequential fallback candidates retain the same capacity slot. Provider work holds no database connection for this guard.

Leases expire after the request deadline plus five seconds to recover capacity after process loss. Cancellation propagates to the transport and normal release waits for provider work to settle. This bounds live local leases; it cannot prove that a remote provider stopped processing after an aborted connection or crashed process. Rollback disables discovery and retains this operational table until all participating processes have stopped; leases are excluded from portable archives and carry no story content or credentials.

New discovery plans use the saved text-provider route and its exact qualified nonstream schema, a request deadline of 300 seconds or the provider profile's **Request timeout** when that is longer, and the provider's Maximum Output setting (smaller model or preset limits still apply). On an OpenAI-compatible profile the answer is also limited to 4,096 tokens, for jobs queued earlier as well. A reply cut off at the limit is logged as `cast_discovery_output_limited`. The same request is not sent again: that part of the turn is divided in two (logged as `cast_discovery_chunk_split`) and tracking continues. The turn fails with `output_limit` only when a part cannot be divided or is cut off twice; **Retry** allows another division. A reply in which the model [kept writing without a usable answer](../nexus-guide/providers/text.md#a-model-that-does-not-stop-writing) is logged as `cast_discovery_runaway_answer` instead, with `runaway` (`silent` or `repeating`), `model`, `outputTokens` and `characters`. It is not divided, because its text is not too long: the job is asked once more, by its story model if it has one, and then fails with `runaway_output`. The discovery job lease includes another 60 seconds for checkpoint and publication work. Existing frozen 30-second and 120-second plans remain valid. Capacity deadline expiry is reported as `provider_timeout`, rather than caller cancellation. Physical calls are recorded under operation `cast_discovery`, attributed to the source campaign and turn. Checkpointed responses survive worker interruption and are reused for publication. Disabling discovery prevents new claims and publication without disabling manual editing; it retains jobs and evidence for recovery. No relationship inference is enabled by this gate.

To recover an exhausted scan created under the old limits after deploying this fix, cancel it, preview the same range, and start a new scan. The new scan adopts cancelled jobs without saved output using its newly frozen settings. Completed work and paid checkpoints remain intact. Attempt counts are retained: an exhausted turn will still require **Retry** in the new scan's controls before another paid request is allowed. Retrying the original scan alone keeps its original frozen settings. No production scan is automatically restarted by deployment.

Phases 02–03 provide manual supporting-character APIs, history/backup integration, and the legacy Story cast editor. Generation context and optional history backfill have separate gates. The Characters revamp adds a shared workspace in both Story clients; see the [revamp verification record](../review/campaign-cast/revamp-acceptance.md) for current checks. See the [implementation specification](../superpowers/plans/2026-09-22-campaign-cast.md).

## Generation context gate

`CAST_CONTEXT_ENABLED` defaults to `true` in runtime configuration, Compose and Swarm (see the [deployment note](deployment.md#tracking-r1-release-2)). It takes effect only when `CAST_EDITING_ENABLED` and `CAST_DISCOVERY_ENABLED` are also true. Configure all replicas consistently. The capability applies to newly queued jobs for campaigns enrolled in Story Memory; Story Memory Off retains its compatible generation path. The [phase-05 acceptance audit](../review/campaign-cast/phase-05-acceptance.md) records deterministic Action/Story Direction proof and the shared test-bootstrap limitation; this flag has not been enabled in a deployment.

`CAST_EDITING_ENABLED` alone also changes the story prompt, for every campaign and with Story Memory off included: from R1c, a newly queued job for a campaign with a Starting Character cast row freezes the Point-of-View marker and sends the `pointOfViewSituation` block (see [Character tracking R1c Point-of-View context](#character-tracking-r1c-point-of-view-context)). Migration `0144_starting_character_cast_rows` backfilled that row for every campaign. From R1d the block also follows the campaign's Character tracking level: only a legacy campaign (no level) and **Track and use in story** get it (see [Character tracking R1d setting](#character-tracking-r1d-setting)).

Enabled jobs freeze cast authority with `generation-base-v4`, `story-v17-campaign-cast` and `current-continuity-v4`. Both Action and Story Direction include selected, source-linked cast records within existing context ceilings. User field corrections take precedence from their effective turn. Incomplete tracking is disclosed in private context, with stale dynamic fields omitted rather than asserted as current. Existing history remains available as dated evidence. The initial cast allocation is at most 3,000 tokens and 10% of available context; it does not increase campaign or provider budgets.

To roll back context injection for new jobs, set `CAST_CONTEXT_ENABLED=false` and restart/redeploy through the normal deployment procedure. Keep the compatible application version for in-flight jobs: their frozen cast capability and authority remain in force. Stored identities, evidence and edits are retained. Disabling discovery also prevents new jobs from enabling cast context, without clearing existing cast data. No relationship inference or automatic historical backfill is enabled by this flag.

## History scan rollout status

Phase 06 has passed its legacy-surface acceptance audit. `CAST_BACKFILL_ENABLED` defaults to `true` in runtime configuration, Compose and Swarm and requires editing plus discovery. With it on, the worker also starts scans by itself (see [Automatic reading of earlier turns](#automatic-reading-of-earlier-turns)). Configure API and worker replicas consistently. See the [phase-06 acceptance record](../review/campaign-cast/phase-06-acceptance.md).

Disabling this flag stops scan scheduling, claims, retries and publication while retaining saved checkpoints and applied cast authority. Forward discovery remains available when its separate gate is on. Expired scan leases release the campaign running slot when forward work needs it. Keep additive scan migrations 0110–0111 and their provenance; their down migrations reject removal while retained operational records exist.

Scan endpoints are under `/api/v1/campaigns/:campaignId/cast/scans`: POST `/preview` validates the range and estimates remaining chunk requests; POST the collection explicitly starts a scan; GET the collection returns the latest scan and `capabilities.castBackfill`; GET `/:scanId` returns progress. POST `/:scanId/pause` or `/cancel` with an empty object controls it; `/resume` takes an empty object or a new `requestBudget` (see [Unattended scans](#unattended-scans)). Preview/Start require `fromTurn`, `throughTurn`, `expectedBoundary`, and `idempotencyKey`; the server resolves ownership. An optional `providerProfileId` names the text provider profile for this scan; without it the scan uses the campaign's tracking provider, then its Auxiliary model, then the story text provider (see [Character tracking provider](#character-tracking-provider)). The preview reports the frozen `requestTimeoutMs`. Requests reject additional fields. Repeated identical Start keys retain the original scan without repeating provider preparation. Failed preparation leaves no scan, and a changed boundary returns conflict after preparation. Read and cancel remain available when editing/backfill are disabled. Cancellation keeps already applied characters and evidence. Estimates exclude possible retries and do not promise exact cost.

For an explicit failed-turn retry, POST `/cast/scans/:scanId/retry` with `turnNumber`, `expectedCastRevision`, `expectedBoundary`, and `idempotencyKey`. Progress supplies `firstFailedTurn` for the next failure. Retry reuses discovery retry generations and preserves completed chunks, parsed checkpoints, and prior physical accounting. Repeating the same key for that scan turn grants no additional allowance. A paused scan stays paused; a cancelled scan cannot retry. A retry authorized through a scan becomes scan-controlled work, including a reused forward failure. If the reused forward job lacked admission, retry uses the execution plan frozen at scan Start. No fresh provider metadata lookup occurs inside the retry transaction. An oversized source without a dispatchable job cannot be repaired by spending another provider attempt. If a scan stops at a turn that already exhausted forward discovery, use **Retry turn** inside the existing scan. The scan does not wait for it: it goes on with the later turns and lists the failed one. The initial scan can show a failure before making a new provider request. If the player instead retries the original job through character tracking, publishing its final chunk also clears that turn’s scan failure. A paused scan stays paused.

Pause is checked again at physical reservation and dispatch. Responses already dispatched may finish accounting and checkpointing. A pause before any dispatch requeues the job without spending an attempt; already dispatched calls retain their accounting and exhausted allowances remain failed. Resume retains the original execution plan and checkpoints.

### Automatic reading of earlier turns

Migration `0168_automatic_character_tracking` adds `text_model_checks` and `campaign_cast_auto_scans`. When it has nothing else to do, a worker looks every ten seconds for one campaign that tracks characters, was active in the last seven days and has turns before its coverage or turns whose tracking never started. It then checks the model and starts a following scan from the first turn that was not read to the newest one. One campaign is started at a time.

- **Model check.** OpenAI-compatible and native OpenAI models no longer need an entry in `TEXT_SCHEMA_VERIFICATION_FILE` for tracking. The server sends the synthetic narration of the endpoint check to the model and keeps the result for 30 days in `text_model_checks`, one row for each profile. A changed address, key, model or request setting needs a new check. An entry in the file still counts, and a direct OpenRouter model still needs one; an OpenRouter preset does not. Story, choices and every other operation keep their own rules. The log event is `cast_model_check`.
- **Runaway answers.** A checked model's runaway answers are counted in `text_model_checks.failures` of its passed check, and the count starts again after a week without one. From three on, `GET /cast/discovery` reports `runawayModel` (`model` and `answers`) for each campaign that the model tracks now, and the Characters page shows it. A new check, or another model in the profile, sets the count to zero. A model that only `TEXT_SCHEMA_VERIFICATION_FILE` vouches for, or an OpenRouter preset, has no row to count in, so only the log and the reason of a failed turn show the fault.
- **A model that fails** does not get the turns. `campaign_cast_auto_scans.problem` holds the reason, and the web app shows it as a sentence. The worker repeats the check after 2 minutes when the provider did not answer or its address is not allowed, and after 30 minutes otherwise, and waits twice as long after each failure, up to an hour or a day. **Try again now** in the web app, a scan preview and **Retry character tracking** repeat it at once.
- **`model_mismatch`** means that the server answered with another model name than the profile asks for. Tracking refuses such answers. Enter the exact name that the server reports as the profile's model.
- **API.** GET `/cast/scans` returns `automatic` (`state`, `untrackedTurns`, `problem`). POST `/cast/scans/automatic` with an empty object asks for the reading now, also in a campaign that was not active lately, and takes back an earlier cancel (202).
- **A turn that is too long** (more than 32 parts) is not sent. The scan records it as `source_requires_manual_scan`, and it no longer counts as unread until its text is corrected. Its characters have to be added by hand.
- **Stopping it.** Cancelling a scan sets `stopped` for that campaign. Setting the campaign's tracking to Off, or `CAST_BACKFILL_ENABLED=false` for the installation, stops it too.
- **Cost.** One request for each part of each turn that was not read. A campaign with a long imported story and a paid provider can cost real money. Set the flag to `false` before an upgrade if that must not start by itself.

To see what is planned: `SELECT campaign_id, stopped, problem, requested_at, next_attempt_at FROM campaign_cast_auto_scans`.

### Unattended scans

Migration `0158_cast_scan_unattended` lets a scan run for days without the user. The scan screen does not show these fields yet; they are in the progress response and the API.

**Failed turns.** A scan does not stop at a turn that fails. It records the turn with its diagnostic and goes on. When every turn has an outcome the scan ends `complete`, or `failed` if any turn failed. Progress lists up to fifty failed turns in `failedTurnList` (`turnNumber`, `diagnosticCode`); `failedTurns` is the full count. POST `/:scanId/retry-failed` with `expectedCastRevision`, `expectedBoundary` and `idempotencyKey` sends every failed turn again. A turn that is too large to send (`source_requires_manual_scan`) stays failed. A failed scan still blocks a new scan of the campaign: retry its turns or cancel it.

**Pause reasons.** A paused scan reports `pauseReason`:

| `pauseReason` | Cause | What resumes it |
| --- | --- | --- |
| `user` | The user paused it. | The user resumes it. |
| `provider_wait` | Three turns in a row got no answer from the provider. | The scan resumes by itself at `resumeAt`. The user can resume it sooner. |
| `budget` | The scan sent its request budget. | Resume with a larger `requestBudget`, or `null` for no budget. |
| `tracking_off` | The campaign's character tracking was set to Off. | Turn tracking on, then resume. |

**Provider outage.** Only `provider_timeout` and `provider_failed` count, and only when they follow each other; a turn that is answered resets the count. An answer that cannot be used (`invalid_output`) never makes the scan wait. The log event `cast_discovery_answer_refused` names the rule and the field that did not fit (`issues`), with the turn and the model, and no story text. An ID that is not one of the campaign's characters, for example that of a person of the world, does not make an answer unusable: it is ignored and the person is matched by name. The first wait is 60 seconds and each wait after it is twice as long, up to one hour. When a wait ends the scan sends one failed turn. If it is answered, the other turns that the outage failed are sent again and the scan continues. If not, the scan waits again. A turn is sent again this way at most five times in one scan; after that it stays failed until the user retries it. Each automatic retry is a new retry generation, so earlier requests stay counted. When the user resumes a waiting scan, all turns failed by the outage are sent again and the count starts over.

**Request budget.** Start accepts `requestBudget` (1 to 1,000,000). It counts the requests that were sent to the provider by the scan's own jobs, including retries (`requestsUsed`). A job that new-turn tracking queued and the scan only waited for is not counted. No turn starts once the budget is spent, and a turn in flight can send nothing more. Progress also reports `tokensUsed` and `reportedCost` in US dollars where the provider reported them.

**Story changes.** A rewind, a correction or a replaced turn no longer cancels a scan. Turns beyond a rewind leave the scan, a turn whose narration changed is scanned again, and every other turn keeps its outcome. A paused scan stays paused. A failed scan is queued again when it has a turn to send or its failed turns are gone. A scan is cancelled only when its whole range is gone.

**Following.** A scan whose range ends at the current turn follows the story (`follow`; send `follow: false` at Start to prevent it). When it has scanned its range it takes in the turns that were written meanwhile and completes only when it has caught up. Until then the tracking jobs of those new turns wait for the scan, so turns are read in story order. They also wait while the scan is paused; `waitingNewTurns` counts them. Cancel the scan to release them. A scan that ended `failed` or `complete` holds nothing, and nothing is held while `CAST_BACKFILL_ENABLED` is off.

**Scheduler cost.** Each worker poll runs one scheduler tick. A tick reads at most 25 pending turns and a fixed number of statements, whatever the size of the scan.

## What became of the facts

Each published part of a turn stores counts in `campaign_cast_discovery_receipts.validation_summary->'facts'`, by field: `proposed`, `recorded`, and `held` and `dropped` with the number for each reason code. Every proposed fact has one outcome. `not_recorded` means that no rule refused the fact, but nothing was stored, for example because a person dismissed it before. The log event `cast_discovery_facts` holds the same counts. Neither holds text from the story. Receipts from before this change have no `facts`.

`GET /api/v1/campaigns/:campaignId/cast/discovery` adds up the latest 20 turns in `recentFacts`, for all fields and for clothing. The field is missing while no counted turn proposed a fact. Turns that a scan read are not in it. The Characters page shows both lines with the tracking progress. Many dropped clothing facts explain why pictures keep the usual outfit.

```sql
SELECT f.key AS field, sum((f.value->>'proposed')::int) AS proposed, sum((f.value->>'recorded')::int) AS recorded
  FROM campaign_cast_discovery_receipts r, jsonb_each(r.validation_summary->'facts') f
 WHERE r.validation_summary ? 'facts'
 GROUP BY 1 ORDER BY 2 DESC;
```

## Enable and disable editing

`CAST_EDITING_ENABLED` defaults to `true` in runtime configuration, Compose and Swarm (see the [deployment note](deployment.md#tracking-r1-release-2)). After applying migrations through `0103_campaign_cast_lifecycle`, an operator who had turned it off enables it by setting it to `true` and restarting or redeploying the API through the existing [deployment procedure](deployment.md). `/api/v1/meta` exposes `capabilities.castEditing`; cast read responses also include this capability. No deployment was performed as part of implementation.

From R1c this flag also changes the story prompt for every campaign, Story Memory off included. With it on, each newly queued job for a campaign that has a Starting Character cast row carries the Point-of-View marker and sends the `pointOfViewSituation` block. Migration `0144` backfilled that row for every campaign. From R1d the campaign's Character tracking level narrows this further: an **Off** or **Track characters** campaign gets no marker (see [Character tracking R1d setting](#character-tracking-r1d-setting)). Every level still needs this flag. Jobs already queued keep the decision frozen in their marker.

Set the flag to `false` to stop new cast mutations. Reads and Campaign/System Archive preservation remain available. Keep stored authority and the additive schema in place; do not narrow historical-provenance constraints or delete tables as a feature rollback. The SQL down section only removes the operational boundary key and intentionally retains the widened provenance constraints. Older application versions without cast-aware archive support must not be used to export these campaigns.

## API contract

The server resolves the owner. Routes under `/api/v1/campaigns/:campaignId/cast` provide GET list, POST create, GET `/:characterId`, and PATCH `/:characterId`. Lists accept `query`, a UUID `cursor`, and `limit` from 1 to 50. Request bodies are limited to 64 KiB.

Writes require `expectedCastRevision`, `expectedBoundary` (turn number and timeline revision), and an `idempotencyKey`; edits also require `expectedCharacterRevision`. Read the current response before writing. Reusing an identical request returns its original receipt, even after another edit; reusing its key with different contents returns a conflict. On a stale-revision conflict, reread and reconcile rather than blindly resubmitting an old edit.

Create accepts a name, aliases, and a sparse profile. Edit supports name/aliases, `setOverrides`, `clearOverrides`, `pinned`, `ignored`, and `pointOfViewEligible` (from Phase 5; see [Character editor redesign point-of-view writer](#character-editor-redesign-point-of-view-writer)). Setting a field to an empty string deliberately overrides any discovered value; clearing that override restores the supported discovered value, or leaves the field unknown when none exists. Names are not identity keys, so two characters can share a name. There is no public delete operation.

Detail returns observations, current overrides, identity-event evidence, automatic attachments, and `unresolvedCandidateIds`. Writes to the Starting Character (the protagonist) are refused with one code, described after the table below; its profile is saved with its own route (see [Character editor redesign Starting Character profile](#character-editor-redesign-starting-character-profile)). Pin/ignore flags influence selection when the separate character-context gate is enabled.

| Response | Meaning |
| --- | --- |
| 404 `cast_not_found` | Missing or foreign resource |
| 409 `cast_revision_conflict` | Stale cast, character, or timeline boundary |
| 409 `cast_generation_active` | Queued, active, or recoverable generation prevents an authority edit |
| 409 `cast_idempotency_conflict` | Same key used with different input |
| 422 `cast_invalid_request` | Invalid contract or fiction value |
| 422 `cast_starting_character_fixed` | The Starting Character cannot take this action |
| 503 `cast_editing_disabled` | Operator gate is off |

Submitting a turn can also be refused because of the chosen Point-of-View Character. These come from the generation routes, not the cast routes. All are HTTP 422, and no job is created:

| Code | Meaning | What the player should do |
| --- | --- | --- |
| `pov_not_in_cast` | The id is not a character of this campaign | Choose another character |
| `pov_not_eligible` | The character is not marked as a Point-of-View Candidate | Turn it on in their profile, or choose someone else |
| `pov_character_unavailable` | The character was removed or merged. For a replacement, also when they did not exist at the turn before it | Choose another character. To replace such a turn, rewind first |
| `pov_game_mode` | The campaign is in Game mode, where only the Starting Character leads | Continue as the Starting Character |
| `pov_context_unavailable` | Story Memory or character context is off for the campaign or the installation | Turn them on, or continue as the Starting Character |

`pov_character_unavailable` is also the error code of a job that was already accepted; see [point-of-view switching](#character-editor-redesign-point-of-view-switching).

**Starting Character refusals.** A refused write to the Starting Character returns 422 `cast_starting_character_fixed`:

- Actions the Starting Character can never take:
  - Remove and Restore;
  - Merge on either side, including merge preview and a self-merge;
  - promotion preview and Promote;
  - a PATCH containing `ignored`, `name`, `aliases` or `pointOfViewEligible: false`, with or without other fields (`pointOfViewEligible: true` is a no-op; see [Character editor redesign point-of-view writer](#character-editor-redesign-point-of-view-writer));
  - an authored-profile request containing `ignored`, `name`, `aliases` or `resetIdentity`, with or without other fields.
- Writes that belong to its profile. Save them with the [starting-profile route](#character-editor-redesign-starting-character-profile):
  - a PATCH of other fields;
  - an authored-profile request of other fields;
  - draft preview;
  - an observation decision on a field outside the situation fields (Part 3b allows retract and restore on the situation fields only);
  - review detail confirm of a stable-field item (accept, and confirm of a situation-field item, are allowed from Part 3b).

Until Phase 9c, the second group returned `cast_protagonist_read_only` with an `editorDestination`. Both are gone.

## History and portability

Explicit identity review ignores aliases that repeat the proposed name. Attaching to a selected existing character can resolve pronoun-based identity evidence without a literal name in the quotation. This identity-only decision preserves the target's name and aliases; source integrity, ownership, current-history, instruction, and hypothetical-identity checks still apply. Attribute observations are validated separately under the existing stricter rules, and unsupported details remain pending. Automatic discovery and new-character creation still require name evidence.

`GET /api/v1/campaigns/:campaignId/cast/discovery` reports the independent discovery capability, forward enrollment start, contiguous tracked-through watermark, first gap, and unresolved identity count. The first eligible accepted source records enrollment; earlier history is not implicitly tracked. Missing or failed source revisions stop the watermark even when later sources completed. Automatic jobs run in turn order, and a job waiting for its automatic retry still holds later turns. A job that has failed for good does not: later turns keep being tracked, and the failed turn stays a reported gap until it is retried. The Characters screen counts failed turns in its headline and shows **Retry character tracking** beside it. Correcting a completed source withdraws its coverage until the replacement finishes; rewinding before enrollment clears it. Unresolved identity candidates do not themselves make successfully processed narration incomplete.

Migration `0107_campaign_cast_coverage` adds the enrollment start and backfills existing active discovery jobs. Enrollment and jobs are operational state excluded from archives; restored/branched/transferred authority does not imply historical discovery coverage. Branches and world transfers inherit an enrolled source's forward enrollment starting after the copied history. They do not copy jobs, leases, failures, or pending proposals, and do not initiate a history scan. Unenrolled sources remain unenrolled until their first eligible accepted turn. Rollback can disable discovery while retaining editing and recorded evidence. The migration's down direction drops only the enrollment column.

The legacy Characters panel displays this status and provides **Refresh characters**. Tracking-status failures leave saved characters accessible. The review screen (**Needs attention** since Phase 7b; the button was **Review character matches**) shows pending source quotes, a source-turn link, existing-character search and profile preview, and explicit attach/create actions. Eligible failed jobs expose **Retry character tracking**. A conflict requires refresh; provider recovery errors leave the same retry request available. Shared provider concurrency remains pending, so do not enable automatic discovery as a released feature yet. The old placeholder tracking fields were removed from the cast snapshot/list contract; consumers must read the dedicated status endpoint. No web-next UI was changed in this slice.

`GET /cast/candidates` accepts an optional UUID cursor and a limit of 1–50 (default 20). `POST /cast/candidates/:candidateId/resolve` accepts the standard expected cast revision, boundary, and idempotency key plus either `{ action: "attach", characterId }` or `{ action: "create" }`. It uses the editing capability. Source correction, a stale boundary, or active generation prevents a new application; matching receipt replay returns the original result while its source remains current. Unsupported identity evidence still fails validation. A valid identity can be saved even when some or all proposed attributes fail validation: only supported observations are applied, and `pendingObservations` records the original indexes and reasons for withheld details. The original proposal stays intact and pending. Applied identity decisions are recorded as source-backed mentions, preserving last-seen history and archive recovery without inventing profile facts or overwriting the main-character profile.

After partial resolution, the unfiltered candidate list includes `resolvedCharacterId` and projects only the withheld observations. The review screen requests `view=matches`, which excludes identities already attached or created and candidates explicitly linked to ignored cast identities before pagination. It does not hide unresolved people merely because they share a name. The default `view=all` retains access to pending evidence, and ignoring a character does not delete it; removing Ignore makes unresolved matches for that identity visible again. Pending-evidence counts may still include withheld details for a saved identity. Manual edits can record confirmed details; they do not silently approve or clear the pending evidence. The Characters detail inbox now provides explicit confirmation and dismissal; confirmation stores a user correction, while dismissal changes only the operational inbox. Existing pending candidates need no migration or new scan: after deploying the updated API and browser assets, reload matches and repeat the identity decision.

Rewind/undo removes cast edits and identities beyond the retained history boundary. Retained source-supported observations and explicit edits remain; discarded future edits cannot return when a new timeline reaches the same turn number. Branching remaps retained character, event, observation, and turn IDs into the destination campaign. Claims retain their speaker identities even when those identities are currently hidden.

Narration correction and accepted-turn replacement invalidate facts whose effective source revision/hash no longer matches. User overrides remain authoritative. Each boundary change advances a timeline revision so stale internal batches cannot recreate discarded state. The same transaction reconciles already-enrolled discovery sources: discarded or changed sources lose their jobs and pending candidates; changed retained narration is queued with its frozen admission. Unchanged retained sources advance to the new timeline while preserving published chunks, parsed checkpoints, retry counts, and failure status. Active leases are revoked. No new source is enrolled by this reconciliation, and disabled workers remain disabled.

Cross-world transfer retains historical origins and effective narration corrections. Campaign imports remap IDs and bind ownership to the server-resolved destination owner. If the source world is absent from a Campaign Archive, `historical_world` stores provenance without claiming that the source entity belongs to the destination world.

Campaign Archives and System Archives embed version 1 cast authority: identities and retained events/evidence, including blanks, flags, and overrides. They omit projection caches, operational receipts, provider payloads, and leases. Import validates bounds, chronology, and references before writing, then rebuilds projections. Old archives without cast remain valid; unknown newer cast versions fail explicitly. Archive preservation does not depend on the editing gate.

## Verification and recovery

The Characters panel exposes **Scan earlier story** when backfill is enabled or a prior scan exists. Preview a continuous accepted-turn range before Start; the preview reports the selected model, estimated requests and already completed turns. Estimates exclude retries and are not price quotes. The open panel updates scan progress and automatic tracking counts every four seconds. Inside its campaign a requested scan gets the next eligible job ahead of the automatic backlog after any current lease finishes. Between campaigns the job that has waited longest runs first. Matching automatic work is reused. Pause/Resume controls new scan dispatch, and Cancel stops remaining scan work while retaining applied characters. Retry failed turns through the scan controls so progress and physical-call accounting remain atomic. Earlier history outside the selected range remains untracked. Pending character matches require separate review.

Discovery recognizes both playable characters and character/person/NPC entities from the campaign's pinned world version. It sends source-relevant identities plus the protagonist, capped at 24 entries and 2,000 estimated identity tokens; the complete captured roster remains available for identity validation. Hints contain short complete fiction values only. Ambiguous names or conflicting world IDs require explicit review instead of automatic merging. This selection affects extraction only; generation-context integration remains phase 05.

Automatic discovery allows two physical provider dispatches per job/source chunk across fallback routes, worker reclaims and the change from the [Auxiliary model](#character-tracking-provider) to the story model. Unknown dispatched outcomes consume the allowance; unsent reservations and checkpoint publication do not. Later chunks receive their own allowance. When a part is divided after a cut-off reply, the first half has one dispatch left and the second half has two. Migration `0108_campaign_cast_discovery_retry` supplies explicit retry generations and idempotent receipts, preserving prior accounting while granting a fresh two-call allowance. It also preserves completed chunks and saved output. Use `POST /cast/discovery/:jobId/retry` with `expectedCastRevision`, `expectedBoundary`, and `idempotencyKey`, or the legacy Retry button. Repeating the same request returns its original generation. Existing frozen admission is retained; admission-unavailable jobs prepare the models of the campaign outside the write transaction and revalidate before queuing. Recovery failures return 503 without modifying the failed job. Do not reset attempts or generations directly in the database. Down migration rejects nonzero retry generations; disable discovery for operational rollback. Retry receipts are operational and excluded from archives. Shared provider concurrency is described in the rollout section above. An exhausted allowance currently surfaces through the generic discovery provider-failure diagnostic.

See the [revamp verification record](../review/campaign-cast/revamp-acceptance.md) for current evidence and verification limits; the [phase 02 handoff](../review/campaign-cast/phase-02.md) records the earlier release. Cast projections are rebuilt from retained authority and revalidate source narration on reads. Accepted turns and user edits remain the recovery sources; do not repair a disagreement by rewriting the cached profile directly.


## Characters revamp and automatic matching

Apply additive migrations `0117_cast_attachment_metadata`, `0118_cast_detach_review`, `0119_cast_detail_decisions`, and `0120_cast_workspace_revision` before using the revised clients. `CAST_AUTO_MATCH_ENABLED` defaults to true from Phase 7a of the character editor redesign (it was false before) and requires editing and discovery. Configure it consistently in the combined role or both Swarm services. It is the installation ceiling: while it is effective, each campaign chooses its matching; see [Automatic when confident](#character-editor-redesign-matching-writer). New admissions freeze `confident_v3` with `cast-discovery-prompt-v3`, or `strict` with `cast-discovery-prompt-v1`. Nothing new is admitted under `unique_name` with `cast-discovery-prompt-v2`; jobs already frozen with it still run. The output protocol remains `cast-discovery-v1`.

Turning off only auto-match makes every new admission `strict`. Already admitted jobs retain their policy and can drain. Turning off discovery stops claims/publication under the existing gate. Editing, source history, and **Not this person** (the undo of an Automatic match, in **Matched automatically** and on the character's page) remain available when editing is enabled. Ambiguous names, competing aliases, and uncertain details still require review. An automatic identity association does not establish physical presence.

Undo appends a detach event; it does not erase a character or rewrite accepted turns. Durable attachment metadata carries the source ranges and affected observations. The inbox reconstructs an identity-only review item from retained valid narration when the original extraction candidate has expired or was omitted from an archive. This requires no provider request. Source correction invalidates evidence, and rewind replays only decisions retained at that boundary.

The combined review inbox requests `view=review` and distinguishes dated observations from user corrections. An `accept` detail decision takes the unchanged, eligible value from the stored proposal, checks the retained narration, and records a fact with its source turn, revision, paragraph, quote and hash. The receipt links the resulting observation; retrying the same request cannot append it twice. Existing `confirm` requests retain override semantics, including intentionally blank values. Existing overrides are not reinterpreted. Dismissing adds no fact. Earlier clients can continue requesting `matches` and `details` without receiving the new eligibility field.

To keep automatic matching off for the whole installation, set `CAST_AUTO_MATCH_ENABLED=false` on the combined runtime or consistently on API and worker replicas before upgrading; [Automatic character matching](instance-settings.md#automatic-character-matching) says how each settings mode behaves. A change applies to newly admitted work. It does not clear old inbox items or change frozen scans; remaining ambiguous identities still need review. No deployment change or historical scan is implied by installing the review interface.

Dismissals suppress matching observation content from the same turn and narration revision across retained review proposals, including a repeat scan. A changed observation or narration can be reviewed again. Workspace diagnostics report retained identity decisions and confirmed or dismissed fields as aggregate counts capped at 10,000; they include no names or quotations.

Character text references are recorded without a provider call after accepted narration and narration corrections. A campaign with a Character tracking level records them while editing is on and the level is not `off`. A legacy campaign (no level) records them only while `CAST_AUTO_MATCH_ENABLED` is effective, so the new default starts them for legacy campaigns too. They cover names, aliases and Learned aliases, not name parts, and never the Starting Character. **Last mentioned** is textual recency; **last observed** remains established evidence. Neither alone claims current location or presence. Optional mention failures roll back to a savepoint and do not reject an accepted story.

Pending review decisions are scoped to the campaign, source turn, narration revision and proposal. Identity dismissal suppresses that discovery; detail dismissal suppresses only that detail through identity resolution and repeat publication. A corrected source or new turn may appear again. **Dismissed** lists decisions made by the journal workflow and provides **Undo**; legacy dismissals remain effective but are not recoverable through that list. A stale or changed-source write must be refreshed before retry. Read capability is exposed separately from write availability, and editing and compatible readers determine whether writes are available. Removal and restoration remain controlled by the existing lifecycle capability; the character sheet explains when they are disabled.

These operational decisions and their receipts are excluded from archives and branches, so their copied histories may be reviewed anew. They do not delete source turns or accepted character facts. Stage B fact retraction is separate and is not activated by this review workflow. See the [dismissal acceptance record](../review/character-review-dismissal-and-retraction-acceptance.md).

Cast archives now export version 2. Readers accept legacy version 1 and reject unknown newer versions. Branch, transfer and import remap attachment events, source ranges and observation IDs. Operational discovery jobs, inbox dismissals and receipt queues are not portable; confirmed overrides and undo authority are portable. Imported history creates no paid scan automatically. New discovery or an explicit scan may present previously dismissed evidence again.

Back up before rollout and deploy compatible readers before enabling new writers. A v1-only binary is not a safe rollback target after v2 authority exists. Keep additive migrations and use the v2-aware binary with gates disabled for rollback. Production enablement, a copied-campaign canary, historical scanning, and live provider verification remain separate operator work; this implementation does not perform them.


Workspace status uses a scoped revision token to reuse unchanged projections. Candidate/job/authority changes invalidate the cache through database triggers; unchanged polling does not hash narration or project the full roster. The token is operational and not exported.

## Unified character reader rollout

Deploy compatible API, worker, archive, rewind, branch and transfer readers before enabling any new character writers. For Compose update the combined runtime and complete its migrations before activation. For Swarm update every API and worker replica and verify convergence before activation; do not mix older readers with new writes. Unconfigured upgrades keep starting-cast presets disabled. Disable the effective presets setting to stop new automatic seeding; retain compatible readers for existing seeds and cast edits. Frozen discovery hints remain attached to admitted jobs, while older snapshots without hints continue under their original rules.

Migration 0131 records the selected protagonist's source World for new campaigns and carries it through branches, transfers and current archives. Existing campaigns whose source cannot be proven keep an unknown source; matching roster IDs remain reserved for the protagonist. Rehearse an upgrade with existing campaigns and archive restoration before enabling new writers, and verify the selected World identity after cross-world transfers and return to the source World.

Saving the new settings can make the complete stored policy unreadable to older binaries. Publishing a Supporting or Both roster also prevents safe rollback to readers that assume every roster member is selectable. A first v3-only cast value requires v3 readers even after presets are disabled. Lifecycle writes are a separate release and require v4 readers even for campaigns without presets. Before crossing each boundary, rehearse import, replay, rewind and recovery on disposable data and retain a verified recovery set. Returning to an incompatible binary requires a pre-boundary restore and accounting for intervening writes.

**Context preview** is an explicit estimate from the shared generation planner over current campaign authority, prompt overrides, and Story Memory policy. It does not call a model or initiate retrieval/discovery. Character context is reserved before optional Chronicle candidates, so preview does not need an embedding request. Continuity review uses the same request-budget estimator and separate reviewer cap. When compatible settings are saved locally from a prior admission for the same unchanged provider profile and selection, preset and reviewer requests use the shared frozen serializer. A preset or custom reviewer without compatible saved settings reports unavailable. Direct models without saved routing use configured limits. Final provider routing, verified output format, action assessment and later state changes can alter selection; the UI discloses this estimate. Story Memory Off and disabled character context report their reasons. The preview is not a historical audit of a completed turn.

## Phase 6 lifecycle release

Deploy the v4-capable application image and migration `0132_campaign_cast_promotion_receipts.sql` with `CAST_LIFECYCLE_ENABLED=false`. Verify the API, worker, import CLI and recovery image all accept v4. Exercise a campaign with presets disabled, export and reimport its first Remove event, and verify restoration, rewind and copy from that archive before enabling writes. The deployment runbook records the reader matrix and rehearsal. [Deployment and rollback](deployment.md)

After verifying readers, open **Settings → Characters and AI Authoring**, enable **Character editing** and **Character merging**, and save the section. In local single-user mode, choose **Apply saved settings and restart**. In managed database mode, the deployment policy and the application roles’ environment must permit both features before the operator activates the saved revision. Environment-only deployments enable both with `CAST_EDITING_ENABLED=true` and `CAST_LIFECYCLE_ENABLED=true` and restart the application roles. The gate is independent of character presets. Turning it off blocks new merge, undo, remove, restore and promotion requests. Operators can still browse removed characters through the Removed filter, and those identities continue to reserve their names and aliases. Existing v4 journals still require the compatible readers.

The first v4 lifecycle write is a rollback boundary. To restore an older binary, restore the pre-boundary recovery set and account for every later write. Promotion receipts are operational retry records scoped to the owner, destination draft and idempotency key. Replaying a completed request returns its stored result. Campaign rewind affects the lifecycle journal and preserves the promoted world draft revision.

## Deployment model for character presets

Rolling deploys are not supported for this feature. Replace every API, worker and import node at once, so no older reader sees a settings snapshot, roster or cast event it cannot parse.

## Character tracking R0 readers

Release R0 of [character tracking](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md) ships readers only. No API, worker or UI path creates any of the values below, so a deployment that runs R0 behaves as before for every campaign. See [ADR 0046](../architecture/0046-point-of-view-character-per-turn.md) for the Point-of-View Character decision.

**Migrations 0136-0139** are additive:

- `0136_cast_tracked_fields` widens the `campaign_cast_observations` field CHECK to the tracked-field list (`state.status` and structured `appearance.*` sub-paths) and adds a CHECK on the `state.status` value (`alive`, `dead`, `missing` or `departed`). The rest of cast archive format v6, the `set_automation` command and the optional `automation` value on characters, is a TypeScript schema change with no migration. Read schemas use the tracked fields; write schemas keep the earlier field list. The archive does not enforce which situation fields the Starting Character may record; that is a writer rule for R1.
- `0137_turn_pov_character` adds `turns.pov_character_id` with no foreign key. It is carried through branch, transfer, Campaign Archive and System Archive. The System Archive emits it only when non-null.
- `0138_cast_character_photos` adds `campaign_cast_character_photos`, one row per photo link with history: each row has its own id, a `set_at` and a nullable `superseded_at`, and a partial unique index allows at most one current row (`superseded_at IS NULL`) per character. Cast `current` and `detail` views read the current link only. Branch and transfer copy every row, current and superseded, and the Campaign Archive and System Archive `castPhotos` block carries them all as records with `setAt` and an optional `supersededAt`. Import refuses two current links for one character, overlapping history, and timestamps that would lose nonzero precision in PostgreSQL. Additional fractional trailing zeroes are accepted. `set_at` and `superseded_at` keep microsecond precision.
- `0139_campaign_character_settings` adds the campaign columns `character_tracking` (nullable; null means a legacy campaign), `auto_flesh_out_new_characters` and `auto_photo_new_characters`. They appear in the campaign summary and sync, and are copied on branch and transfer. Both archives emit them only when they differ from the defaults. No R0 path sets them: `character_tracking` stays null and both auto flags stay false (since `0169` the portrait flag defaults to true), unless an imported archive carries non-default values.

**World photo references.** World content accepts an optional `photoAssetId` on playable characters and cast seed profiles, but R0 has no writer for it and does not carry it through the Campaign Archive:

- World create and standalone world import strip incoming assignments. Draft saves preserve existing bound photos by roster character ID, including when an older client omits the photo field. Publishing preserves those links. Deleting a character removes its photo link with it. R0 to 10c refuse a draft save that would change a remaining character's photo, set it to null or remove the `world_version_asset` binding it still needs; the failure is `invalid_transition` with an issue of code `photo_change_unsupported` naming the character. Release 10d accepts a change to a picture that the owner may use in this world, and refuses another one with the code `photo_unavailable`. A stored link that no `world_version_asset` binds is not authority and is dropped on save and publish, as before.
- Campaign Archive import strips world roster photo assignments from the embedded world content and campaign character snapshot. Historical cast receipt photos, including seed-profile references, travel with the archive asset inventory and use the destination asset IDs on restore. A receipt carrying one of these references requires cast format v6.
- The System Archive export emits a playable character's `photoAssetId` only when the same world version binds that asset as a `world_version_asset`. Otherwise it omits the key. System Archive import checks the same binding. A photo in the frozen campaign character snapshot is exported only when it resolves to a world-version asset in the character's source world, including after campaign transfer. Otherwise the export omits the key from that campaign's record instead of failing the backup. Import refuses a snapshot photo it receives that is not bound that way.

**Cast state after rollback.** Current and detail reads overlay the Starting Character's recorded situation on the authored profile. Seeded characters retain authored appearance and expose eligible tracked facts. Death persists across automatic supersession until reviewed or its source is invalidated or retracted. Stored proposals on newer fields remain readable in the review inbox. R0 can dismiss them and continues to gate confirmation and acceptance on writer support. Details on fields R0 itself writes keep their earlier rules, so dismissing a fixed authored field of a seeded character is still refused with `cast_fixed_field_override`. Merge preview and commit agree: both reject with `cast_merge_invalid` a merge that would need an unsupported tracked-field resolution, and a newer-field observation held only by the source travels with the merge as an observation.

**Other readers.** The story-only protocol schema accepts `story-only-v1` and `story-only-v2`; R1a writes `story-only-v2` for new Story Direction jobs and migration `0143_story_only_v2` widens the database CHECK constraints to accept both values. Campaign Archive validation accepts cast archive format v5 and v6 from one shared supported-version list.

**Archive compatibility.** New blocks and keys are emitted only when non-default. An R0 archive of a campaign that uses none of the new data stays readable by pre-R0 importers, and its campaign payload stays version 5, byte for byte. When a turn Point-of-View Character id, cast photos or a non-default character setting is present, the Campaign Archive campaign payload is version 6 (the same conditional bump as the cast block's format v6). R0 reads payload v4, v5 and v6, and refuses those fields under v4 or v5 with a 400 `archive-format-unrecognized` whose diagnostic is `campaign_archive_character_tracking_version_invalid`. Pre-R0 importers refuse payload v6 as an unrecognized format rather than dropping the data. In the System Archive the same fields are new keys on strict campaign and turn records, so a pre-R0 importer refuses them with a schema error. Archives that carry format v6 cast data, a turn Point-of-View Character id, photos or non-default settings need R0 readers. Unknown newer versions fail explicitly with a `*_version_unsupported` error, which the Campaign Archive routes return as a 400 `archive-version-unsupported` that names the code. A malformed cast, Point-of-View or photo block returns a 400 `archive-format-unrecognized`.

**Down migrations.** The down migrations for 0136-0139 refuse to run when data would be lost. The 0136 down migration checks the observations and the cast event journal. It refuses while any journal batch holds one of these:

- a Starting Character situation override or clear, including edits on fields introduced before v6
- a `set_automation` command
- an `observe`, `override` or `clear_override` command on a field outside the earlier field list
- a receipt whose character carries `automation`, a photo, a seed profile `photoAssetId`, a `state.status` field source or a profile field outside the earlier list

Importing an archive into R0 is itself a rollback boundary for that installation when the archive carries any of the following, because the down migrations then refuse:

- format v6 cast data
- turn Point-of-View Character ids
- cast character photos
- non-default campaign character settings

To roll back after such an import, restore a recovery set taken before the import and account for later writes; do not delete data to force a downgrade.

**Rollback boundary.** No writer exists in R0. The first R1 writer is a rollback boundary: before enabling it, replace every API, worker and import node with R0 readers and verify none of the older images remain. Rolling deploys are not supported; see [Deployment and rollback](deployment.md#character-tracking-r0-reader-rollout-and-rollback).

## Character editor redesign readers

Phase 2 of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) ships readers only. No API, worker or UI path creates any of the values below, so a deployment that runs it behaves as before for every campaign. The one exception is an imported archive that already carries them.

**Migration 0142.** `0142_campaign_character_matching` is additive. It adds `campaigns.character_matching` (text, nullable, CHECK `confident_v3` or `strict`; NULL means the installation decides) and `campaigns.non_character_rules` (jsonb array, NOT NULL, default `[]`). The values appear in the campaign summary and sync, and branch and transfer copy them. Nothing in this release sets them. Cast v7, the three new journal commands and the world `pointOfViewEligible` field are TypeScript schema changes with no migration.

**Archive compatibility.** The readers accept these shapes:

- Cast archive `formatVersion: 7` carries the `set_point_of_view_eligible`, `learn_alias` and `forget_alias` commands and the projection fields `pointOfViewEligible` and `learnedAliases`. The cast block stays at version 6 or lower when none of them is present.
- Campaign Archive payload version 7 carries the matching setting and Non-character rules. The payload stays at version 6 or lower, byte for byte, when the setting is null and the rules are empty.
- System Archive world rosters and character snapshots accept `pointOfViewEligible`. Campaign records accept `characterSettings.characterMatching` and `characterSettings.nonCharacterRules`, written only when non-default.
- An older binary refuses these archives instead of dropping data. It rejects cast format v7 and campaign payload v7 as unsupported versions, and its strict System Archive schemas reject the new keys. A newer unknown version fails with the existing `*_version_unsupported` code.
- Cast archive `formatVersion: 7` also carries these Starting Character shapes: an Automatic match attachment and its `detach`, `retract_observation` and `restore_observation` of its turn facts, and `pin`. `castArchiveNeedsV7` raises export to v7 when any appear. From Part 3b, retract, restore and detach on the Starting Character are live writers; pin still has none (Phase 8), so only imports can produce it.
- Fixed export bug: before this release, a campaign holding an Automatic match on the Starting Character failed to export, because discovery publication wrote an attachment that validation refused. It now exports as cast archive v7 and re-imports to the same projection. Rolling back past this release to an older binary brings the failure back for every campaign with an Automatic match on the Starting Character, which live discovery keeps creating: that campaign's Campaign Archive export fails, and so does its owner's whole System Archive export.
- The Starting Character is always a Point-of-View Candidate and its value is never stored, so a stored `set_point_of_view_eligible` for it is refused on import.

**Held work after rollback.** This describes the Phase 2 to Phase 6 binaries ("this reader binary"). From Phase 7a on, `confident_v3` discovery runs and is not held. From Phase 8a on, switched generation jobs run and are not held. After a rollback from a binary that writes these shapes to this reader binary, this binary never runs work frozen by the newer binary, and never fails it or charges it an attempt:

- Cast discovery and history-scan jobs frozen with identity policy `confident_v3` (prompt `cast-discovery-prompt-v3`) stay `queued`. This binary does not claim them, and a later automatic job in the same campaign waits behind a held one so turns stay in order. Discovery itself refuses `confident_v3` with `cast_identity_policy_upgrade_required`. A held job runs once a binary that writes `confident_v3` is deployed again; to unblock the campaign sooner, cancel the scan.
- A generation job parks as `recoverable` with error code `story_memory_policy_worker_incompatible` and the diagnostic `prompt_protocol_upgrade_required` when its frozen input has any of these:
  - Story Memory protocol `story-v20-point-of-view`, which a newer binary always pairs with context policy `current-continuity-v10` or `current-continuity-v11`
  - base identity `generation-base-v5`
  - a `context_options.pointOfView` whose `characterId` is not null. A `pointOfView` of `{ "characterId": null }` with an older Story Memory protocol and base identity does not park the job; it runs.
- A parked generation job does not run again, on this binary or on a newer one. Retry refuses `story_memory_policy_worker_incompatible` on every binary, and nothing re-runs a `recoverable` job automatically. Its input stays intact, but it blocks new turns, player settings updates and cast scans in its campaign until the player discards it. The only recovery is the diagnostic's own action, `discard_and_reenqueue`: discard the job and submit the turn again. A turn submitted again on this binary loses the Point-of-View Character the player chose.
- This binary ignores a campaign's stored matching setting. A campaign set to `strict`, for example, gets the installation's identity policy for new discovery jobs, which may be `unique_name`. The stored value is kept and takes effect again once a binary that reads it is deployed.

**Down migration.** The 0142 down migration raises `campaign matching settings in use` while any campaign has a non-NULL `character_matching` or a non-empty `non_character_rules`. Do not delete data to force a downgrade. Cast v7 journal commands live in the cast event journal and have no migration, so the down migration does not see them; restore a recovery set taken before the first writer instead.

**Rollback boundaries.** No writer exists in this phase. Each of these phases ships the first writer of a shape listed above, and each is a rollback boundary:

- Phase 4: world `pointOfViewEligible`.
- Phase 5: cast `pointOfViewEligible`.
- Phase 7a: `confident_v3` admissions, the per-campaign matching setting, Non-character rules and Learned aliases.
- Phase 8: the Point-of-View job input, the new context policies, `story-v20-point-of-view` and `generation-base-v5`.

Before enabling any of them, replace every API, worker and import node with a binary that has these readers and verify no older image remains. After one ships, roll back only by redeploying a binary that has these readers, never an older one. Rolling deploys are not supported; see [Deployment and rollback](deployment.md#character-editor-redesign-reader-rollout-and-rollback).

**Phase 4 is the first world `pointOfViewEligible` writer, and a rollback boundary.** The world editors in Nexus and web-next now show **Available as point of view** in Identity and write `pointOfViewEligible` on a roster entry, but only when the author changes the checkbox, so a world nobody edits keeps its bytes. World create, draft update and authoring apply store the value a request carries; a request that omits the key keeps the value stored for that roster id, and a new entry without the key stays without it, so the readers' default applies. Archive and standalone world imports are unchanged. After the first such save, a world draft or version can carry the field, and a binary older than the Phase 2 readers still reads it but cannot export it: that owner's System Archive export fails, both for the world roster and for the character snapshot of any campaign created from such a world, and no read error warns the operator first. Roll back only to a binary that has the Phase 2 readers (never an older one). Importing a System Archive that carries the field into a binary older than Phase 2 is refused; importing it into a binary that has the readers is the boundary there. Before deploying this release, replace every API, worker and import node with the Phase 2 readers and verify no older image remains; see [Deployment and rollback](deployment.md#character-editor-redesign-world-editor-writer-rollback-boundary).

Importing an archive into this binary is itself a rollback boundary for that installation when the archive carries any of the following, because an older binary cannot read them and down migration 0142 refuses while the settings are in use:

- cast format v7 data: the three new journal commands, `pointOfViewEligible` or `learnedAliases`
- cast format v7 Starting Character shapes: an Automatic match attachment and its `detach`, `retract_observation` and `restore_observation` of its facts, and `pin`
- a non-default campaign matching setting or Non-character rules
- a world roster or character snapshot `pointOfViewEligible`

An older binary cannot parse v7 journal commands, so cast projection and generation for that campaign break. The Starting Character shapes fail differently. A binary older than this release still reads and projects them, so projection and generation keep working, but it cannot export them. That campaign's Campaign Archive export fails, and so does its owner's whole System Archive export, which exports every campaign's cast. To roll back after such an import, restore a recovery set taken before the import and account for later writes; do not delete data to force a downgrade.

## Character editor redesign Starting Character writers

Phase 3 Part 3b of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) is the first release in which the cast API writes to the Starting Character beyond State Edits. Part 3a (the readers, the `cast_starting_character_fixed` code and the v7 export fix) is described under Character editor redesign readers above. Part 3b adds no migration and no new persisted shape: every value it writes is one the Part 3a readers already accept.

**Newly allowed for the Starting Character:**

- **Retract and restore** an Observation on a situation field (`state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status`; `CAST_POV_SITUATION_FIELDS`). The projected situation falls back to the next fact, or to unknown, and restoring the fact brings it back. An observation on any other field is refused with `cast_starting_character_fixed`. An unknown or detached observation id returns `cast_invalid_request`, as for other characters. The detail read's `observationDecisionStatus` reports a situation fact as `eligible`, or `retracted` once retracted, so clients can offer Retract and Restore; a fact on any other field stays `read_only` with reason `protagonist`.
- **Accept** of a pending review item (not a Profile Edit Proposal), as an Observation.
- **Confirm** of a situation-field review item, as a State Edit. Confirm of a stable-field item returns `cast_starting_character_fixed`, so no cast override that the validator refuses is written.
- **Undo of its State Edits.** This was already allowed by the R1b writer.
- **Detach** (undo) of an Automatic match attachment. The match's Observations leave the projection and the identity returns to review as an identity-only candidate. The Starting Character's profile and profile revision are never touched. The Starting Character has no identity or seed event, so detach has nothing else to target. A detach of any other event, or a repeated detach, returns `cast_invalid_request`, as for other characters. Detach is written only through the detach route; the generic batch port refuses it.

The review candidate listing now offers accept for the Starting Character, and confirm only on situation fields. Profile Edit Proposals (R1b) keep their path: confirm or dismiss only.

**Still refused.** Remove, Restore, Merge, Promote, Ignore and name or alias changes return `cast_starting_character_fixed`, and so does every other refused write. Behaviour for Discovered, Added and Starting Cast characters is unchanged.

**Rollback boundary.** Part 3b is the first release that writes retract, restore and detach on the Starting Character, and it is a rollback boundary. After it ships, roll back only to a binary that has Part 3a, never an earlier one. A binary older than Part 3a still reads these journal shapes but cannot export them, so that campaign's Campaign Archive export and its owner's System Archive export fail; see [Deployment and rollback](deployment.md#character-editor-redesign-starting-character-writers-rollback-boundary). Do not delete data to force a downgrade.

## Character editor redesign point-of-view writer

Phase 5 Part 5b of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) is the first writer of the cast `pointOfViewEligible` value, the `set_point_of_view_eligible` journal command (cast format v7). The Phase 2 readers already parse, project, archive and import it. It adds no migration.

**PATCH field.** `PATCH /api/v1/campaigns/:campaignId/cast/:characterId` accepts `pointOfViewEligible: boolean`, with the usual `expectedCastRevision`, `expectedBoundary`, `expectedCharacterRevision` and `idempotencyKey`. It counts as a change on its own.

- For any character except the Starting Character, the value is stored as `{ "kind": "set_point_of_view_eligible", characterId, value }`. The cast revision and the character revision each go up by one, and the detail's `character.pointOfViewEligible` shows the value.
- Cast rows written before this release have no value and read as `false`, except the Starting Character.
- While a generation is queued, active or recoverable, the write is refused with 409 `cast_generation_active`, like other edits. A stale fence gets 409 `cast_revision_conflict`.

**Starting Character rule.** The Starting Character is always available as point of view (D-R13). Its value is never stored, and readers treat it as `true`.

- `pointOfViewEligible: false` is refused with 422 `cast_starting_character_fixed`, with or without other fields.
- `pointOfViewEligible: true` alone is a no-op. It returns the current detail, stores nothing and leaves both revisions unchanged. Sent with situation State Edits, it is dropped and only the State Edits are stored.

**Seeding.** Two user-started seeds copy the world value: campaign creation, for each Starting Cast Character, and **Add from world**, for the character it creates or seeds. The copied value is the world entry's stored `pointOfViewEligible`, or else the default: `true` for a `playable` or `both` entry and `false` for a `supporting` one. The command is written only when the value is `true`, so Add from world from a `supporting` entry leaves an existing character's stored value as it is. Discovered and Added Characters start unchecked, including world characters seeded later by review or discovery publication.

**Client.** The character page shows **Available as point of view** in Identity, read-only until the section is opened with **Edit**. It saves with the section through this PATCH, sent only when the value changed; Cancel reverts it and Undo restores the saved value. A Starting Cast Character's Identity save writes its authored-profile fields first, then this PATCH fenced to that write. A 409 keeps the section edit and offers *Compare latest*. It is checked and locked for the Starting Character, also when Cast editing is off. Game campaigns hide it and keep stored values.

**Rollback boundary.** After the first write, roll back only to a binary that has the Phase 2 readers, never an older one. A campaign-creation seed written by an older binary and retried by this one under the same idempotency key gets `cast_idempotency_conflict`: see [Deployment and rollback](deployment.md#character-editor-redesign-point-of-view-writer-rollback-boundary).

## Character editor redesign matching writer

Phase 7a of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) turns on confident matching ([ADR 0048](../architecture/0048-confident-character-matching.md)). It adds no migration. It is the first writer of identity policy `confident_v3`, the `learn_alias` and `forget_alias` journal commands, and `campaigns.character_matching` and `campaigns.non_character_rules`.

**Release it together with Phase 7b.** Phase 7a switches automatic matching on, but the apps get the **Always ask** control, the **Matched automatically** feed, the rule list and the Learned alias list in Phase 7b (see [Matching screens](#character-editor-redesign-matching-screens)). Until then the API is the only way to reach them. Phase 7a can be merged and tested alone; do not deploy it to production alone.

**Rules.** Under `confident_v3`:

- **An exact name or alias** of one person attaches when the model names that person. Under fact policy `outfit_v3`, the exact name is enough when the model leaves out the ID. Aliases include Learned aliases. The exact-name rule ignores world characters that are not in the cast. A match on a removed character is held: nothing is attached, and publication stores no review item for it.
- **A leading "the"** makes no difference when nobody has the exact name: "The lampman" matches the name or alias "Lampman", in the cast and in the world, and the other way round. All matches must be one person, and nobody else in the cast or the world may have the word in a name ("Old Lampman"). Otherwise the exact name is needed. It is also needed for "a lampman", who may be somebody new, and for a role phrase such as "the guard". The suggested answer in the review list follows the same rule: with an "Old Lampman" around, "The lampman" is offered as "Lampman" but not preselected.
- **A Learned alias of one word** ("Vane", "Fox") that is not also the person's name or authored alias has the name-part protections below. It goes to review when anybody else in the cast or the world has the word in a name, when the passage holds it in a longer name, or when it does not stand alone. An ordinary word such as "father" also matches in lower case, but not as somebody's relative ("Mara's father") or title ("Father Corin"). Learned phrases ("your father") match like a full name.
- **A name part** attaches when it is one word, is the first or last part of exactly one person's name and belongs to nobody else. The check covers the whole cast, including ignored and removed characters, and the world roster. The part needs at least three letters. It must stand alone: "Elena Vane", "Mrs Vane" or "Smith-Vane" anywhere in the passage stops a match of "Vane" to Aldous Vane. A part that is also an ordinary word needs a use inside a sentence.
- **Role, group and kinship phrases** ("the guard", "the villagers", "your father", "Mara's brother") that are nobody's name or alias, and that the model ties to no known person, are dropped. They create no character and no review item. The word list is fixed. A capitalised group ("The Villagers") may be a name and goes to review.
- **A pronoun** ("She") that the model ties to nobody goes to review and creates no character. "You" in narration still names the point-of-view character of the turn. It does not vouch for a Learned alias of one word beside it, which keeps its own checks.
- **Everything else** that is not clearly one person goes to review. The review list adds a `suggestion` with up to three targets and, when the case is clear, a suggested answer. A passage that returned through an undo gets no suggested answer, and the character it was undone from is not a target.
- The Starting Character follows the same rules as every other target.
- Each admission freezes the policy and prompt. A job or history scan keeps them when the setting changes later. Items already in review stay there.

The [fixture metrics](../review/2026-12-06-confident-matching-metrics.md) list the cases the rules still get wrong.

**Campaign setting.** `characterMatching` is stored in `campaigns.character_matching`:

| Value | Label | Policy for new admissions |
| --- | --- | --- |
| `null` | none | `confident_v3` while the installation allows it, otherwise `strict` |
| `confident_v3` | Automatic when confident | the same |
| `strict` | Always ask | `strict` |

- No migration writes the column, so existing campaigns keep `null` and switch to `confident_v3` for turns admitted after the upgrade. Phase 7b makes `null` mean exactly that: a campaign that existed before the upgrade or was imported from an older archive. Creating a campaign now stores `confident_v3` when the request names no value, whatever the installation ceiling is, so a new campaign never reads `null` and its exported archive carries the value.
- Set it with `PATCH /api/v1/campaigns/:campaignId` or on creation. The update accepts the two values and not `null`, so a campaign cannot return to `null`.
- `GET /api/v1/campaigns/:campaignId/cast/workspace-status` reports `characterMatching` with `setting`, `effective` and `limitedBy`. `limitedBy` is `auto_match_disabled` while the installation turns off what the campaign would use: "Automatic matching is turned off for this installation."

**Undo, forget and rule writes need cast editing.** With cast editing off, undoing a match, forgetting a Learned alias and adding or removing a Non-character rule are refused with `cast_editing_disabled`. The lists stay readable.

**Undo.** `GET /api/v1/campaigns/:campaignId/cast/matches` lists the matches that can be undone, newest first: every Automatic match, and every match confirmed in review while the alias it taught is held. It takes `limit` (1 to 50, default 20) and `cursor`. Undo one with `POST …/cast/:characterId/attachments/:eventId/detach` and the revisions the list returned.

- Undo removes the evidence the match recorded, returns the passage to review and forgets the alias a confirmed match taught. Profile Edit Proposals and pending details from the passage stay in review.
- When the match was all that kept a discovered character, the character leaves the cast. The response shows it with `removed: true`. It is not in the **Removed** filter and cannot be restored; answer the returned review item, or rewind, to bring it back.
- Matches from a corrected turn, of a removed character, or that a merge depends on are not listed.

**Learned aliases.** Confirming a match in review teaches the matched form, if the cited passage holds it and it is not a pronoun or somebody else's name. One word that is part of somebody else's name in the cast or the world, such as a shared surname, is not taught either: the match is recorded, and the user confirms the word each time. Automatic matches never teach one. `POST …/cast/:characterId/forget-alias` removes one. That affects future turns only; matches made through the alias stay and can be undone one by one. After a merge, aliases stay on the merged character and are not used for the target.

**Non-character rules.** `GET …/cast/non-character-rules` lists them, `POST …/cast/non-character-rules` adds one and `POST …/cast/non-character-rules/remove` removes one, each with `{ "phrase": "…" }`.

- A rule blocks only its exact phrase, in any case and ignoring one leading article. "manager" blocks "The Manager" and not "the manager's daughter".
- It never blocks a name or alias from the cast or the world. Adding such a phrase is refused with `cast_non_character_known_name`.
- A campaign holds at most 500 rules of up to 120 characters.
- Rules are read when a result is published, under every policy, so a new rule also applies to queued jobs. The review list hides pending items that a rule blocks; removing the rule shows them again.

**Archives.**

- A campaign with a match confirmed in review exports as cast archive v7, because every confirmed match writes a `learn_alias` command, also when it teaches nothing. A non-default setting or any rule needs Campaign Archive payload v7. Phase 2 and later binaries read both.
- Phase 2 to Phase 6 binaries refuse a cast archive with a `learn_alias` or `forget_alias` command on the Starting Character. That includes any confirmed match of the Starting Character. Such a binary also cannot export the campaign, so its owner's System Archive export fails as well.
- An archive with an undo that took a character out of the cast is cast format 4 or later, because the stored receipt marks the character as removed.

**Rollback boundary.** See [Matching writer rollback boundary](deployment.md#character-editor-redesign-matching-writer-rollback-boundary).

## Character editor redesign matching screens

Phase 7b of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) puts the Phase 7a writers in the apps. It adds no migration, no persisted shape and no route. The one server change is the value stored at campaign creation, described under [Campaign setting](#character-editor-redesign-matching-writer). Release it with Phase 7a: 7a is the rollback boundary and 7b adds none. After 7b, new campaigns hold an explicit matching value, so their exported archives always carry it, as Campaign Archive payload v7. Builds with the Phase 2 readers accept it.

**The upgrade notice.** `characterMatching: null` means the campaign existed before the upgrade or was imported from an older archive. The Characters panel shows a notice at the top of the list while all of these hold: the campaign's setting is null, the workspace status reports `characterMatching.setting` null, and its `effective` value is `confident_v3`. It offers **Keep automatic** (stores `confident_v3`) and **Always ask** (stores `strict`). Either choice ends the notice, because the setting is no longer null; nothing else stores a dismissal. With the installation ceiling off (`limitedBy: auto_match_disabled`) or the status unreadable, there is no notice. The choice goes through `PATCH /api/v1/campaigns/:campaignId`. The notice reads the generation lock first and shows the lock copy while a generation is queued, active or recoverable. In the settings, a campaign that has not chosen shows **Automatic when confident** already selected, and selecting it again sends nothing; **Keep automatic** in the notice is the way to accept the default without changing it.

**Where each action is.**

| Action | Nexus | Story page and web-next |
| --- | --- | --- |
| Settings: **Character tracking**, **Tracking provider** and **Character matching** (**Automatic when confident** or **Always ask**), the **Not characters** list with **Remove** | Campaign settings, **Story behavior** tab, section **Character tracking and matching** | web-next: a section **Character tracking and matching** of the campaign's settings, after Story behavior (`#characters` in the settings address scrolls to it). The Story page has no settings of its own and uses the Nexus ones |
| **Matched automatically** feed, with **Not this person** | **Characters** panel, roster action | the same panel |
| **Needs attention**: groups, **Accept all suggestions**, **One at a time** | **Characters** panel, the attention count | the same panel |
| **New character** from review | the form opens from the group; **Create character** then opens the new character's page | the same panel |
| **Learned aliases** and **Remove** | the character's page, Identity section | the same page |

Both settings save at once. In web-next the tracking control moved out of the **Story behavior** form into the new section, and its payload key left that form's save. The settings section does not check the generation lock, because its choices apply to later turns and the server accepts them while a generation runs. The upgrade notice on the roster is a separate control and does check it. Everything else described here checks the lock first, as below.

**Answers.** The review sends the cast revision, boundary and review revision it last read, or the ones the previous write returned. The client never retries a write after a 409. The **Matched automatically** feed stops and offers **Reload**. Grouped review reads the screen again and says what was not saved. The create form reads the review again and asks to create the character again; when some of its passages have left the review, it goes back to the review and says so. Generation lock copy is the panel's `GENERATION_LOCK`.

| Answer | What it writes |
| --- | --- |
| **Same as {name}** | attaches the passage's identity to that character (resolve with `attach`); confirming also teaches a Learned alias when the rules above allow it |
| **New character** | creates the character (resolve with `create`), and the page opens. The form's name starts as the proposed name. The character is created under the proposed name, and a changed name is saved as a rename right after; if the rename fails the page says the character was created under the proposed name. **Accept all suggestions** creates a suggested *New character* group under the proposed name without opening the form |
| **Not a character** | adds a Non-character rule for the phrase, then dismisses the item. A rule alone does not hide an item that carries a model-proposed character id, so the dismissal is part of the answer. The rule is refused for a phrase that is a known name or alias, and the item is then only dismissed |
| **Dismiss** | hides the item for its source only and adds no rule (ADR 0044). **Dismissed** and its **Undo** work as before |

**Accept all suggestions** saves every group whose `suggestion.answer` is set and whose card still shows that answer. It skips every group where `suggestion.answer` is null and every group whose answer or character the user changed; its count and summary follow the cards. A changed card keeps the choice when the list is read again, until the panel is closed or the group's suggestion or passages change. **Accept all suggestions** never touches withheld details, Profile Edit Proposals or conflicts. An item the server refuses with 422 is recorded and the run goes on; a 409, a network error or any other error stops it, and the message says what is left. A stopped or failed run needs a fresh read before more writes. **Undo** appears in the review only after **Dismiss** or **Not a character** (the client returns `undo: null` for **Same as** and **New character**, and **Accept all suggestions** offers none). It removes the rules the answer added and restores each dismissal, and is offered until the next answer. After a **Same as** answer, the character's page always offers **Not this person** for that match, marked "Confirmed by you", whether or not it taught a Learned alias. **Matched automatically** lists a confirmed match only while the alias it taught is held. A character made with **New character** has no undo; remove it with **More actions**, **Remove** where lifecycle is enabled, or rewind.

**Undo and forget during a generation.** The match undo, **Remove** on a Learned alias, review answers and review Undo all read the lock first and are blocked while a generation is queued, active or recoverable. A `cast_generation_active` answer from the server shows the same copy. Rule **Remove** in the settings is not blocked by the lock. With cast editing off, the panel opens only the Starting Character's page, so the feed and the review cannot be opened, and the settings show the rules read-only.

**Reads.** The feed reads `GET …/cast/matches`, 20 at a time with **Load more**; a page whose revision or boundary differs from the first page reloads the list. On the server, `readCastMatchPage` reads the cited turns in slices of 50 eligible matches and stops once the page is full. Items hidden by a rule still cost one world read on every review read, because the server drops dismissed items before it checks rules; **Not a character** dismisses the items it hides for that reason.

**Limits of this phase.**

- The persisted "Main character" fallback name stays with Phase 9.
- A Learned alias does not move to the surviving character on merge.
- Undo of a match that cites two passages returns only the first passage to review. The feed copy says "the passage".
- Accepting withheld details or Profile Edit Proposals in bulk is not offered.
- The opt-in browser proof `NEXUS_CAST_BROWSER_PROOF=1` was removed. It drove editors that Phase 5 deleted. The Playwright journeys in `tests/e2e/character-matching.e2e.test.ts` and `tests/e2e/web-next-character-matching.e2e.test.ts` run against simulated API data, and the API paths are covered by `tests/integration/cast-review-answers.integration.test.ts`; see the [parity checklist](../review/2026-12-06-web-next-characters-parity.md).


## Character editor redesign point-of-view switching

Phase 8a lets another Cast member lead a turn in a Storyteller campaign. This is the server part; Phase 8b adds the selector. It adds no migration. See [ADR 0049](../architecture/0049-point-of-view-candidates-and-selection.md).

**Who can lead.** `GET /api/v1/campaigns/:campaignId/cast/point-of-view` returns the candidates, the default for the next turn, and why switching is unavailable. It writes nothing. The default is the latest turn's character. `fallback` says when that character cannot be used and who they were. A submission without `pointOfViewCharacterId` uses the same default.

**What a switched job freezes.** A switch is involved when the chosen character is not the Starting Character, or when an earlier accepted turn was led by somebody else. Only then does the job freeze `story-v20-point-of-view`, `current-continuity-v10` or `v11`, `generation-base-v5` and the chosen id. A worker holds a job that has only some of these as `generation_checkpoint_incompatible`. Retry reuses the frozen character. Replacing a turn keeps that turn's character, whatever the request says.

**When the character disappears.** The worker checks the character when it claims the job and again when it commits. If they can no longer lead, the job becomes `recoverable` with `error_code = 'pov_character_unavailable'`, and `recovery_metadata.pointOfViewCode` holds the exact reason. No turn is added. Retry is refused: the player discards the job and sends the direction again. Cast edits are refused while a generation is active, so this is rare. Any other cast change during a generation still ends as `stale_campaign`.

**What is recorded.** The commit writes the character to `turns.pov_character_id`. It fills earlier nulls with the Starting Character's id, never with the chosen one. Recorded ids are not rewritten: turn reads follow a merge, and undoing the merge shows the original again. Campaign Archives, branches and transfers carry each turn's character.

**Illustrations** show the character who led the turn as they looked in it, or their current appearance when that turn has none. They never fall back to the Starting Character's appearance for a turn led by somebody else.

**Rollback boundary.** See [Point-of-view switching rollback boundary](deployment.md#character-editor-redesign-point-of-view-switching-rollback-boundary).

## Character editor redesign Starting Character profile

The Starting Character's profile is in the cast journal. It moved there in three releases. Phase 9a only read it there. Phase 9b wrote it there and kept a copy on the campaign row. Phase 9c removed the copy and the old route. [ADR 0051](../architecture/0051-cast-journal-owns-starting-character-profile.md) records the decision.

Every reader uses the view `campaign_starting_profiles`. To see the profile a campaign uses, query the view:

```sql
SELECT character_profile, character_profile_revision
  FROM campaign_starting_profiles
 WHERE campaign_id = '<campaign id>';
```

- **Where the profile comes from.** The view reads the latest `set_starting_profile` command in `campaign_cast_events`. Without one, the profile is null and the campaign reads its world snapshot.
- **Saving.** `PUT /api/v1/campaigns/:campaignId/cast/:characterId/starting-profile` saves the profile and the State Edits of one section together. Both are written, or neither. Send `expectedCastRevision`, `expectedBoundary`, `expectedProfileRevision`, an `idempotencyKey`, the whole `name` and `profile`, `editSource`, and optionally `situation`, a list of `set` and `clear` actions on situation fields. The body limit is 4 MiB. Another character returns 422 `cast_not_starting_character`. A change to the cast or the profile since the page was read returns 409 `cast_revision_conflict` and saves nothing. While cast editing is off, the route still saves the profile. With `situation` or `draftEvidenceFences` it then returns 503 `cast_editing_disabled`.
- **The old route.** `GET` and `PUT /api/v1/campaigns/:campaignId/character-profile` were removed in Phase 9c and return 404. The cast detail holds the profile as `startingProfile`. `POST .../character-profile/organize` stays. It proposes values and saves nothing.
- **What a save does.** It raises the profile revision and the cast revision by one, adds an edit record, ends the active model chains, and is refused during an unfinished generation. Its event has the effective turn 0, so a rewind does not undo it.
- **Copies and archives.** Campaign Archives and System Archives leave the command out. They carry the profile itself, as before, and archive formats do not change. An import writes the profile into the new campaign's journal at the same revision. A branch or a transfer writes it at revision 1. An archive that holds the command is refused. So is, from Phase 9c, an archive with a profile that the application cannot read.
- **Names that cannot be shown.** A Starting Character without a usable name now reads as "Unnamed character". An unfinished generation of such a campaign becomes stale once.
- **Deployment.** See [Starting Character profile readers](deployment.md#character-editor-redesign-starting-character-profile-readers), [Starting Character profile writer](deployment.md#character-editor-redesign-starting-character-profile-writer) and [Starting Character profile cleanup](deployment.md#character-editor-redesign-starting-character-profile-cleanup).

## Character tracking R2 to R4 readers

Release 10a reads the formats of releases 10b to 10d and writes none of them. It holds work from those releases instead of failing it. Held work appears only after a rollback to this release.

| Work | How it is recognized | What this release does |
| --- | --- | --- |
| Discovery job or history scan | `execution_snapshot.admission.factPolicy` is not `strict`. A missing value means `strict` | It stays `queued` and uses no attempt. A later build runs it |
| Story generation | Prompt protocol `story-v21-character-status`, or context protocol `current-continuity-v12` or `current-continuity-v13` | It parks as `recoverable` with `story_memory_policy_worker_incompatible`. It does not run again on any build. The player discards it and sends the turn again |
| Image job | `target_type` is `character_portrait` or `world_character_portrait` | It stays `queued`. A later build runs it |

- **Other campaigns continue.** In the same campaign, later automatic discovery jobs wait behind a held one, and so do its history scans. Corrections to the narration still work, and the held job keeps its frozen settings.
- **Retry.** Retrying a failed discovery job that needs a newer build returns `cast_discovery_unavailable` and changes nothing.
- **Held portraits count as active work.** Checks that wait for unfinished image jobs, such as a transfer, a deletion or an import, can be blocked by one until a later build runs it.

To find held discovery jobs and portraits:

```sql
SELECT id, campaign_id, status, execution_snapshot->'admission'->>'factPolicy' AS fact_policy
  FROM campaign_cast_discovery_jobs
 WHERE status IN ('queued', 'running', 'retry_wait')
   AND COALESCE(execution_snapshot->'admission'->>'factPolicy', 'strict') <> 'strict';

SELECT id, campaign_id, world_id, target_type, status
  FROM image_jobs
 WHERE target_type IN ('character_portrait', 'world_character_portrait') AND status = 'queued';
```

See [the deployment notes](deployment.md#character-tracking-r2-to-r4-readers).

## Clothes that tracking follows

New discovery jobs freeze the fact policy `outfit_v3` and the response schema `cast-discovery-v3`. The model reports what came and went, and Nexus builds the outfit ([ADR 0063](../architecture/0063-tracked-outfits.md)). It adds no migration and no setting.

- **A direct model needs a verified `cast-discovery-v3`.** With only `cast-discovery-v2` its new jobs use `sentence_v2`, and with only `cast-discovery-v1` the `strict` policy. Tracking continues and finds almost no clothing. Models that the server checks by itself are checked for the new schema the next time.
- **An unclear outfit is counted, not guessed.** `validation_summary.unclearOutfits` of a receipt lists the characters whose clothes changed in a way that nobody could follow. The dropped fact has the reason `outfit_unclear`. The next complete change, or an edit of the player, ends it.
- **A sentence that only says "she" is enough** when nothing in the turn speaks for somebody else. A garment that comes on and off in one turn follows the later sentence. A garment that plainly comes off also comes off when the answer of the model leaves it out.
- **Pictures show how reliable the clothes are.** The cast list of a passage says `wears now`, `wore last` or `usually wears`. A turn that tracking has not read, or read under older rules, turns `wears now` into `wore last`.
- **The history is not read again.** An existing campaign gets `wears now` after its next recorded change, or after the player writes the clothing.
- **An upgrade or a rollback needs no step for clothing.** The rules for garments are no part of a saved job. A job that waits or runs during the change is judged by the version that finishes it. Outfits that are recorded already stay as they are, in both directions, and the player can correct them on the character page.

To see which policy recent jobs used:

```sql
SELECT coalesce(execution_snapshot->'admission'->>'factPolicy', 'strict') AS policy, status, count(*)
  FROM campaign_cast_discovery_jobs
 WHERE created_at > now() - interval '1 day'
 GROUP BY 1, 2;
```

See [the deployment notes](deployment.md#tracked-outfits-rollout).

## Character tracking R2 facts and status

Release 10b records more from ordinary prose and tells the story who is dead or gone. It adds no migration and no setting.

- **Discovery jobs of this release freeze the fact policy `sentence_v2`** and the response schema `cast-discovery-v2`. Speech, negation, plans and conditions now refuse only the clause they are in. Before, one quotation mark in a paragraph refused all its facts. Jobs that were frozen earlier, and their retries, keep the old rules.
- **A direct model needs a verified `cast-discovery-v2`.** If it has verified only `cast-discovery-v1`, its new jobs use the old fact policy. Discovery continues, but finds less and records no status. Verify the model's structured output for the new schema to change this. Jobs with `factPolicy` missing in `execution_snapshot.admission` use the old policy.
- **Status is an observation on `state.status`** with the value `dead`, `missing`, `departed` or `alive`. Discovery never replaces `dead`. Text that contradicts a recorded death goes to review, and accepting it saves a State Edit that can be undone. A death that only a speaker claims also goes to review.
- **The history is not read again.** A scan skips a turn that discovery has already finished. Deaths in those turns need a status set by hand.
- **New story jobs with cast editing and cast context** use `story-v21-character-status` with `current-continuity-v12`, or `current-continuity-v13` with history coverage. The snapshot names the Starting Character when nobody switched. `dead` and `departed` characters are left out with the omission reason `status` unless the direction, the scene or an open thread involves them, or they led the turn before.
- **Appearance.** Discovered Characters get separate appearance fields. The story receives them as one appearance summary. Several distinguishing features are kept together and are not a conflict.

The fact rules were measured on 100 invented paragraphs in `tests/fixtures/cast-facts/sentence-v2.v1.json`. `tests/unit/cast-fact-evaluation.test.ts` fails if a later change passes the limits. There are no figures from a real text model yet.

See [the deployment notes](deployment.md#character-tracking-r2-facts-and-status).

## Character tracking R3 Flesh out

Release 10c suggests details for characters, on request and once for each new character if the player turns that on. It also suggests new characters for a scene.

| Action | Provider calls | What it writes |
| --- | --- | --- |
| **Flesh out** on a character's page (`POST …/cast/:characterId/flesh-out-preview`) | One, and one more if the answer cannot be read or leaves fields empty | Nothing. The player's choices are saved as ordinary edits |
| **Auto flesh out** (worker) | One for each character, for ever. No repair and no retry | A row in `campaign_cast_flesh_out_jobs` with the suggestions |
| **New character for this scene** (`POST …/cast/scene-suggestions`) | One, and one more to repair an invalid answer | Nothing. `POST …/cast/scene-characters` adds the chosen one |

- **All of them use the [Auxiliary model](../nexus-guide/providers/auxiliary.md) that the campaign chose or the default one, and else the campaign's text provider,** with the response formats `cast-draft-v1` and `cast-suggestion-v1` that earlier releases already use. A model that has verified these needs nothing new.
- **When the Auxiliary model cannot do it,** the campaign's text provider gets the task once, from the start. `auxiliary_model_fallback` in the log has the task, the profile IDs and the reason: `too_large`, `provider_failed` or `invalid_output`. The numbers of calls above are then for each model. **Auto flesh out** falls back only if nothing was sent, so it never sends a second request.
- **An answer that cannot be used.** Without a verified response format the model only has the layout in the instructions to go by. An answer that uses the path as the key (`{"story.role": {"value": …}}`) is read as well. Every value is read by itself, so one that cannot be used costs only its own field. An entry in `evidenceIds` that is not an ID, such as `latestScene`, is left out, and the value counts as suggested. An answer without any usable value fails: `cast_flesh_out_failed` (automatic) or `cast_flesh_out_preview_failed` (on request) in the log has `issues`, the rule and the field that did not fit, never the text.
- **Suggested characters are read one by one.** This holds for **New character for this scene** and for the suggestions in the world editor. An empty or incomplete entry is left out, and the characters beside it are kept, so there can be fewer suggestions than asked for. Fields that nobody asked for are ignored. The model is asked again only when no character in the list can be used or the answer was cut off.
- **Fields that stay empty.** **Flesh out** asks for every blank field ([ADR 0059](../architecture/0059-complete-generated-characters.md)). `cast_flesh_out_incomplete` lists the ones that got no value, with the reason: `not_proposed`, `unsupported` (a quote does not say it), `unsafe` (game rules or a credential in the text), `contradicts_pronouns`, `too_long` or `unavailable`. The page names the same fields under **Still empty**.
- **Automatic jobs.** `campaign_cast_flesh_out_jobs` holds at most one row for each character. `auxiliary_model_choice` is the campaign's choice when the row was queued, and a later change does not affect the job. A worker sets `dispatched_at` before it calls the provider. If it stops after that, the job ends as `failed` with `outcome_unknown` and is never sent again. A failed row stays, because it is what prevents a second call. Do not delete it to retry. The player can use **Flesh out** by hand.
- **Order.** An automatic job waits while the campaign has an unfinished generation. A failed job does not affect the story.
- **Cost.** `campaigns.auto_flesh_out_new_characters` is off by default. History scans never start a run. The campaign settings show the number of calls, which counts rows with `dispatched_at`, also failed ones.
- **Temporary pins.** `campaign_cast_scene_pins` names the characters that are pinned until a turn mentions them. The unpin is an ordinary journal event at that turn, so a rewind to before it pins them again. The row goes away when the player pins or unpins, or when a rewind removes the character.
- **Copies and archives.** Neither table is in an archive. An imported campaign keeps the pin as an ordinary one. A branch or a transfer keeps the pin temporary. Suggestions that wait for review are not copied.

To see what automatic runs did:

```sql
SELECT campaign_id, status, diagnostic_code, count(*) AS jobs, count(dispatched_at) AS calls
  FROM campaign_cast_flesh_out_jobs
 GROUP BY campaign_id, status, diagnostic_code
 ORDER BY campaign_id, status;
```

See [the deployment notes](deployment.md#character-tracking-r3-flesh-out).

## Character tracking R4 reference photos

Release 10d gives campaign characters and world characters a reference photo. The story model and illustrations do not receive it.

| Action | Provider calls | Where it is stored |
| --- | --- | --- |
| **Upload photo** | None | A new picture in the owner's library, limited to the campaign. From a world, limited to the world |
| **Choose from library** | None | Only a link to the picture |
| **Generate** | One image job. It can be retried like any other image job | A new picture. A campaign links it when it is finished. In a world, the open editor does |
| **Auto photo** (worker) | One image for each new character, and one more if the first was made before anyone described the character | A new picture, linked only if the photo did not change in the meantime |

- **Links have a history.** `campaign_cast_character_photos` keeps one row for each photo a character had. A change or a removal sets `superseded_at` and deletes nothing. The links are not part of the cast journal, so a rewind does not change them.
- **World photos are part of the draft.** Each change makes a new draft revision. Publishing freezes the photo, and a campaign copies it when it adds the character. Later changes in the world do not reach that campaign. `world_character_photo_history` remembers each photo that a draft change replaced or removed, so **Earlier photos** also has the ones that were never published.
- **Uploads.** PNG, JPEG and WebP up to 10 MB and 8,000 pixels on a side. Each one is encoded again without metadata, such as a location, and stored at no more than 2,048 pixels on a side. The upload counts towards the generation request limit, not the import limit.
- **Portrait jobs** are `image_jobs` with the target `character_portrait` or `world_character_portrait`. They use the campaign's image provider, or the owner's default, also when illustrations are off. They do not block a turn, a transfer or a deletion. **A System Archive import waits for them,** as for every unfinished image job.
- **Automatic jobs** have no `portrait_request_key`. `campaign_cast_auto_photos` holds one row for each character. A worker sets `dispatched_at` before it calls the provider. If it stops after that, the job ends as `failed` and is not sent again. Only a connection that was never made (refused, unreachable, not resolved or not allowed) clears `dispatched_at` again: the job is tried after 2, 4, 8, 16 and 32 minutes, and after that the next write about the character queues a new one. Automatic portraits run after every other image job. The retry route refuses these jobs (409). Do not delete the row to retry. The player can use **Generate**.
- **Which characters.** `campaigns.auto_photo_new_characters` is on by default. Migration `0169_portraits_for_new_characters` also turned it on for existing campaigns, except those where automatic portraits had been made before or where only `auto_flesh_out_new_characters` was on. It covers the Starting Character of a new campaign, world characters without a photo, and characters that the player, new turns or a history scan add. A character that a scan found without a description waits until the scan ends or stops, because a later turn may describe it. The end of a scan also turns the portrait on for the Starting Character, once, unless someone chose it before or the character ever had a photo; an imported story gets its Starting Character's portrait that way. Other characters from before keep their own setting.
- **Without a description** the prompt has the name, the pronouns, the role, the world's genre and tone, and the character's older free text if there is one, without its game data. The row then has `described = false`. When the appearance becomes known, the picture is made once more, unless the player changed the photo.
- **Cost.** At most two calls for each character. The campaign settings show the number, which counts rows with `dispatched_at` and `earlier_calls`, also failed ones. To stop all of it: `UPDATE campaigns SET auto_photo_new_characters = false`. The flag of a character that already exists is in its journal; turn it off on the character's page.
- **Storage and backups.** Earlier photos stay in the asset store and in both archives, so they add to the size of a backup. The image library can archive a picture, but it cannot delete one. A picture in a published world version therefore stays available.
- **Archives.** The Campaign Archive carries the campaign's links and their pictures. It still removes `photoAssetId` from world characters. The System Archive carries both. The journal of both leaves out the **Auto photo** choice of the Starting Character, because no reader accepts it there. `campaign_cast_auto_photos` and `world_character_photo_history` are in neither, so an imported world lists only its current and published photos under **Earlier photos**.

To see what automatic photos did:

```sql
SELECT campaign_id, count(*) AS characters, count(dispatched_at) + sum(earlier_calls) AS calls
  FROM campaign_cast_auto_photos
 GROUP BY campaign_id
 ORDER BY campaign_id;
```

See [the deployment notes](deployment.md#character-tracking-r4-reference-photos).

## Character tracking R1b writers

Release R1b of [character tracking](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md) is the first release to write the Starting Character shapes that R0 only read. It adds no new persisted shape: every value below is one the R0 readers already accept. See [ADR 0046](../architecture/0046-point-of-view-character-per-turn.md).

**What R1b writes:**

- **Starting Character row.** Migration `0144_starting_character_cast_rows` gives every campaign its cast state and its Starting Character (protagonist-origin) cast row, and fills every null `turns.pov_character_id` with that row's id. It is idempotent. Campaign creation now creates the row too (`ensureStartingCharacterCastRow`), so no campaign lacks one.
- **Turn Point-of-View id.** The generation commit writes `turns.pov_character_id`, always the Starting Character until Phase 8a (see [point-of-view switching](#character-editor-redesign-point-of-view-switching)). It also fills any earlier null in the same campaign, so turns accepted by an R0 node after a binary rollback are repaired by the next accepted turn.
- **Profile Edit Proposals.** A lasting story change for the Starting Character, or for a Starting Cast Character, is no longer dropped or recorded as an Observation. It is held for review as a candidate row whose `reason`, and whose `resolution_receipt.pendingObservations` entry `reason`, are both `profile_edit_proposal`. Discovery publication and identity review (attaching a candidate to one of these characters, or seeding a Starting Cast Character from it) both create it, and record only the other observations. Its receipt is anchored at its source turn, so rewinding to that turn keeps it a proposal. A value equal to the current authored value, which for the Starting Character is the inherited snapshot profile until it is first edited, is not proposed. The review shows that authored value as **Current**, and names the profile field **Apply** replaces when it differs from the cast field. The lasting fields of the Starting Character are every cast field except the situation fields (location, condition, clothing, goals and status). The lasting fields of a Starting Cast Character are those where `isSeededFixedCandidateHidden` is true for its campaign profile. `appearance.description` maps to the authored path `appearance.otherVisualDetails`; every other field maps to the authored path of the same name.
  - **Apply to profile** is the existing review decision `confirm`. For the Starting Character it saves through `writeStartingCharacterProfile` with edit source `manual`; for a Starting Cast Character it saves through the `edit_authored_profile` command. `accept` is refused for a proposal. Applying a Starting Character proposal also fences on the campaign profile revision the review listed it at (`profileRevision` in the review detail, sent back as `expectedProfileRevision`), so a profile edit made elsewhere after the proposal was shown is never silently overwritten: the stale Apply fails with `cast_revision_conflict` and the proposal stays pending. A Starting Cast proposal is already fenced by its character revision.
  - **Dismiss** is the existing `dismiss`. It leaves the profile unchanged and suppresses the same proposal on repeat publication.
- **State Edits and status.** The Starting Character accepts `override` and `clear_override` on the situation fields (`state.location`, `state.condition`, `state.clothing`, `story.goals`) and on `state.status`; any other field, name, aliases and ignore return `cast_starting_character_fixed`. Status (`alive`, `dead`, `missing`, `departed`) is set by user State Edits only: discovery does not detect it yet. A Starting Cast Character may override `state.status` too. The user may set any value, including reverting from `dead`. Story generation reads the Starting Character's cast situation only through the Point-of-View block described under Character tracking R1c below.

**Portability.** The shapes above already travel through the R0 archive readers, and the integration tests cover them:

- A Campaign Archive of an R1b campaign carries the turn Point-of-View ids, so its campaign payload is version 6, and its cast block is format version 6 with the Starting Character's State Edits and status overrides as `override` commands. Import remaps the ids, and every turn then names the restored Starting Character.
- Branching at turn N gives the branch's turns the branch's own Starting Character cast id. Transfer does the same.
- **Profile Edit Proposals are operational review state, like discovery jobs and leases. Branch, transfer and both archives do not carry them.** After an import or a branch the destination campaign has no pending proposal and its profile is unchanged; the source keeps its proposals. A change the story reported but the user never reviewed is not re-proposed, because restored history is not rescanned (see History and portability).

**Rollback boundary.** The first R1 release 2 writer is a rollback boundary; see [Tracking R1 release 2](deployment.md#tracking-r1-release-2). Roll back only to an R0-or-later binary with these readers, and verify no older image remains. Rolling deploys are not supported.

- **Migration `0144` down leaves data in place.** The down direction is a no-op: the backfilled cast rows and turn Point-of-View ids stay, because the R0 readers accept campaigns with or without a Starting Character row and turns with or without an id. Do not delete them to force a downgrade.
- **What an R0 binary does with Profile Edit Proposals after a rollback.** The stored candidates stay as they are. R0 cannot apply either kind, and what it shows depends on the kind:
  - **Starting Character proposal:** the R0 review inbox lists it and counts it, with the stored reason text `profile_edit_proposal`. Its detail offers only **dismiss**. R0 refuses `confirm` with `cast_protagonist_read_only` and dismiss works.
  - **Starting Cast Character proposal:** R0 hides it. R0 filters a detail on a fixed authored field out of the review list, the current review and the attention counts, and a direct `dismiss` request is refused with `cast_fixed_field_override`. The candidate stays pending and shows again once an R1b binary is deployed.
- **State Edits and statuses survive.** The R0 readers project the Starting Character's situation and status overrides. Cast down migration 0136 refuses while the journal holds a Starting Character situation override or a `state.status` command; see Down migrations above.
- **Profile changes already applied stay applied.** An applied proposal is an ordinary authored-profile edit, so the R0 binary reads the new profile.

## Character tracking R1c Point-of-View context

Release R1c of [character tracking](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md) makes the story read the Starting Character's cast situation. It writes no new or reserved identifier: `story-v20-point-of-view`, `current-continuity-v10`/`v11`, `generation-base-v5` and a non-null `pointOfView` stay Phase 8 (see Rollback boundaries above). The Starting Character's **goals** are an editable situation field again, shown and saved as a State Edit like location, condition and clothing; with no cast goals value the sheet shows the profile goals.

- **Frozen job marker.** When cast editing is enabled and the campaign has a Starting Character cast row, enqueue writes `context_options.pointOfView = { characterId: null }`. It does not depend on cast context or Story Memory. A job without the marker is unchanged, and gets no block and the same request bytes as before.
- **`pointOfViewSituation` block** (`version: "point-of-view-situation-v1"`, an `authoritative_context` key).
  - It holds only the situation fields (`state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status`), read at execution with "yield" precedence: an older State Edit gives way to a later fact Observation. `asOfTurn` is the job's base turn, and each field carries the turn of its evidence.
  - It is protected, outside the Supporting Character budget, fiction-only and sent even with Story Memory off. A `dead` or `missing` Starting Character still gets it.
  - The story user prompt instructions gain this line only when the block is present: `pointOfViewSituation is the point-of-view character's recorded situation as of turn asOfTurn. Narration after that turn, and the latest narration above all, takes precedence over it.`
  - On cast-context (V4) jobs `castFingerprint` fences the block; on other paths it has no staleness fence. The prompt preview shows it.
- **Cast selection** takes the Point-of-View id. When the id is the Starting Character, the selection is unchanged.
- **Discovery "you" resolution.** At publication, narrated "you" resolves to the turn's `pov_character_id`, falling back to the Starting Character. Only subject-position "you" at the start of a sentence or after a leading comma clause counts. Dialogue and negation veto a sentence. Straight double, curly double and curly single quotes count as dialogue, and so does a straight single quote that opens a line or follows whitespace or an opening bracket and comes before a letter; a straight or curly apostrophe inside a word ("Mara's") does not.
- **"You" names only the Point-of-View Character.** A narrated "you" vouches for a candidate only when every name and alias it carries is "you" or one of that character's names, aliases or historical names. A candidate with another name (for example "Bob" carrying the Point-of-View id) keeps the named identity checks and is held for review. On a "you" identity, named attribution uses only the Point-of-View Character's own names. Lasting fields become Profile Edit Proposals; the rest are recorded as Observations. No discovery prompt changed.
- **`state.status` capture fix.** Cast-context-v2 captures skip fields outside the fiction enum.

**Rollback boundary.** R1c ships with R1b and R1d as R1 release 2; see [Tracking R1 release 2](deployment.md#tracking-r1-release-2). Older binaries ignore the marker, because `{ characterId: null }` does not park a job. Rolling deploys are not supported.

## Character tracking R1d setting

Release R1d of [character tracking](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md) adds the campaign's **Character tracking** setting, stored in `campaigns.character_tracking`. R1d is the first writer of that column. It adds no migration and no new job or prompt identifier.

**Values.** `off` (**Off**), `track` (**Track characters**) and `track_and_use` (**Track and use in story**). The help text under the setting reads: "Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent."

**Where it is set.**

- The Nexus **Create campaign** dialog, under **Advanced settings** next to Play Mode. It defaults to **Track and use in story**.
- The Nexus campaign workspace, under **Story behavior**. A change saves at once through the campaign update (`PATCH /api/v1/campaigns/:campaignId` with `characterTracking`).
- The campaign's **Characters** page in Web-next. A change saves at once.
- A create request that names no value stores `track_and_use`, so older clients get the default as well.
- The setting can change at any time, including after the first turn. The Play Mode lock does not apply to it.

**Level mapping.** "Installation" means the resolved runtime flags. Every value requires `CAST_EDITING_ENABLED`.

| Campaign value | Discovery | Lexical mentions | Cast context (Story Memory only) | Point-of-View block |
| --- | --- | --- | --- | --- |
| `null` (legacy) | installation discovery | installation auto-match (on by default from Phase 7a) **and** discovery | installation cast context | installation editing (R1c) |
| `off` | no | no | no | no |
| `track` | installation discovery | yes, independent of auto-match and installation discovery | no | no |
| `track_and_use` | installation discovery | yes, independent of auto-match and installation discovery | installation cast context | yes |

- **Legacy campaigns (null).** No migration writes the column, and imports, branches and transfers keep whatever they carry, including null. A null campaign behaves exactly as before R1d. The clients show it as **Installation default** until the user picks a level. A campaign cannot return to null: the update accepts only the three values.
- **The R1c Point-of-View gate now follows the level.** The `pointOfView` marker and the `pointOfViewSituation` block are written only for a null or `track_and_use` campaign, still only while cast editing is on. An `off` or `track` campaign gets neither.
- **When a change takes effect.** Discovery and mentions are decided when a turn commits, so a change applies to turns committed after it. Cast context and the Point-of-View block are decided at enqueue and stay frozen per job, so a turn already in flight keeps its context.
- **Installation discovery off comes first.** While installation discovery (or editing, or backfill for scans) is off, history scans and discovery retries are refused earlier with `cast_discovery_disabled`, whatever the campaign's level.
- **An `off` campaign produces no new discovery work.** Only an `off` campaign gets `campaign_tracking_off`:
  - Preview and Start of a history scan are refused.
  - Resume of a paused scan and a scan's failed-turn retry are refused.
  - A running scan is paused instead of enqueuing its next turn. Switching the level back and resuming continues it.
  - A per-turn discovery retry (`retryFailed`) is refused.
  - Discovery jobs already queued before the switch may still finish.
- **Off keeps the cast.** An `off` campaign stops discovery, mentions, cast context and the Point-of-View block for new turns. Its existing characters stay visible and editable.

**Cast status.** `GET /api/v1/campaigns/:campaignId/cast/workspace-status` gains an optional `characterTracking` object. It is separate from the existing `tracking` key, which reports discovery progress.

- `setting` is the stored value, or `null`.
- `effective` is the strongest level the installation grants: `track_and_use` when the Point-of-View block is granted, `track` when discovery or mentions are, otherwise `off`.
- `limitedBy` names the installation flag that limits the chosen level. It is `editing_disabled` whenever cast editing is off, since every level needs it, and otherwise `discovery_disabled`, `context_disabled` or `null`.

The status cache fingerprint includes the stored setting, so a change shows on the next status read.

The Characters workspace in Nexus, Story and web-next shows a status line under **Tracking and tools**, for example `Character tracking: Track and use in story. Character context is turned off for this installation.`

| `limitedBy` | Message |
| --- | --- |
| `editing_disabled` | Character editing is turned off for this installation. |
| `discovery_disabled` | Character discovery is turned off for this installation. |
| `context_disabled` | Character context is turned off for this installation. |

Only `editing_disabled` disables the setting. The other limits leave it editable and appear in the status line.

**Rollback boundary.** R1d ships with R1b and R1c as R1 release 2; see [Tracking R1 release 2](deployment.md#tracking-r1-release-2). Down migration `0139` refuses while any campaign has a `character_tracking` value. Rolling deploys are not supported.

## Character tracking provider

A campaign can track characters with a different model than the one that writes its story. The **Tracking provider** select is in the campaign's character settings in Nexus and web-next. It has **Default**, **Story provider** and the text profiles that can track characters. The campaign list returns the choice as `characterTrackingProviderChoice`: `default`, `story` or a profile ID, and the campaign PATCH takes the same.

The profile is in `campaigns.character_tracking_provider_profile_id` (migration `0157`) and the rest in `character_tracking_provider_choice` (`0174`, `default` or `story`). With a named profile the second column is `story`. It counts only when that profile goes. Clients from before `0174` read and send `characterTrackingProviderProfileId`. From them null means **Story provider** and is stored as `story`. A request with both fields is refused.

**Order of resolution.** For each tracking job the server uses the first of these that is set:

1. the `providerProfileId` in a scan's Preview or Start request;
2. the campaign's tracking provider;
3. for a campaign on **Default**, its [Auxiliary model](../nexus-guide/providers/auxiliary.md#choose-for-one-campaign): the one the campaign chose, or the default one, if it can track characters;
4. the campaign's story text provider, as before.

A new turn, **Retry character tracking** of a turn that was accepted without a provider, and a scan without a named profile start at step 2. The chosen models are frozen in the job or scan, so a later change applies to turns from then on. Work that was queued without an Auxiliary model does not get one later.

**When the Auxiliary model cannot track.** It passes the same checks as every other model (next two paragraphs). If it does not, step 4 applies and the log has `auxiliary_model_unavailable` with `reason: cannot_track` and the problem. An accepted turn does not wait for a check: the story model reads it and the check runs beside it. `GET /api/v1/campaigns/:campaignId/cast/tracking-default` returns the Auxiliary model of the campaign and its problem, or null for both. `POST …/tracking-default/check` checks the model again first. Both need character editing and discovery, and the check sends only made-up text.

**When the Auxiliary model cannot read a turn.** The job has its story model ready in `story_fallback`. The second of the two requests that a part may have goes to it, for each of these reasons: the request failed or timed out, the answer was cut off or cannot be used, the part is too large for the model, or the worker stopped and the outcome is not known. The job changes to the story model when the second try is claimed and does not go back. The log has `auxiliary_model_fallback` with the task `cast_discovery`, the reason and the two profile IDs. After three such turns in a row the scan itself changes to the story model (`auxiliary_model_scan_fallback`). A request budget of a scan counts the requests to both models. **Retry** keeps the model that the job has now.

**Which profiles can track characters.** Choose an enabled OpenAI, OpenAI-compatible or OpenRouter text profile owned by the campaign owner. Both the picker and the campaign update API use this list. **Story provider** uses the campaign's Story assignment or, when it has none, the owner's default text profile.

**Check the model.** The server checks a model by itself before it tracks characters with it; see [Automatic reading of earlier turns](#automatic-reading-of-earlier-turns). You can also use the [endpoint checks](structured-output.md) with synthetic narration, for example to see the details of a failure. The checks validate the two character schemas separately, including identity, exact quotations, paragraph references and observations. V2 also checks status. For a record in the file on native OpenAI, OpenAI-compatible or direct OpenRouter models, repeat the check if a record lacks `castEvidence: true`. Queued jobs keep their frozen contracts.

- Match the endpoint, model, streaming setting and schema policy to the profile. If you install records, put them in `TEXT_SCHEMA_VERIFICATION_FILE` for the API and worker and reload them. Repeat when those settings change or verification expires.
- Check **Character tracking** under the provider's operation details. It is independent of Game and Storyteller coverage. OpenRouter also needs current model metadata. A saved profile alone may lack it.
- Choose **Preview scan** to check the current profile. Preview shows the selected fact policy. V2 can include status, and strict V1 remains available when only the older schema is verified. Start checks eligibility again. A model without a stored result is checked first, with one or two short requests. Normal scan requests can incur charges.
- A successful endpoint check establishes eligibility for the tested schema. Confirm end-to-end operation with a scan and inspect the saved characters. Existing scans keep their frozen profile and policy.

**A provider that is set but cannot be used is never replaced.** The user chose where story text is sent, so the server falls back neither to the story provider nor to the Auxiliary model. The same goes for a request to it that fails: both tries go to the named profile.

| Where | What happens |
| --- | --- |
| New turn | The turn is accepted without tracking. The worker logs `cast_discovery_admission_unavailable` with reason `cast_tracking_provider_unavailable`, and the turn is listed as not tracked. |
| **Retry character tracking**, scan Preview and Start | The request fails with `cast_discovery_unavailable`. No scan is created. |
| Scan request that names a profile that is missing, disabled, not a text profile, or another owner's | `cast_invalid_request`. |

To recover, enable the profile or choose another **Tracking provider** (or **Story provider**), then use **Retry character tracking** for the turns that were not tracked. The select shows such a provider as `<name> (unavailable)` with a warning. Deleting a profile sets the campaigns that used it to **Story provider**, and not to **Default**.

**Frozen deadline.** A job or scan freezes the larger of 300 seconds and the profile's **Request timeout**, up to 3600 seconds. The job lease is that deadline plus 60 seconds, and the capacity lease is the deadline plus five seconds. A profile with a 60-second timeout still gives tracking 300 seconds. Jobs frozen earlier keep their 30, 120 or 300 seconds. See [Complete Campaign Scan reader rollout](deployment.md#complete-campaign-scan-reader-rollout) before rolling back.

**Profile pools.** **Character tracking requests at once** of a text or an Auxiliary profile (`configuration.trackingConcurrency`, 1 to 1000) limits how many tracking requests run on that profile at one time. The requests take capacity leases with pool key `tracking:<provider profile id>` (`text_provider_capacity_leases.pool_key`, migration `0156`) and are counted only against other leases with that key. Only tracking requests use a pool. Story, choices and other requests keep the installation's shared limit and are not counted in a pool, so a slow tracking request on a local server does not make a story turn wait for capacity. Without the setting, tracking uses the shared limit as before. The limit is read from the saved profile when each request runs, not from the frozen job, so a change applies to the next request of jobs and scans that already exist. It is always the limit of the profile that is asked, so a job that changed to its story model counts there. If that read fails, the request uses the limit the job was frozen with.

**Portability.**

| Operation | The setting |
| --- | --- |
| Branch | Copied. |
| Transfer to another world version | Copied, with the other provider assignments. |
| System Archive | A profile is exported as `characterSettings.characterTrackingProviderProfileId`, **Story provider** as `characterSettings.characterTrackingProviderChoice`, and **Default** not at all. Import keeps a profile when it is in the restored installation as a text profile, and changes to **Story provider** otherwise. A campaign without either key is on **Default**, also when the archive is older than the choice. |
| Campaign Archive | Not carried. An imported campaign is on **Default**. |

**Not verified against a live provider.** The routing, pool and deadline rules are covered by unit and integration tests with fixture providers.
