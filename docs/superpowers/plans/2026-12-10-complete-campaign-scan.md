# Complete Campaign Scan Implementation Plan

> **For agentic workers:** this is the overall plan for four releases. Write a task-by-task plan for each release before coding it. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user can start a scan of the whole story from the campaign screen, send it to a provider they choose, leave it running for days, and clear existing tracking data to start again. New turns can be tracked by the same provider, so character matching and profile updates no longer depend on the story provider.

**Architecture:**
- The existing history scan is extended, not replaced. `campaign_cast_scans`, `campaign_cast_scan_sources` and the worker's cast-discovery lane already give durable, resumable, per-turn work with paid checkpoints.
- A campaign gains a **character tracking provider** (profile and model). New-turn tracking and scans both resolve it. A scan may override it for that scan only.
- Slow providers are handled by two optional settings on the provider profile: a tracking request deadline and a tracking concurrency limit with its own capacity pool.
- The scan scheduler changes from "stop on the first problem" to "keep going": failed turns are collected, provider outages back off and resume, and story changes re-plan the affected turns.
- **Clear tracking data** removes what tracking recorded automatically and keeps characters and every user decision.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify routes, Vitest unit and integration suites, VitePress docs.

**Starting point:** [campaign cast runbook](../../runbooks/campaign-cast.md), sections *History scan rollout status* and *Verification and recovery*. `CAST_BACKFILL_ENABLED` defaults to `false` and has not been enabled in a deployment.

## Decisions made with the user (2026-12-10)

1. **Provider: either kind, chosen per scan.** A slow local model and a hosted model are both supported. Deadline and concurrency are settings of the provider profile.
2. **New turns use the selected provider too.** It is a campaign setting. Empty means the story text provider, as today.
3. **Clear keeps characters.** It removes automatic Observations, Automatic matches, pending review items, scan and job records, and coverage. Characters, user edits, merges, photos, Learned aliases, Non-character rules and point-of-view history stay.
4. **Partial character context during a re-scan is accepted, with a warning.** No shadow copy.
5. **Dismissed review items survive a Clear.** The **Dismissed** list with **Undo** is the way to reverse one.
6. **A character that exists only because of tracking survives a Clear** as a matching target. The user removes a wrong one themself.
7. **A running scan follows new turns.** Turns written while it runs are tracked in order when the scan reaches them, not ahead of it.

## Rulings made while planning

The user accepted rulings 1 to 8 on 2026-12-10. Rulings 9 and 10 follow from the code check recorded under *Confirmed in the code* and have not been put to the user one by one.

1. **Clear deletes the campaign's discovery jobs, receipts, retries and candidates. It does not cancel them.**
   - **Why:** a new scan adopts a cancelled job and republishes its saved output. That would bring back the data just cleared, from the old provider.
   - **Cost:** paid checkpoints are lost. "Rebuild from saved output" is left out of the first version. Usage records in `prepared_text_physical_attempts` stay.
2. **Clear keeps matches confirmed in review and details the user accepted or confirmed.** They are user decisions. The re-scan must treat such a passage as answered; see Review Focus 2.
3. **Clear rebuilds provider-free character text references** (**Last mentioned**) instead of dropping them. They cost no provider call.
4. **A scan that follows new turns holds new-turn tracking behind it, also while paused.** Cancelling the scan releases those turns to ordinary tracking. The screen says how many turns are waiting.
5. **Scan work loses its priority over other campaigns.** Inside its own campaign the scan head still runs first. Across campaigns the lane takes the job that has waited longest.
6. **A scan does not start automatic Flesh out or automatic photos** for the characters it creates, unless the user turns that on for the scan. A first whole-story scan can create hundreds of characters.
7. **The spend cap is a request count.** It is the one figure known for every provider. Tokens used are shown when the provider reports them.
8. **The scan's matching follows the campaign setting when the scan starts.** The start dialog recommends **Automatic when confident** when the campaign is on **Always ask**, because a whole-story scan otherwise fills **Needs attention**.
9. **Clear also keeps an Automatic match the user undid, with its undo.** "Not this person" is a user decision. Without it the re-scan would attach the same passage to the same character again.
10. **The tracking deadline is the provider profile's own request deadline, and never less than 300 seconds.** Profiles already have one (5 seconds to 60 minutes). Tracking ignores it today and always uses 300 seconds; a shorter profile value must not make tracking stricter than it is now.

## Global Constraints

- **Gate:** every new scan capability stays behind `CAST_BACKFILL_ENABLED`, with editing and discovery on. Clear needs editing only.
- **Frozen per scan:** provider profile, model, execution plan, deadline, identity policy and prompt. A later settings change affects new scans and new-turn admissions only.
- **Order:** turns are processed in turn order inside a campaign. Each turn sees the characters found in earlier turns.
- **Operational data:** scans, jobs, capacity leases and the new columns on them are excluded from archives, branches and transfers, as today.
- **The campaign tracking provider** is carried the way `campaigns.text_provider_profile_id` is carried on branch, transfer and import. Check that path and copy it; do not invent a second rule.
- **Generation lock:** starting a scan, retrying and Clear are refused with `cast_generation_active` while a generation is queued, active or recoverable.
- **Copy:** user-facing text says **Character tracking**, never "cast discovery" (`CONTEXT.md` in the repository root). Actions are **Scan whole story** and **Clear tracking data**.
- **Migrations:** the next free number was `0156` on 2026-12-10. Other sessions add migrations; take the next free number when each release starts.
- **Commands:**
  - Unit: `pnpm vitest run <files>`.
  - Integration: set `INFINITEQUEST_TEST_DATABASE_URL`, then `pnpm vitest run --config vitest.integration.config.ts <files>`.
  - Types: `pnpm check`. Docs: `pnpm --dir docs build`.

## Review Focus

1. **Clear while a worker holds a lease.** The worker's publish must find no job and write nothing. A reply that arrives after Clear must not create an Observation.
2. **Re-scan over a passage the user already answered.** A kept confirmed match or accepted detail must not come back as a new review item or a duplicate Observation.
3. **Rewind, correction or replaced turn on day two.** The scan keeps its finished turns, re-plans only the changed ones and never publishes against a discarded narration.
4. **Provider down for six hours.** No turn fails for good, no request budget is burned on retries, and the scan resumes without the user.
5. **A deployment restart in the middle of a turn.** The lease expires, the checkpoint is reused, and the request is not paid twice.
6. **A slow provider and a story turn at the same moment.** Story generation never waits for a tracking request on the slow provider.
7. **Rollback after a scan froze a deadline that an older binary rejects.** The older binary must hold that work, not fail it. See Release A, Task A1.
8. **Two scans, two campaigns, one lane.** Neither starves the other, and neither starves ordinary tracking.

## Confirmed in the code (2026-12-10)

1. **Provider profile options.** `provider_profiles.request_timeout_ms` already exists (default 300000, CHECK 5000 to 3600000) and is in the profile contract and settings. `prepareCastDiscoveryExecution` overwrites it with `CAST_DISCOVERY_TIMEOUT_MS`. No new deadline setting is needed (ruling 10). There is no per-profile concurrency: `text_provider_capacity_leases` has only `id` and `expires_at`, and `text-provider-capacity-repository.ts` counts every row against one limit under one advisory lock. A per-profile pool needs a new profile column and a pool key on the lease table.
2. **A kept confirmed match does not stop the same passage coming back.** `applyValidatedCastDiscovery` never looks for an earlier answer to the passage. Its idempotency keys contain the job id, so a new job writes new events. The only reuse it has is review dismissals. On a re-scan after Clear:
   - a confirmed match that taught a Learned alias would attach again automatically, writing a second mention and second Observations for the same passage;
   - a confirmed match that taught nothing (a pronoun, a shared surname) would return to **Needs attention**;
   - an undone Automatic match would attach to the same character again.
   A new check is needed: Task C2. What makes it possible: a confirmed match writes an Attachment with `sourceRanges` and a `learn_alias` command in the same event, and an undo writes a `detach` event that names the attachment's event.
3. **A Campaign Archive cannot be stored on the server.** `GET /api/v1/campaigns/:campaignId/export` streams a download. Only System Archive exports are stored jobs, and they cover the whole owner. The safety step is a download link and a tick box.
4. **How a rewind re-stamps jobs.** `reconcileCastDiscoveryBoundary` handles each job that is not cancelled:
   - *unchanged and retained:* it sets `timeline_revision`, rewrites `timelineRevision` inside `source` and every chunk, returns a running job to `queued` and clears the lease. Attempts, checkpoints and published chunks stay.
   - *changed or beyond the boundary:* it cancels the job and its pending candidates. A changed turn that is retained gets a new job with its original frozen admission and no `scan_id`.
   Scan sources can follow the same two cases. The new job of a changed turn is picked up by the scan through the existing source match in the claim query.
5. **Token usage and cost are recorded.** `prepared_text_physical_attempts` has `usage` and `reported_cost`, written when an attempt completes, and `accountingSummary` in `prepared-text-attempt-repository.ts` already adds them up. They are empty when a provider reports nothing, which is likely for local models.

## File structure

| File | Change |
| --- | --- |
| `database/migrations/<next>_campaign_tracking_provider.sql` | Campaign tracking provider columns; profile tracking options |
| `database/migrations/<next>_cast_scan_unattended.sql` | Scan columns: `follow`, `pause_reason`, `resume_at`, `request_budget`, provider selection, automation option |
| `packages/contracts/src/campaign-cast-backfill.ts` | Request, preview and progress shapes |
| `packages/contracts/src/campaign-cast-discovery.ts` | `isCastDiscoveryTimeout` accepts a range |
| `packages/contracts/src/campaign-character-settings.ts` | Tracking provider setting |
| `packages/application/src/campaign-cast/backfill.ts` | Application interface; whole-story range rule |
| `packages/database/src/campaign-cast-backfill-repository.ts` | Scheduler: skip failures, backoff, follow, re-plan, budget |
| `packages/database/src/campaign-cast-job-repository.ts` | Claim order; hold new-turn jobs behind a following scan |
| `packages/database/src/campaign-cast-lifecycle.ts` | Re-plan scans on a boundary change instead of cancelling |
| Create `packages/database/src/campaign-cast-tracking-clear.ts` | Clear tracking data |
| `packages/database/src/text-provider-capacity-repository.ts` | Per-profile capacity pool |
| `packages/database/src/provider-repository.ts`, `packages/contracts/src/provider-profile-view.ts` | Profile tracking concurrency |
| `packages/database/src/campaign-cast-discovery-publication.ts` | Answered-passage check; automation option |
| `packages/database/src/prepared-text-attempt-repository.ts` | Usage and cost totals for a scan |
| `services/runtime/src/campaign-cast-backfill-composition.ts` | Resolve the selected provider |
| `services/runtime/src/provider-application-composition.ts` | New-turn admission resolves the campaign tracking provider |
| `services/api/src/campaign-cast-scan-routes.ts`, `campaign-cast-routes.ts` | Scan fields; Clear route |
| `packages/client-web/src/campaign-cast-api.ts`, `watch-cast-scan.ts` | Client calls and polling |
| `packages/client-core/src/characters/tracking-setting.ts` | Shared presentation |
| `apps/web/src/character-editor/character-settings-view.ts`, `campaign-cast-scan-panel.ts` | Nexus campaign screen |
| `apps/web-next/src/campaign-characters.ts` and the campaign settings section | web-next campaign screen |
| `docs/runbooks/campaign-cast.md`, `deployment.md`, `docs/player-guide/characters-and-stats.md` | Operations and player docs |

## Release A: Provider selection

**Outcome:** the campaign has a tracking provider, a scan can name one, and a slow provider does not block the story.

**Detailed plan:** [Release A task plan](2026-12-10-complete-campaign-scan-release-a.md). It supersedes the task outlines below where they differ. The differences, all from reading the code:
- The setting is a provider profile only, with no separate model. A profile already names its model or preset.
- Tracking concurrency is a key in the profile's `configuration`, not a column.
- There is no "hold" for an unreadable deadline. The reader accepts the whole range a profile can have, and ships in its own deployment before the first writer.
- Only `openrouter` and `openai_compatible` text profiles can track characters. A local model is reached through an `openai_compatible` profile.

### Task A1: Readers first

- [ ] Widen `isCastDiscoveryTimeout` to accept 30000, 120000 and any whole number of milliseconds from 300000 to 3600000, the profile maximum. Ship this reader before any writer.
- [ ] Make a job or scan whose frozen deadline the binary does not accept stay `queued` and unclaimed, the way work frozen by a newer build is held today.
- [ ] Tests: a snapshot with a 20-minute deadline parses; an out-of-range value is held, not failed, and costs no attempt.

**Rollback boundary:** the first scan or admission frozen with a deadline other than 30, 120 or 300 seconds. Before A1, a binary throws on that snapshot. Roll back only to a binary that has A1.

### Task A2: Provider profile tracking options

- [ ] `prepareCastDiscoveryExecution` freezes `max(300000, profile.requestTimeoutMs)` in place of `CAST_DISCOVERY_TIMEOUT_MS`. No new deadline setting.
- [ ] Migration: `provider_profiles.tracking_concurrency` (nullable integer, 1 to 1000; NULL means the shared `TEXT_PROVIDER_CONCURRENCY` pool) and `text_provider_capacity_leases.pool_key` (nullable text; NULL is the shared pool).
- [ ] Add `trackingConcurrency` to the profile contract, repository and settings form. Show it for text profiles only.
- [ ] `text-provider-capacity-repository.ts` counts leases per pool key. A tracking request for a profile with its own limit takes a lease keyed by the profile id and none from the shared pool. The advisory lock and the expiry of deadline plus five seconds stay.
- [ ] Tests: a profile pool of one never delays a story request; two tracking requests on it run one after the other; a profile with a 20-minute deadline freezes 20 minutes and a 60-second one freezes 300 seconds.

### Task A3: Campaign tracking provider

- [ ] Migration: `campaigns.character_tracking_provider_profile_id` (nullable, owner-scoped foreign key like `text_provider_profile_id`) and `character_tracking_model` (nullable text).
- [ ] Accept and return both on campaign create, `PATCH /api/v1/campaigns/:campaignId`, the campaign summary and sync.
- [ ] New-turn admission (`prepareCampaignCastDiscoveryExecution`) resolves the tracking provider when set, else the story text provider.
- [ ] A profile that is missing or unusable at admission records the existing `admission_unavailable` failure. The story turn still commits.
- [ ] Carry or drop the setting on branch, transfer and archive import exactly as the text provider profile is handled.
- [ ] Tests: admission uses the tracking provider; clearing the setting returns to the story provider; a deleted profile gives `admission_unavailable`.

### Task A4: Provider on the scan request

- [ ] `castBackfillRequestSchema` gains optional `providerProfileId` and `modelId`. They are part of the request hash.
- [ ] `prepare` in `campaign-cast-backfill-composition.ts` resolves, in order: the request, the campaign tracking provider, the story text provider.
- [ ] Preview already returns `providerProfileId` and `selection`; add the frozen deadline so the screen can show it.
- [ ] Tests: preview and start with a chosen profile; a foreign profile id is refused as `cast_invalid_request`; replay with the same key and a different provider is `cast_idempotency_conflict`.

## Release B: Unattended running

**Detailed plan:** [Release B task plan](2026-12-10-complete-campaign-scan-release-b.md). It supersedes the task outlines below where they differ: the scan-automation switch (B8) is dropped because a scan already runs no automatic Flesh out or photos, and the tasks are reordered.

**Outcome:** a scan of the whole story finishes without the user, across provider outages, restarts and story changes.

### Task B1: Scan columns and progress

- [ ] Migration: `follow boolean`, `pause_reason` (`user`, `provider_wait`, `budget`, `tracking_off`), `resume_at`, `request_budget`, `requests_used`, `run_automation boolean`.
- [ ] Progress adds `pauseReason`, `resumeAt`, `requestsUsed`, `requestBudget`, `waitingNewTurns` and the first 50 failed turn numbers with their diagnostic.
- [ ] Progress adds tokens used and reported cost for the scan's jobs, from the existing `accountingSummary`. Both are omitted when the provider reported none.
- [ ] Replace the per-poll full review read in `readProgress` with a count query.

### Task B2: Keep going past a failed turn

- [ ] `scheduleNext` marks a failed source and moves to the next pending one. The scan stays `running`.
- [ ] When no pending source is left, the scan ends as `complete` or, with failures, `failed` with its list.
- [ ] Add `POST /cast/scans/:scanId/retry-failed`, which grants one retry generation to every failed turn under the existing fences. The single-turn retry stays.
- [ ] Tests: turn 5 of 10 fails; turns 6 to 10 complete; retry-failed finishes the scan; receipts replay.

### Task B3: Provider backoff

- [ ] After three consecutive turns fail with `provider_timeout` or `provider_failed`, the scan pauses itself with `provider_wait` and a `resume_at`: 1 minute, doubling to a cap of 1 hour.
- [ ] At `resume_at` the scheduler requeues those turns with a new retry generation and continues. One success resets the delay.
- [ ] A turn gets at most five automatic generations. After that it is a failed turn under B2.
- [ ] `invalid_output` and `output_limit` do not count as an outage.
- [ ] Tests with a fake clock: a six-hour outage ends with every turn complete and no turn failed for good.

### Task B4: Request budget

- [ ] Count dispatched physical attempts for the scan's jobs into `requests_used`.
- [ ] When `request_budget` is reached the scan pauses with `budget`. Resume requires a higher budget.
- [ ] Tests: the budget stops dispatch at the reservation check, as pause does today.

### Task B5: Re-plan on story changes

- [ ] `applyCastBoundaryChange` stops calling `cancelCastScansWithClient` for a scan. In the same transaction, after `reconcileCastDiscoveryBoundary`:
  - delete scan sources beyond the new boundary and lower `through_turn`;
  - for an unchanged source, rewrite `timelineRevision` inside `source`, as the job reconciliation does, and keep its status;
  - for a changed source, store the rebuilt source and set it to `pending`. The scan adopts the job that reconciliation queued for that turn.
- [ ] A scan left with no source ends as `complete`.
- [ ] `scheduleNext` treats a head source whose narration hash changed the same way, in place of `cancelScan`.
- [ ] `scheduleNext` validates only the head source each tick, not every source.
- [ ] Tests: rewind into the scanned range, a narration correction of a finished turn, and a replaced latest turn. Each keeps the scan alive and its other turns complete.

### Task B6: Follow new turns

- [ ] A scan started with `follow` appends a source for each accepted turn beyond `through_turn` and raises `through_turn`.
- [ ] While a following scan is `queued`, `running` or `paused`, the claim query does not pick the campaign's new-turn jobs beyond the scan head. Cancel releases them.
- [ ] A whole-story scan starts at turn 1 or at the first untracked turn; `validateCastBackfillRange` keeps its rule for partial ranges.
- [ ] Tests: turns written during a scan are tracked in order after the backlog; a paused scan reports `waitingNewTurns`.

### Task B7: Lane fairness

- [ ] Change the claim order so scan priority applies inside a campaign only. Across campaigns, order by the oldest `available_at`.
- [ ] Tests: two campaigns with scans and a third with ordinary tracking each get a claim within three picks.

### Task B8: Automation during a scan

- [ ] Publication for a scan job skips automatic Flesh out and automatic photos unless the scan has `run_automation`.
- [ ] Tests: a scan that creates ten characters queues no Flesh out job by default.

## Release C: Clear tracking data

**Detailed plan:** [Release C task plan](2026-12-10-complete-campaign-scan-release-c.md). It supersedes the task outlines below where they differ: events are classified by their key and content, pending review items are cancelled rather than deleted, and the screen copy moves to Release D.

**Outcome:** one confirmed action returns a campaign to "tracking has not started" without losing characters or user decisions.

### Task C1: The clear operation

- [ ] Create `clearCastTracking(client, scope, fence)` in `campaign-cast-tracking-clear.ts`. It runs in one transaction under the campaign lock and takes `expectedCastRevision`, `expectedBoundary` and `idempotencyKey`.
- [ ] Refuse with `cast_generation_active` while a generation is queued, active or recoverable.
- [ ] Cancel scans, then delete the campaign's discovery jobs, receipts, retries and candidates.
- [ ] Rewrite the cast event journal, as `applyCastBoundaryChange` does for a rewind. Remove `observe` and `mention` commands that publication wrote, and Automatic match attachments nobody undid.
- [ ] Keep an Automatic match that has a `detach` event, with that event (ruling 9). Its Observations are already out of the projection.
- [ ] Keep: every `create`, seed profiles, user overrides and State Edits, merges, remove and restore, pin, ignore, point-of-view eligibility, Learned aliases, automation settings, confirmed matches, accepted and confirmed details, photos, Flesh out results.
- [ ] Keep `campaign_cast_review_decisions` and `campaigns.non_character_rules`.
- [ ] Set `coverage_start_turn` to NULL, raise the cast revision, rebuild the projection, then rebuild character text references from current narration.
- [ ] Store a receipt so a repeated request returns the first result.

### Task C2: Answered passages

Publication has no memory of an earlier answer to a passage, so kept decisions need a check in `applyValidatedCastDiscovery`. It applies to every job, not only after a Clear.

- [ ] Before the loop, read the campaign's kept Attachments for the source turn and narration revision, with whether each is confirmed (its event has a `learn_alias` command) and whether a `detach` event undid it.
- [ ] For each candidate, compute `castCitationRanges` of its identity evidence and compare with those ranges:
  - *overlaps a confirmed match:* the candidate resolves to that character. Write no second mention and no second Attachment. Apply only Observations that the character does not already hold for the same turn, field and value.
  - *overlaps an undone match and would attach to the same character:* send it to review, with that character excluded as a target, as the existing undo path does.
  - *otherwise:* unchanged behaviour.
- [ ] An accepted or confirmed detail is not written again: skip an Observation equal to a kept one in character, turn, field and value.
- [ ] Unit tests for the range comparison. Integration tests are in Task C4.

**Limit:** a different provider may cite a different quote for the same person. Overlap of ranges catches a shorter or longer quote in the same place. It does not catch a quote from another sentence of the turn; that case reaches review once more.

### Task C3: Safety copy

- [ ] The Clear dialog links to the existing Campaign Archive download (`GET /api/v1/campaigns/:campaignId/export`) and needs a tick: "I have a copy of this campaign, or do not need one." The server stores nothing.

### Task C4: Route and tests

- [ ] `POST /api/v1/campaigns/:campaignId/cast/tracking/clear`. It needs cast editing; it does not need the backfill gate.
- [ ] Integration tests:
  - a worker publishing after Clear writes nothing;
  - a merged character, an override, a Learned alias, a photo and a turn's point-of-view character are unchanged;
  - a dismissed item does not return on re-scan with the same output;
  - a confirmed match does not return as a review item and gains no second mention, with and without a Learned alias;
  - an undone Automatic match is not attached to the same character again;
  - an accepted detail is not recorded twice;
  - export and re-import after Clear give the same projection;
  - rewind after Clear works.

## Release D: Campaign screen

**Detailed plan:** [Release D task plan](2026-12-10-complete-campaign-scan-release-d.md). It supersedes the task outlines below where they differ.

**Outcome:** everything above is reachable from the campaign's settings in Nexus and web-next.

### Task D1: Shared presentation

- [ ] Put status text, the failed-turn list, pause reasons and the estimate line in `packages/client-core/src/characters`, so both apps render the same words.
- [ ] `watchCastScan` keeps its four-second poll while the section is open.

### Task D2: Nexus and web-next section

In **Character tracking and matching** (Nexus campaign settings, **Story behavior** tab; web-next campaign settings, `#characters`):

- [ ] **Tracking provider:** profile and model pickers. Help text: "Used to track characters in new turns and in scans. Empty uses the story provider."
- [ ] **Scan whole story:** opens a dialog with the provider (defaulting to the tracking provider), the preview (turns, estimated requests, turns already tracked, deadline), an optional request budget, and the two options from rulings 6 and 8.
- [ ] **Progress:** turns complete of total, requests used, tokens and cost when reported, current state in words ("Waiting for the provider, next try at 14:20"), turns waiting behind the scan, and **Pause**, **Resume**, **Cancel**, **Retry failed turns**.
- [ ] **Clear tracking data:** a dialog that lists what is removed and what is kept, warns that the story sees only what a new scan has rebuilt so far, and needs the campaign name typed. It offers **Clear** and **Clear and scan whole story**.
- [ ] The Characters panel's **Scan earlier story** stays and shows the same scan.

### Task D3: Seen from elsewhere

- [ ] A status line on the campaign card or header while a scan is active or needs attention.
- [ ] A notice when a scan completes, fails or pauses itself.

### Task D4: Docs and rollout

- [ ] Runbook: provider resolution order, profile options, pause reasons, the new rollback boundary, and what Clear removes.
- [ ] Player guide: scanning the whole story and clearing tracking data.
- [ ] Add **Character tracking provider** to `CONTEXT.md`.
- [ ] Rehearse on a copied campaign: a whole-story scan on a slow local provider and on a hosted one, with a restart, a rewind and a provider outage during each. Then Clear and scan again.
- [ ] Enable `CAST_BACKFILL_ENABLED` only after that rehearsal passes.

## Out of scope

- Rebuilding from saved model output without a provider call.
- Scanning into a shadow copy and swapping at the end.
- Discounted batch endpoints. Each turn depends on the characters found in earlier turns, so they need a two-pass design.
- Sending several turns in one request.
- Removing discovered characters as part of Clear.
