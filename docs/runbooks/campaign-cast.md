# Campaign cast operations

## Discovery rollout status

Automatic discovery has passed the phase-04 legacy-surface acceptance audit. `CAST_DISCOVERY_ENABLED` defaults to `false` and takes effect only while `CAST_EDITING_ENABLED` is also `true`. The worker and combined runtime roles process durable discovery jobs through a capacity-one optional lane when enabled. The API-only role does not run that lane. Accepted append and replacement commits enqueue discovery atomically using preparation saved outside the commit transaction. If preparation is unavailable, the story still commits with a failed discovery job labeled `admission_unavailable`. Lifecycle, coverage, retry controls, and physical-attempt limits are implemented. See the [acceptance evidence](../review/campaign-cast/phase-04-acceptance.md). Deployment remains an explicit operator action.

When discovery is enabled, API and worker text calls share PostgreSQL capacity leases. Apply migration `0109_text_provider_capacity` first. Set `TEXT_PROVIDER_CONCURRENCY` consistently on every API/worker replica (default `2`, range `1`–`1000`) and enable discovery consistently across those replicas; a replica with discovery disabled does not participate in this guard. The limit covers text/intent generation, including text preparation for illustrations, but not image or embedding requests. Waiting consumes the request deadline and does not reserve or dispatch a prepared physical attempt. Sequential fallback candidates retain the same capacity slot. Provider work holds no database connection for this guard.

Leases expire after the request deadline plus five seconds to recover capacity after process loss. Cancellation propagates to the transport and normal release waits for provider work to settle. This bounds live local leases; it cannot prove that a remote provider stopped processing after an aborted connection or crashed process. Rollback disables discovery and retains this operational table until all participating processes have stopped; leases are excluded from portable archives and carry no story content or credentials.

New discovery plans use the saved text-provider route and its exact qualified nonstream schema, a 120-second request deadline, and at most 4,096 output tokens (smaller provider/model limits still apply). The discovery job lease includes another 60 seconds for checkpoint and publication work. Existing frozen 30-second plans remain valid. Capacity deadline expiry is reported as `provider_timeout`, rather than caller cancellation. Physical calls are recorded under operation `cast_discovery`, attributed to the source campaign and turn. Checkpointed responses survive worker interruption and are reused for publication. Disabling discovery prevents new claims and publication without disabling manual editing; it retains jobs and evidence for recovery. No relationship inference is enabled by this gate.

To recover an exhausted scan created under the old limits after deploying this fix, cancel it, preview the same range, and start a new scan. The new scan adopts cancelled jobs without saved output using its newly frozen settings. Completed work and paid checkpoints remain intact. Attempt counts are retained: an exhausted turn will still require **Retry** in the new scan's controls before another paid request is allowed. Retrying the original scan alone keeps its original frozen settings. No production scan is automatically restarted by deployment.

Phases 02–03 provide manual supporting-character APIs, history/backup integration, and the legacy Story cast editor. Generation context and optional history backfill have separate gates. The Characters revamp adds a shared workspace in both Story clients; see the [revamp verification record](../review/campaign-cast/revamp-acceptance.md) for current checks. See the [implementation specification](../superpowers/plans/2026-09-22-campaign-cast.md).

## Generation context gate

`CAST_CONTEXT_ENABLED` defaults to `false` in runtime configuration, Compose and Swarm. It takes effect only when `CAST_EDITING_ENABLED` and `CAST_DISCOVERY_ENABLED` are also true. Configure all replicas consistently. The capability applies to newly queued jobs for campaigns enrolled in Story Memory; Story Memory Off retains its compatible generation path. The [phase-05 acceptance audit](../review/campaign-cast/phase-05-acceptance.md) records deterministic Action/Story Direction proof and the shared test-bootstrap limitation; this flag has not been enabled in a deployment.

Enabled jobs freeze cast authority with `generation-base-v4`, `story-v17-campaign-cast` and `current-continuity-v4`. Both Action and Story Direction include selected, source-linked cast records within existing context ceilings. User field corrections take precedence from their effective turn. Incomplete tracking is disclosed in private context, with stale dynamic fields omitted rather than asserted as current. Existing history remains available as dated evidence. The initial cast allocation is at most 3,000 tokens and 10% of available context; it does not increase campaign or provider budgets.

To roll back context injection for new jobs, set `CAST_CONTEXT_ENABLED=false` and restart/redeploy through the normal deployment procedure. Keep the compatible application version for in-flight jobs: their frozen cast capability and authority remain in force. Stored identities, evidence and edits are retained. Disabling discovery also prevents new jobs from enabling cast context, without clearing existing cast data. No relationship inference or automatic historical backfill is enabled by this flag.

## History scan rollout status

Phase 06 has passed its legacy-surface acceptance audit. `CAST_BACKFILL_ENABLED` defaults to `false` in runtime configuration, Compose and Swarm and requires editing plus discovery. The worker schedules explicitly persisted scans through the existing discovery lane; enabling the flag does not create scans or enumerate historical campaigns. Configure API and worker replicas consistently. See the [phase-06 acceptance record](../review/campaign-cast/phase-06-acceptance.md).

Disabling this flag stops scan scheduling, claims, retries and publication while retaining saved checkpoints and applied cast authority. Forward discovery remains available when its separate gate is on. Expired scan leases release the campaign running slot when forward work needs it. Keep additive scan migrations 0110–0111 and their provenance; their down migrations reject removal while retained operational records exist. No deployment has enabled this capability.

Scan endpoints are under `/api/v1/campaigns/:campaignId/cast/scans`: POST `/preview` validates the range and estimates remaining chunk requests; POST the collection explicitly starts a scan; GET the collection returns the latest scan and `capabilities.castBackfill`; GET `/:scanId` returns progress. POST `/:scanId/pause`, `/resume`, or `/cancel` with an empty object controls it. Preview/Start require `fromTurn`, `throughTurn`, `expectedBoundary`, and `idempotencyKey`; the server resolves ownership and text-provider selection. Requests reject additional fields. Repeated identical Start keys retain the original scan without repeating provider preparation. Failed preparation leaves no scan, and a changed boundary returns conflict after preparation. Read and cancel remain available when editing/backfill are disabled. Cancellation keeps already applied characters and evidence. Estimates exclude possible retries and do not promise exact cost.

For an explicit failed-turn retry, POST `/cast/scans/:scanId/retry` with `turnNumber`, `expectedCastRevision`, `expectedBoundary`, and `idempotencyKey`. Progress supplies `firstFailedTurn` for the next failure. Retry reuses discovery retry generations and preserves completed chunks, parsed checkpoints, and prior physical accounting. Repeating the same key for that scan turn grants no additional allowance. A paused scan stays paused; a cancelled scan cannot retry. A retry authorized through a scan becomes scan-controlled work, including a reused forward failure. If the reused forward job lacked admission, retry uses the execution plan frozen at scan Start. No fresh provider metadata lookup occurs inside the retry transaction. An oversized source without a dispatchable job cannot be repaired by spending another provider attempt. If a scan stops at a turn that already exhausted forward discovery, use **Retry turn** inside the existing scan to continue the range. The initial scan can show a failure before making a new provider request. If the player instead retries the original job through character tracking, publishing its final chunk also clears that turn’s scan failure. A paused scan stays paused.

Pause is checked again at physical reservation and dispatch. Responses already dispatched may finish accounting and checkpointing. A pause before any dispatch requeues the job without spending an attempt; already dispatched calls retain their accounting and exhausted allowances remain failed. Resume retains the original execution plan and checkpoints.

## Enable and disable editing

`CAST_EDITING_ENABLED` defaults to `false` in runtime configuration, Compose, and Swarm. After applying migrations through `0103_campaign_cast_lifecycle`, an operator can set it to `true` and restart/redeploy the API through the existing [deployment procedure](deployment.md). `/api/v1/meta` exposes `capabilities.castEditing`; cast read responses also include this capability. No deployment was performed as part of implementation.

Set the flag to `false` to stop new cast mutations. Reads and Campaign/System Archive preservation remain available. Keep stored authority and the additive schema in place; do not narrow historical-provenance constraints or delete tables as a feature rollback. The SQL down section only removes the operational boundary key and intentionally retains the widened provenance constraints. Older application versions without cast-aware archive support must not be used to export these campaigns.

## API contract

The server resolves the owner. Routes under `/api/v1/campaigns/:campaignId/cast` provide GET list, POST create, GET `/:characterId`, and PATCH `/:characterId`. Lists accept `query`, a UUID `cursor`, and `limit` from 1 to 50. Request bodies are limited to 64 KiB.

Writes require `expectedCastRevision`, `expectedBoundary` (turn number and timeline revision), and an `idempotencyKey`; edits also require `expectedCharacterRevision`. Read the current response before writing. Reusing an identical request returns its original receipt, even after another edit; reusing its key with different contents returns a conflict. On a stale-revision conflict, reread and reconcile rather than blindly resubmitting an old edit.

Create accepts a name, aliases, and a sparse profile. Edit supports name/aliases, `setOverrides`, `clearOverrides`, `pinned`, and `ignored`. Setting a field to an empty string deliberately overrides any discovered value; clearing that override restores the supported discovered value, or leaves the field unknown when none exists. Names are not identity keys, so two characters can share a name. There is no public delete operation.

Detail returns observations, current overrides, identity-event evidence, automatic attachments, and `unresolvedCandidateIds`. Writes to the Starting Character (the protagonist) are refused with one of two codes, listed after the table below; its profile authority stays in the existing protagonist system. Pin/ignore flags influence selection when the separate character-context gate is enabled.

| Response | Meaning |
| --- | --- |
| 404 `cast_not_found` | Missing or foreign resource |
| 409 `cast_revision_conflict` | Stale cast, character, or timeline boundary |
| 409 `cast_generation_active` | Queued, active, or recoverable generation prevents an authority edit |
| 409 `cast_idempotency_conflict` | Same key used with different input |
| 422 `cast_invalid_request` | Invalid contract or fiction value |
| 422 `cast_starting_character_fixed` | The Starting Character can never take this action. No `editorDestination` |
| 422 `cast_protagonist_read_only` | Use the existing protagonist editor; carries `editorDestination` |
| 503 `cast_editing_disabled` | Operator gate is off |

**Starting Character refusals.** Two codes cover a refused write to the Starting Character, both HTTP 422:

- `cast_starting_character_fixed`, with no `editorDestination`, for actions the Starting Character can never take:
  - Remove and Restore;
  - Merge on either side, including merge preview and a self-merge;
  - promotion preview and Promote;
  - a PATCH containing `ignored`, `name` or `aliases`, with or without other fields.
- `cast_protagonist_read_only`, with `editorDestination` pointing to `/api/v1/campaigns/{id}/character-profile`, for every other refused write:
  - a PATCH of other fields;
  - authored-profile;
  - draft preview;
  - observation decisions;
  - detach;
  - review detail accept and confirm.

Compatibility window: `cast_protagonist_read_only` keeps its `editorDestination` until one release after Part 3b ships, then retires. No client reads either code today.

## History and portability

Explicit identity review ignores aliases that repeat the proposed name. Attaching to a selected existing character can resolve pronoun-based identity evidence without a literal name in the quotation. This identity-only decision preserves the target's name and aliases; source integrity, ownership, current-history, instruction, and hypothetical-identity checks still apply. Attribute observations are validated separately under the existing stricter rules, and unsupported details remain pending. Automatic discovery and new-character creation still require name evidence.

`GET /api/v1/campaigns/:campaignId/cast/discovery` reports the independent discovery capability, forward enrollment start, contiguous tracked-through watermark, first gap, and unresolved identity count. The first eligible accepted source records enrollment; earlier history is not implicitly tracked. Missing or failed source revisions stop the watermark even when later sources completed. Automatic jobs run in turn order, and a job waiting for its automatic retry still holds later turns. A job that has failed for good does not: later turns keep being tracked, and the failed turn stays a reported gap until it is retried. The Characters screen counts failed turns in its headline and shows **Retry character tracking** beside it. Correcting a completed source withdraws its coverage until the replacement finishes; rewinding before enrollment clears it. Unresolved identity candidates do not themselves make successfully processed narration incomplete.

Migration `0107_campaign_cast_coverage` adds the enrollment start and backfills existing active discovery jobs. Enrollment and jobs are operational state excluded from archives; restored/branched/transferred authority does not imply historical discovery coverage. Branches and world transfers inherit an enrolled source's forward enrollment starting after the copied history. They do not copy jobs, leases, failures, or pending proposals, and do not initiate a history scan. Unenrolled sources remain unenrolled until their first eligible accepted turn. Rollback can disable discovery while retaining editing and recorded evidence. The migration's down direction drops only the enrollment column.

The legacy Characters panel displays this status and provides **Refresh characters**. Tracking-status failures leave saved characters accessible. **Review character matches** shows pending source quotes, a source-turn link, existing-character search and profile preview, and explicit attach/create actions. Eligible failed jobs expose **Retry character tracking**. A conflict requires refresh; provider recovery errors leave the same retry request available. Shared provider concurrency remains pending, so do not enable automatic discovery as a released feature yet. The old placeholder tracking fields were removed from the cast snapshot/list contract; consumers must read the dedicated status endpoint. No web-next UI was changed in this slice.

`GET /cast/candidates` accepts an optional UUID cursor and a limit of 1–50 (default 20). `POST /cast/candidates/:candidateId/resolve` accepts the standard expected cast revision, boundary, and idempotency key plus either `{ action: "attach", characterId }` or `{ action: "create" }`. It uses the editing capability. Source correction, a stale boundary, or active generation prevents a new application; matching receipt replay returns the original result while its source remains current. Unsupported identity evidence still fails validation. A valid identity can be saved even when some or all proposed attributes fail validation: only supported observations are applied, and `pendingObservations` records the original indexes and reasons for withheld details. The original proposal stays intact and pending. Applied identity decisions are recorded as source-backed mentions, preserving last-seen history and archive recovery without inventing profile facts or overwriting the main-character profile.

After partial resolution, the unfiltered candidate list includes `resolvedCharacterId` and projects only the withheld observations. The Character matches screen requests `view=matches`, which excludes identities already attached or created and candidates explicitly linked to ignored cast identities before pagination. It does not hide unresolved people merely because they share a name. The default `view=all` retains access to pending evidence, and ignoring a character does not delete it; removing Ignore makes unresolved matches for that identity visible again. Pending-evidence counts may still include withheld details for a saved identity. Manual edits can record confirmed details; they do not silently approve or clear the pending evidence. The Characters detail inbox now provides explicit confirmation and dismissal; confirmation stores a user correction, while dismissal changes only the operational inbox. Existing pending candidates need no migration or new scan: after deploying the updated API and browser assets, reload matches and repeat the identity decision.

Rewind/undo removes cast edits and identities beyond the retained history boundary. Retained source-supported observations and explicit edits remain; discarded future edits cannot return when a new timeline reaches the same turn number. Branching remaps retained character, event, observation, and turn IDs into the destination campaign. Claims retain their speaker identities even when those identities are currently hidden.

Narration correction and accepted-turn replacement invalidate facts whose effective source revision/hash no longer matches. User overrides remain authoritative. Each boundary change advances a timeline revision so stale internal batches cannot recreate discarded state. The same transaction reconciles already-enrolled discovery sources: discarded or changed sources lose their jobs and pending candidates; changed retained narration is queued with its frozen admission. Unchanged retained sources advance to the new timeline while preserving published chunks, parsed checkpoints, retry counts, and failure status. Active leases are revoked. No new source is enrolled by this reconciliation, and disabled workers remain disabled.

Cross-world transfer retains historical origins and effective narration corrections. Campaign imports remap IDs and bind ownership to the server-resolved destination owner. If the source world is absent from a Campaign Archive, `historical_world` stores provenance without claiming that the source entity belongs to the destination world.

Campaign Archives and System Archives embed version 1 cast authority: identities and retained events/evidence, including blanks, flags, and overrides. They omit projection caches, operational receipts, provider payloads, and leases. Import validates bounds, chronology, and references before writing, then rebuilds projections. Old archives without cast remain valid; unknown newer cast versions fail explicitly. Archive preservation does not depend on the editing gate.

## Verification and recovery

The Characters panel exposes **Scan earlier story** when backfill is enabled or a prior scan exists. Preview a continuous accepted-turn range before Start; the preview reports the selected model, estimated requests and already completed turns. Estimates exclude retries and are not price quotes. The open panel updates scan progress and automatic tracking counts every four seconds. A requested scan gets the next eligible job ahead of the automatic backlog after any current lease finishes. Matching automatic work is reused. Pause/Resume controls new scan dispatch, and Cancel stops remaining scan work while retaining applied characters. Retry failed turns through the scan controls so progress and physical-call accounting remain atomic. Earlier history outside the selected range remains untracked. Pending character matches require separate review.

Discovery recognizes both playable characters and character/person/NPC entities from the campaign's pinned world version. It sends source-relevant identities plus the protagonist, capped at 24 entries and 2,000 estimated identity tokens; the complete captured roster remains available for identity validation. Hints contain short complete fiction values only. Ambiguous names or conflicting world IDs require explicit review instead of automatic merging. This selection affects extraction only; generation-context integration remains phase 05.

Automatic discovery allows two physical provider dispatches per job/source chunk across fallback routes and worker reclaims. Unknown dispatched outcomes consume the allowance; unsent reservations and checkpoint publication do not. Later chunks receive their own allowance. Migration `0108_campaign_cast_discovery_retry` supplies explicit retry generations and idempotent receipts, preserving prior accounting while granting a fresh two-call allowance. It also preserves completed chunks and saved output. Use `POST /cast/discovery/:jobId/retry` with `expectedCastRevision`, `expectedBoundary`, and `idempotencyKey`, or the legacy Retry button. Repeating the same request returns its original generation. Existing frozen admission is retained; admission-unavailable jobs prepare the selected/default text provider outside the write transaction and revalidate before queuing. Recovery failures return 503 without modifying the failed job. Do not reset attempts or generations directly in the database. Down migration rejects nonzero retry generations; disable discovery for operational rollback. Retry receipts are operational and excluded from archives. Shared provider concurrency is described in the rollout section above. An exhausted allowance currently surfaces through the generic discovery provider-failure diagnostic.

See the [revamp verification record](../review/campaign-cast/revamp-acceptance.md) for current evidence and verification limits; the [phase 02 handoff](../review/campaign-cast/phase-02.md) records the earlier release. Cast projections are rebuilt from retained authority and revalidate source narration on reads. Accepted turns and user edits remain the recovery sources; do not repair a disagreement by rewriting the cached profile directly.


## Characters revamp and automatic matching

Apply additive migrations `0117_cast_attachment_metadata`, `0118_cast_detach_review`, `0119_cast_detail_decisions`, and `0120_cast_workspace_revision` before using the revised clients. `CAST_AUTO_MATCH_ENABLED` defaults to false and requires editing and discovery. Configure it consistently in the combined role or both Swarm services. New admissions use strict matching with `cast-discovery-prompt-v1` unless the effective auto-match gate is enabled; eligible new admissions then freeze `unique_name` and `cast-discovery-prompt-v2`. The output protocol remains `cast-discovery-v1`.

Turning off only auto-match stops new relaxed admissions. Already admitted jobs retain their policy and can drain. Turning off discovery stops claims/publication under the existing gate. Editing, source history, and **Not this character** remain available when editing is enabled. Ambiguous names, competing aliases, and uncertain details still require review. An automatic identity association does not establish physical presence.

Undo appends a detach event; it does not erase a character or rewrite accepted turns. Durable attachment metadata carries the source ranges and affected observations. The inbox reconstructs an identity-only review item from retained valid narration when the original extraction candidate has expired or was omitted from an archive. This requires no provider request. Source correction invalidates evidence, and rewind replays only decisions retained at that boundary.

The combined review inbox requests `view=review` and distinguishes dated observations from user corrections. An `accept` detail decision takes the unchanged, eligible value from the stored proposal, checks the retained narration, and records a fact with its source turn, revision, paragraph, quote and hash. The receipt links the resulting observation; retrying the same request cannot append it twice. Existing `confirm` requests retain override semantics, including intentionally blank values. Existing overrides are not reinterpreted. Dismissing adds no fact. Earlier clients can continue requesting `matches` and `details` without receiving the new eligibility field.

For installations that want fewer manual matches, explicitly set `CAST_AUTO_MATCH_ENABLED=true` on the combined runtime or consistently on API and worker replicas, with editing and discovery enabled. This applies to newly admitted work. It does not clear old inbox items or change frozen scans; remaining ambiguous identities still need review. No deployment change or historical scan is implied by installing the review interface.

Dismissals suppress matching observation content from the same turn and narration revision across retained review proposals, including a repeat scan. A changed observation or narration can be reviewed again. Workspace diagnostics report retained identity decisions and confirmed or dismissed fields as aggregate counts capped at 10,000; they include no names or quotations.

While `CAST_AUTO_MATCH_ENABLED` is effective (it requires discovery and editing), character text references are recorded without a provider call after accepted narration and narration corrections. With auto-match off, no lexical mention work runs. **Last mentioned** is textual recency; **last observed** remains established evidence. Neither alone claims current location or presence. Optional mention failures roll back to a savepoint and do not reject an accepted story.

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
- `0139_campaign_character_settings` adds the campaign columns `character_tracking` (nullable; null means a legacy campaign), `auto_flesh_out_new_characters` and `auto_photo_new_characters`. They appear in the campaign summary and sync, and are copied on branch and transfer. Both archives emit them only when they differ from the defaults. No R0 path sets them: `character_tracking` stays null and both auto flags stay false, unless an imported archive carries non-default values.

**World photo references.** World content accepts an optional `photoAssetId` on playable characters and cast seed profiles, but R0 has no writer for it and does not carry it through the Campaign Archive:

- World create and standalone world import strip incoming assignments. Draft saves preserve existing bound photos by roster character ID, including when an older client omits the photo field. Publishing preserves those links. Deleting a character removes its photo link with it. R0 refuses a draft save that would change a remaining character's photo, set it to null or remove the `world_version_asset` binding it still needs; the failure is `invalid_transition` with an issue of code `photo_change_unsupported` naming the character. A stored link that no `world_version_asset` binds is not authority and is dropped on save and publish, as before.
- Campaign Archive import strips world roster photo assignments from the embedded world content and campaign character snapshot. Historical cast receipt photos, including seed-profile references, travel with the archive asset inventory and use the destination asset IDs on restore. A receipt carrying one of these references requires cast format v6.
- The System Archive export emits a playable character's `photoAssetId` only when the same world version binds that asset as a `world_version_asset`. Otherwise it omits the key. System Archive import checks the same binding. A photo in the frozen campaign character snapshot is exported only when it resolves to a world-version asset in the character's source world, including after campaign transfer. Otherwise the export omits the key from that campaign's record instead of failing the backup. Import refuses a snapshot photo it receives that is not bound that way.

**Cast state after rollback.** Current and detail reads overlay the Starting Character's recorded situation on the authored profile. Seeded characters retain authored appearance and expose eligible tracked facts. Death persists across automatic supersession until reviewed or its source is invalidated or retracted. Stored proposals on newer fields remain readable in the review inbox. R0 can dismiss them and continues to gate confirmation and acceptance on writer support. Details on fields R0 itself writes keep their earlier rules, so dismissing a fixed authored field of a seeded character is still refused with `cast_fixed_field_override`. Merge preview and commit agree: both reject with `cast_merge_invalid` a merge that would need an unsupported tracked-field resolution, and a newer-field observation held only by the source travels with the merge as an observation.

**Other readers.** The story-only protocol schema accepts `story-only-v1` and `story-only-v2`; writers still emit v1 and the database CHECK constraints stay v1-only until R1. Campaign Archive validation accepts cast archive format v5 and v6 from one shared supported-version list.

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

**Migration 0141.** `0141_campaign_character_matching` is additive. It adds `campaigns.character_matching` (text, nullable, CHECK `confident_v3` or `strict`; NULL means the installation decides) and `campaigns.non_character_rules` (jsonb array, NOT NULL, default `[]`). The values appear in the campaign summary and sync, and branch and transfer copy them. Nothing in this release sets them. Cast v7, the three new journal commands and the world `pointOfViewEligible` field are TypeScript schema changes with no migration.

**Archive compatibility.** The readers accept these shapes:

- Cast archive `formatVersion: 7` carries the `set_point_of_view_eligible`, `learn_alias` and `forget_alias` commands and the projection fields `pointOfViewEligible` and `learnedAliases`. The cast block stays at version 6 or lower when none of them is present.
- Campaign Archive payload version 7 carries the matching setting and Non-character rules. The payload stays at version 6 or lower, byte for byte, when the setting is null and the rules are empty.
- System Archive world rosters and character snapshots accept `pointOfViewEligible`. Campaign records accept `characterSettings.characterMatching` and `characterSettings.nonCharacterRules`, written only when non-default.
- An older binary refuses these archives instead of dropping data. It rejects cast format v7 and campaign payload v7 as unsupported versions, and its strict System Archive schemas reject the new keys. A newer unknown version fails with the existing `*_version_unsupported` code.
- Cast archive `formatVersion: 7` also carries these Starting Character shapes: an Automatic match attachment and its `detach`, `retract_observation` and `restore_observation` of its turn facts, and `pin`. `castArchiveNeedsV7` raises export to v7 when any appear. No live code path writes pin, retract or detach on the Starting Character yet; only imports and the existing discovery attachment can produce them.
- Fixed export bug: before this release, a campaign holding an Automatic match on the Starting Character failed to export, because discovery publication wrote an attachment that validation refused. It now exports as cast archive v7 and re-imports to the same projection.
- The Starting Character is always a Point-of-View Candidate and its value is never stored, so a stored `set_point_of_view_eligible` for it is refused on import.

**Held work after rollback.** After a rollback from a binary that writes these shapes to this reader binary, this binary never runs work frozen by the newer binary, and never fails it or charges it an attempt:

- Cast discovery and history-scan jobs frozen with identity policy `confident_v3` (prompt `cast-discovery-prompt-v3`) stay `queued`. This binary does not claim them, and a later automatic job in the same campaign waits behind a held one so turns stay in order. Discovery itself refuses `confident_v3` with `cast_identity_policy_upgrade_required`. A held job runs once a binary that writes `confident_v3` is deployed again; to unblock the campaign sooner, cancel the scan.
- A generation job parks as `recoverable` with error code `story_memory_policy_worker_incompatible` and the diagnostic `prompt_protocol_upgrade_required` when its frozen input has any of these:
  - Story Memory protocol `story-v20-point-of-view`, which a newer binary always pairs with context policy `current-continuity-v10` or `current-continuity-v11`
  - base identity `generation-base-v5`
  - a `context_options.pointOfView` whose `characterId` is not null. A `pointOfView` of `{ "characterId": null }` with an older Story Memory protocol and base identity does not park the job; it runs.
- A parked generation job does not run again, on this binary or on a newer one. Retry refuses `story_memory_policy_worker_incompatible` on every binary, and nothing re-runs a `recoverable` job automatically. Its input stays intact, but it blocks new turns, player settings updates and cast scans in its campaign until the player discards it. The only recovery is the diagnostic's own action, `discard_and_reenqueue`: discard the job and submit the turn again. A turn submitted again on this binary loses the Point-of-View Character the player chose.
- This binary ignores a campaign's stored matching setting. A campaign set to `strict`, for example, gets the installation's identity policy for new discovery jobs, which may be `unique_name`. The stored value is kept and takes effect again once a binary that reads it is deployed.

**Down migration.** The 0141 down migration raises `campaign matching settings in use` while any campaign has a non-NULL `character_matching` or a non-empty `non_character_rules`. Do not delete data to force a downgrade. Cast v7 journal commands live in the cast event journal and have no migration, so the down migration does not see them; restore a recovery set taken before the first writer instead.

**Rollback boundaries.** No writer exists in this phase. Each of these phases ships the first writer of a shape listed above, and each is a rollback boundary:

- Phase 4: world `pointOfViewEligible`.
- Phase 5: cast `pointOfViewEligible`.
- Phase 7a: `confident_v3` admissions, the per-campaign matching setting, Non-character rules and Learned aliases.
- Phase 8: the Point-of-View job input, the new context policies, `story-v20-point-of-view` and `generation-base-v5`.

Before enabling any of them, replace every API, worker and import node with a binary that has these readers and verify no older image remains. After one ships, roll back only by redeploying a binary that has these readers, never an older one. Rolling deploys are not supported; see [Deployment and rollback](deployment.md#character-editor-redesign-reader-rollout-and-rollback).

Importing an archive into this binary is itself a rollback boundary for that installation when the archive carries any of the following, because an older binary cannot read them and down migration 0141 refuses while the settings are in use:

- cast format v7 data: the three new journal commands, `pointOfViewEligible` or `learnedAliases`
- a non-default campaign matching setting or Non-character rules
- a world roster or character snapshot `pointOfViewEligible`

An older binary cannot parse v7 journal commands, so cast projection and generation for that campaign break. To roll back after such an import, restore a recovery set taken before the import and account for later writes; do not delete data to force a downgrade.
