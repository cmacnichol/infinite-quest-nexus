# Complete Campaign Scan, Release B: Unattended Running Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A scan of the whole story finishes without the user. It continues past failed turns, waits out a provider outage, survives rewinds and corrections, follows turns written while it runs, stops at a request budget, and does not starve other campaigns.

**Architecture:**
- The scan stays one row in `campaign_cast_scans` with one row per turn in `campaign_cast_scan_sources`. It gains a few columns; no new table.
- `scheduleNext` in `campaign-cast-backfill-repository.ts` remains the only place that moves a scan forward. It changes from "stop on the first problem" to "mark it and continue".
- Story changes re-plan the scan inside the transaction that makes them, so the scheduler no longer has to re-validate every turn on every tick.
- The claim query in `campaign-cast-job-repository.ts` gains two rules: hold new-turn jobs behind a following scan, and order campaigns by waiting time.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify routes, Vitest unit and integration suites.

**Parent plan:** [Complete Campaign Scan](2026-12-10-complete-campaign-scan.md), Release B. **Needs:** [Release A](2026-12-10-complete-campaign-scan-release-a.md) merged.

## Rulings made while planning

1. **Scan statuses do not change.** `queued`, `running`, `paused`, `complete`, `failed`, `cancelled` keep their meaning for older clients. A scan with failed turns stays `running` while other turns remain, and ends as `failed`. Why it paused is a new column, `pause_reason`.
2. **A `failed` scan still blocks a new one**, as today. The user retries its failed turns or cancels it. Release D's screen says so.
3. **The parent plan's Task B8 is dropped: it is already true.** `newCharacterAutomation` in `campaign-cast-flesh-out-repository.ts` returns no automation for a job that belongs to a scan. The opt-in to run it during a scan is left out until someone asks for it.
4. **Provider backoff counts consecutive failed turns, not requests.** Three turns in a row that end with `provider_timeout` or `provider_failed` mean an outage. One success resets the count.
5. **An automatic retry after a wait is a new retry generation**, the mechanism the manual retry already uses. Earlier calls stay counted. A turn gets at most five automatic generations per scan.
6. **The request budget counts dispatched physical attempts of the scan's own jobs**, including retries and divided parts. Work the scan reused from new-turn tracking is not counted.
7. **Following is a property of the scan, chosen at start, default on for a scan whose range ends at the current turn.** A scan of an older partial range never follows.
8. **While a following scan is `queued`, `running` or `paused`, new-turn jobs beyond its head wait.** This includes a scan paused by the user. Cancelling releases them. A `failed` or `complete` scan holds nothing.
9. **Scan jobs lose priority across campaigns only.** Inside a campaign, the scan's head turn still runs before that campaign's other work.

## Global Constraints

- **Gate:** `CAST_BACKFILL_ENABLED` with editing and discovery, as today. With the gate off, nothing here schedules, claims, retries or publishes.
- **Turn order inside a campaign is kept.** No turn is processed before every earlier turn of the scan is complete or failed.
- **A failed turn never blocks later turns of the same scan.** It is listed and can be retried.
- **Paid work is never repeated.** Checkpoints, receipts and physical-call accounting survive every pause, wait and re-plan.
- **Pause is still checked at reservation and dispatch** (`prepared-text-attempt-repository.ts` line 190 area). A budget stop uses the same check.
- **Operational data:** every new column is excluded from archives, branches and transfers. Add them to the portability registry as operational.
- **Older clients:** new progress fields are optional in the schema. An older panel that ignores them keeps working.
- **Migration:** take the next free number when the work starts. This plan calls it `<B1>`.
- **Commands:** as in the Release A plan.

## Review Focus

1. **Turn 5 of 10 fails for good.** Turns 6 to 10 complete, the scan ends `failed`, and **Retry failed turns** finishes it.
2. **The provider is down for six hours.** No turn is failed for good, the budget is not spent on waiting, and the scan resumes alone.
3. **A rewind into the scanned range on day two.** Finished turns before the rewind point stay complete; turns beyond it leave the scan; nothing publishes against a discarded narration.
4. **A narration correction of an already scanned turn.** Only that turn is scanned again.
5. **The user plays while the scan runs.** New turns are tracked in order after the backlog, by the scan, with the scan's provider.
6. **The user pauses a following scan and plays ten turns.** Nothing is tracked, the screen says ten turns wait, and resume or cancel releases them.
7. **Budget reached in the middle of a turn.** No request is dispatched after the limit; a reply already on its way is checkpointed.
8. **Three campaigns, one lane.** Two with scans and one with ordinary tracking each get work within three claims.
9. **A scan of 3,000 turns.** One scheduler tick reads a bounded number of rows.

## File structure

| File | Responsibility |
| --- | --- |
| Create `database/migrations/<B1>_cast_scan_unattended.sql` | New scan columns |
| Modify `packages/contracts/src/campaign-cast-backfill.ts` | Request, progress and retry-all shapes |
| Modify `packages/application/src/campaign-cast/backfill.ts` | `retryFailed` on the application interface |
| Modify `packages/database/src/campaign-cast-backfill-repository.ts` | Scheduler, progress, retry-all, re-plan, follow, budget, backoff |
| Modify `packages/database/src/campaign-cast-job-repository.ts` | Claim rules |
| Modify `packages/database/src/campaign-cast-lifecycle.ts` | Re-plan instead of cancel |
| Modify `packages/database/src/prepared-text-attempt-repository.ts` | Budget check beside the pause check |
| Modify `services/api/src/campaign-cast-scan-routes.ts` | `retry-failed` route |
| Modify `packages/client-web/src/campaign-cast-api.ts` | `scans.retryFailed` |
| Modify `packages/application/src/system-archives/portability-registry.ts` | New columns as operational |
| Modify `docs/runbooks/campaign-cast.md` | Operations |

---

### Task 1: Scan columns and progress shape

**Files:**
- Create: `database/migrations/<B1>_cast_scan_unattended.sql`
- Modify: `packages/contracts/src/campaign-cast-backfill.ts`, `packages/database/src/campaign-cast-backfill-repository.ts` (`readProgress`), `portability-registry.ts`
- Test: `tests/unit/campaign-cast-backfill.test.ts`, `tests/integration/campaign-cast-backfill.integration.test.ts`, `tests/integration/migrations.integration.test.ts`

- [ ] **Step 1: Migration**

```sql
-- Up Migration
ALTER TABLE campaign_cast_scans
  ADD COLUMN follow boolean NOT NULL DEFAULT false,
  ADD COLUMN pause_reason text CONSTRAINT campaign_cast_scans_pause_reason_check
    CHECK (pause_reason IS NULL OR pause_reason = ANY (ARRAY['user','provider_wait','budget','tracking_off'])),
  ADD COLUMN resume_at timestamptz,
  ADD COLUMN provider_failures integer NOT NULL DEFAULT 0 CHECK (provider_failures >= 0),
  ADD COLUMN request_budget integer CHECK (request_budget IS NULL OR request_budget >= 1),
  ADD CONSTRAINT campaign_cast_scans_pause_check CHECK (pause_reason IS NULL OR status = 'paused'),
  ADD CONSTRAINT campaign_cast_scans_resume_check CHECK (resume_at IS NULL OR pause_reason = 'provider_wait');
-- A scan that was paused before this release was paused by its user.
UPDATE campaign_cast_scans SET pause_reason = 'user' WHERE status = 'paused';
ALTER TABLE campaign_cast_scan_sources
  ADD COLUMN automatic_retries integer NOT NULL DEFAULT 0 CHECK (automatic_retries >= 0),
  ADD COLUMN diagnostic_code text;

-- Down Migration
ALTER TABLE campaign_cast_scan_sources DROP COLUMN diagnostic_code, DROP COLUMN automatic_retries;
ALTER TABLE campaign_cast_scans DROP CONSTRAINT campaign_cast_scans_resume_check, DROP CONSTRAINT campaign_cast_scans_pause_check,
  DROP COLUMN request_budget, DROP COLUMN provider_failures, DROP COLUMN resume_at, DROP COLUMN pause_reason, DROP COLUMN follow;
```

Every statement that sets `status` away from `paused` must clear `pause_reason` and `resume_at` in the same statement; the CHECK enforces it. Find them with `grep -n "campaign_cast_scans SET status" packages/database/src`.

- [ ] **Step 2: Contract.** Add to `castBackfillProgressSchema`, all optional:

```ts
follow: z.boolean().optional(),
pauseReason: z.enum(["user", "provider_wait", "budget", "tracking_off"]).nullable().optional(),
resumeAt: apiTimestampSchema.nullable().optional(),
requestBudget: count.nullable().optional(), requestsUsed: count.optional(),
tokensUsed: count.nullable().optional(), reportedCost: z.number().nonnegative().nullable().optional(),
waitingNewTurns: count.optional(),
failedTurnList: z.array(z.object({ turnNumber: turn, diagnosticCode: z.string().max(100).nullable() }).strict()).max(50).optional()
```

Add to `castBackfillRequestSchema`: `follow: z.boolean().optional()` and `requestBudget: z.number().int().min(1).max(1_000_000).optional()`.

Relax the existing refinement "a complete scan accounts for every turn" only as far as needed: none. A scan with failures is never `complete`.

- [ ] **Step 3: Write the failing tests**
  - Progress of an old scan row parses and reports `follow: false`, `pauseReason: null`, `requestsUsed: 0`.
  - `failedTurnList` holds at most 50 turns, lowest first, each with the job's diagnostic.
  - `requestsUsed` equals the dispatched physical attempts of jobs with this `scan_id`.
  - `readProgress` issues no review read: spy on `readCastReviewItems` and expect no call.
- [ ] **Step 4: Implement `readProgress`.**
  - `requestsUsed`: `SELECT count(*) FROM prepared_text_physical_attempts a JOIN campaign_cast_discovery_jobs j ON a.logical_reservation->>'jobId' = j.id::text WHERE a.owner_user_id=$1 AND a.logical_kind='cast_discovery' AND j.scan_id=$2 AND a.dispatched_at IS NOT NULL`. Add an expression index on `(logical_reservation->>'jobId')` for `logical_kind='cast_discovery'` in the migration if the plan shows a sequential scan.
  - `tokensUsed` and `reportedCost`: the same rows through the existing `accountingSummary`; export it. NULL when no row reported any.
  - `pendingReviewCount`: replace the full review read with a count of the scan's pending candidates that no Non-character rule or dismissal hides. If that cannot be expressed as one query, count pending candidates and document that the number may include hidden ones; the review screen is the exact figure.
  - `waitingNewTurns`: jobs of the campaign with `scan_id IS NULL`, `turn_number > through_turn` and a status that is not final, when the scan follows.
- [ ] **Step 5: Run** the three test files. Expected: PASS.
- [ ] **Step 6: Commit** `feat(cast): scan progress reports pause reason, usage and failed turns`

---

### Task 2: Continue past a failed turn

**Files:**
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (`scheduleNext`, `retry`, new `retryFailed`), `campaign-cast-job-repository.ts` (the `publish` block that resets a scan after a recovered turn, near line 416)
- Modify: `packages/application/src/campaign-cast/backfill.ts`, `services/api/src/campaign-cast-scan-routes.ts`, `packages/client-web/src/campaign-cast-api.ts`, `services/runtime/src/campaign-cast-backfill-composition.ts`
- Test: `tests/integration/campaign-cast-backfill.integration.test.ts`

**Interfaces:**
- `POST /api/v1/campaigns/:campaignId/cast/scans/:scanId/retry-failed` with `{ expectedCastRevision, expectedBoundary, idempotencyKey }`. Returns progress.
- `CastBackfillApplication.retryFailed(scope, id, request)`.

**Rules:**
- In `scheduleNext`, the loop over sources skips a `failed` source and continues to the next `pending` one. The two places that set the scan to `failed` and return now only mark the source (`status='failed'`, `diagnostic_code` copied from the job) and continue.
- When no `pending` source is left: `complete` if none failed, else `failed`.
- `retryFailed` runs the existing single-turn `retry` logic for each failed source in turn order, in one transaction, with the idempotency key `scan:<id>:all:<sha256(key)>:<turnNumber>`. It then sets the scan to `queued` unless it is `paused`.
- A turn whose source is too large (`source_requires_manual_scan`) is skipped by `retryFailed` and stays failed.

- [ ] **Step 1: Write the failing integration tests**
  - Ten turns, the provider fake fails turn 5 twice: turns 6 to 10 complete; progress is `failed` with `failedTurns: 1` and `failedTurnList: [{ turnNumber: 5, diagnosticCode: "provider_failed" }]`.
  - `retryFailed` then completes turn 5 and the scan is `complete`.
  - Replaying `retryFailed` with the same key grants no further retry generation.
  - Three failed turns, one of them oversized: `retryFailed` requeues two.
  - A cancelled scan refuses `retryFailed` with `cast_revision_conflict`.
- [ ] **Step 2: Run.** Expected: FAIL; the scan stops at turn 5.
- [ ] **Step 3: Implement** the scheduler change, `retryFailed`, the route (add `["POST", "/:scanId/retry-failed", "retryFailed"]` to the route table) and the client method.
- [ ] **Step 4: Run.** Expected: PASS, including the existing single-turn retry tests.
- [ ] **Step 5: Commit** `feat(cast): a scan continues past failed turns and can retry them together`

---

### Task 3: Re-plan on story changes

**Files:**
- Modify: `packages/database/src/campaign-cast-lifecycle.ts` (`applyCastBoundaryChange`), `campaign-cast-backfill-repository.ts` (new `replanCastScansWithClient`; `scheduleNext`)
- Test: `tests/integration/campaign-cast-backfill.integration.test.ts`, `tests/integration/campaign-cast-discovery.integration.test.ts`

**Interfaces:**
- `replanCastScansWithClient(client, scope, throughTurn): Promise<void>`. The caller holds the campaign lock and has already run `reconcileCastDiscoveryBoundary`.

**Rules.** For each scan of the campaign that is `queued`, `running`, `paused` or `failed`:
- Delete sources with `turn_number > throughTurn`. Set `through_turn = LEAST(through_turn, throughTurn)`. If `from_turn > throughTurn`, cancel the scan with the existing `cancelScan`.
- For each remaining source, compare with `effective_turn_narrations`:
  - *unchanged:* set `source.timelineRevision` to the new revision with `jsonb_set`; keep the status.
  - *changed:* store a rebuilt source (`buildCastDiscoverySource`) and set `status='pending'`, `automatic_retries=0`, `diagnostic_code=NULL`.
- Update the scan's stored `boundary`.
- A `failed` scan that has a `pending` source again becomes `queued`.
- `applyCastBoundaryChange` calls this where it called `cancelCastScansWithClient`, but **after** `reconcileCastDiscoveryBoundary`. `cancelCastScansWithClient` stays exported for Release C.
- `scheduleNext`: remove the loop that validates every source. Validate only the head source (the first that is not `complete` or `failed`). When its narration or revision no longer matches, call `replanCastScansWithClient` for that campaign with the current boundary and return `true`. This covers a correction made by a path that does not go through `applyCastBoundaryChange`; confirm in `turn-correction-repository.ts` whether such a path exists and note the answer in the runbook.

- [ ] **Step 1: Write the failing integration tests**
  - Scan of turns 1 to 20, ten complete. Rewind to turn 15: the scan is still running, `throughTurn` is 15, turns 1 to 10 are complete, and the next claim is turn 11.
  - Rewind to turn 5 while turn 8 is leased: the lease is revoked, the scan covers 1 to 5 and is `complete`.
  - Correct the narration of completed turn 3: only turn 3 is pending again and its new job carries the scan's `scan_id` once claimed.
  - Replace the latest turn while the scan is paused: the scan stays paused with `pause_reason` unchanged.
  - A rewind to before `from_turn` cancels the scan.
- [ ] **Step 2: Run.** Expected: FAIL; the scan is cancelled.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both integration files and the rewind tests (`pnpm vitest run --config vitest.integration.config.ts -t rewind`). Expected: PASS.
- [ ] **Step 5: Commit** `feat(cast): a scan re-plans after a rewind or correction instead of cancelling`

---

### Task 4: Provider backoff

**Files:**
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (`scheduleNext`, `control`)
- Test: `tests/integration/campaign-cast-backfill.integration.test.ts`

**Rules:**
- When `scheduleNext` marks a source failed with `provider_timeout` or `provider_failed`, it adds one to `provider_failures`. Marking a source complete sets it to 0. Any other diagnostic leaves it unchanged.
- At three, the scan pauses itself: `status='paused'`, `pause_reason='provider_wait'`, `resume_at = now + delay`. The delay is `60 seconds × 2^(waits so far)`, capped at one hour. Keep the number of waits in `provider_failures` by letting it continue to count: delay index is `provider_failures - 3`.
- At the top of `scheduleNext`, before choosing a campaign, a statement resumes every scan with `pause_reason='provider_wait' AND resume_at <= clock_timestamp()`:
  - each failed source with a provider diagnostic and `automatic_retries < 5` is requeued through the same code as the manual retry, with idempotency key `scan:<id>:auto:<turn>:<automatic_retries + 1>`, and `automatic_retries` is raised;
  - the scan becomes `queued` with `pause_reason` and `resume_at` cleared.
- A source that has used five automatic retries stays failed. If that leaves nothing to requeue, the scan resumes anyway and moves on.
- `control('resume')` by the user on a `provider_wait` pause does the same at once and resets the delay.
- `control('pause')` sets `pause_reason='user'`. A user pause on top of a provider wait replaces it; the scan then waits for the user.

- [ ] **Step 1: Write the failing tests** with the database clock helper the suite uses for lease expiry:
  - Three turns fail with `provider_failed`: the scan is `paused`, `pauseReason` is `provider_wait`, `resumeAt` is 60 seconds ahead.
  - After the wait, with the provider working, all three complete and the scan continues.
  - With the provider still down, the waits are 60, 120, 240 seconds and stop growing at 3600.
  - An outage of six hours followed by recovery ends with every turn complete.
  - A turn that fails five automatic retries stays failed and later turns run.
  - `invalid_output` three times in a row does not pause the scan.
  - The user's resume during a wait requeues at once.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cast): a scan waits out a provider outage and resumes on its own`

---

### Task 5: Request budget

**Files:**
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (`start`, `scheduleNext`, `control`), `prepared-text-attempt-repository.ts` (the reservation and dispatch check that reads the scan's status, near line 190)
- Test: `tests/integration/campaign-cast-backfill.integration.test.ts`

**Rules:**
- `start` stores `request.requestBudget`. Preview ignores it.
- The check that refuses dispatch for a paused scan also refuses when `request_budget IS NOT NULL` and the scan's dispatched attempts have reached it. The job is deferred with the existing `dispatch_deferred` path, which refunds an unused claim.
- `scheduleNext` then sets `status='paused'`, `pause_reason='budget'` when it finds the budget reached.
- `control('resume')` on a `budget` pause needs a body `{ requestBudget: n }` with `n` greater than `requestsUsed`, or `{ requestBudget: null }` to remove the limit. Without it: `cast_invalid_request`. The control route currently requires an empty body; allow this one optional field for `resume` only.

- [ ] **Step 1: Write the failing tests**
  - Budget 5 over a scan that needs 8 requests: exactly five are dispatched, the scan is paused with `budget`, and no job is failed.
  - Resume with budget 20 finishes the scan.
  - Resume without a new budget is refused.
  - A reply dispatched before the limit and received after it is checkpointed and published.
  - Retries and divided parts count toward the budget.
- [ ] **Step 2 to 4: Run, implement, run.**
- [ ] **Step 5: Commit** `feat(cast): a scan stops at its request budget`

---

### Task 6: Follow new turns

**Files:**
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (`start`, `scheduleNext`), `campaign-cast-job-repository.ts` (`claim`)
- Modify: `packages/application/src/campaign-cast/backfill.ts` (`validateCastBackfillRange`: no change expected; confirm)
- Test: `tests/integration/campaign-cast-backfill.integration.test.ts`, `tests/integration/campaign-cast-discovery.integration.test.ts`

**Rules:**
- `start` sets `follow` from the request, default `throughTurn === boundary.turnNumber`. A request with `follow: true` and a `throughTurn` below the boundary is `cast_invalid_request`.
- In `scheduleNext`, when a following scan has no pending source and the campaign's `active_turn_number` is above `through_turn`: insert a source for each new accepted turn, raise `through_turn`, and continue. The scan completes only when it has caught up.
- For an appended turn, new-turn tracking has usually queued a job already, frozen with the campaign's tracking provider. The scan adopts it through the existing source match. It does not replace that job's frozen plan.
- In `claim`, a job with `scan_id IS NULL` is not picked while its campaign has a following scan in `queued`, `running` or `paused` and the job's `turn_number` is greater than the scan head's turn number, unless the job is the scan head itself. Add this to the `WHERE` of the inner `pick` query beside the existing "earlier job" rule.
- New-turn jobs at or below the scan's `from_turn - 1` are not held.

- [ ] **Step 1: Write the failing tests**
  - A following scan of turns 1 to 10 with three complete; accept turns 11 and 12: neither is claimed before turn 10 completes; afterwards the scan's range is 1 to 12 and it completes.
  - A scan that does not follow leaves turn 11's job to ordinary tracking.
  - A paused following scan: `waitingNewTurns` is 2 and nothing is claimed. Cancel: both are claimed by ordinary tracking.
  - A following scan that ends `failed` (turn 4 failed) holds nothing.
  - `follow: true` with a range that ends before the boundary is refused.
- [ ] **Step 2 to 4: Run, implement, run.** Also run the existing claim-order tests.
- [ ] **Step 5: Commit** `feat(cast): a scan follows turns written while it runs`

---

### Task 7: Lane fairness

**Files:**
- Modify: `packages/database/src/campaign-cast-job-repository.ts` (`claim`, the outer `ORDER BY pick.priority DESC,c.id`)
- Test: `tests/integration/campaign-cast-discovery.integration.test.ts`

**Rules:**
- The inner `pick` keeps `ORDER BY requested.priority DESC, j.turn_number, ...`: inside a campaign the scan head runs first.
- The outer query orders campaigns by the picked job's `available_at`, then `c.id`. Select `j.available_at` in `pick` for that. A job that just finished its lease window and was requeued has a fresh `available_at`, so a campaign that was served goes to the back.
- When a scan enqueues its next turn in `scheduleNext`, it sets that job's `available_at` to `clock_timestamp()`, as it does today.

- [ ] **Step 1: Write the failing test.** Campaigns A and B each have a running scan with many turns; campaign C has two new-turn jobs queued before either scan's current job. Claim six times, completing each job: C's two jobs are among the first three claims, and A and B each appear at least twice.
- [ ] **Step 2: Run.** Expected: FAIL; scans run first.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the whole discovery integration file. Expected: PASS.
- [ ] **Step 5: Commit** `fix(cast): scans no longer starve other campaigns' character tracking`

---

### Task 8: Scheduler cost and documentation

**Files:**
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (`scheduleNext`)
- Modify: `docs/runbooks/campaign-cast.md`
- Test: `tests/integration/campaign-cast-backfill.integration.test.ts`

- [ ] **Step 1: Bound the tick.** After Tasks 2 and 3, `scheduleNext` still loads every source row. Replace it with two queries: the head source (`status='pending' ORDER BY turn_number LIMIT 1`) and counts by status. Write a test with 3,000 sources that counts queries through a wrapped client and expects fewer than 15 per tick.
- [ ] **Step 2: Runbook.** Rewrite *History scan rollout status* and the scan paragraphs of *Verification and recovery*:
  - a scan continues past failures; how to retry them together;
  - pause reasons and what each needs from the user;
  - the backoff schedule and the five-retry limit;
  - the request budget and how it counts;
  - what a rewind, a correction and a replaced turn do to a scan;
  - following, and that a paused scan holds new-turn tracking;
  - the claim order.
- [ ] **Step 3: Run** `pnpm --dir docs build` and the full backfill and discovery integration files.
- [ ] **Step 4: Commit** `perf(cast): bound the scan scheduler tick; docs: unattended scans`

---

## Verification before merge

- [ ] `pnpm check`, `pnpm test` and the integration suite pass.
- [ ] On a disposable database, with a fake provider that can be switched off: start a following scan over at least 200 turns, switch the provider off for longer than two waits, rewind once, correct one scanned turn, restart the worker in the middle of a request, and play five turns. The scan ends `complete` with every turn tracked once.
- [ ] Report what was not verified against a live provider.

## Known gaps left for later releases

- **No screen** for pause reasons, the failed-turn list, the budget or **Retry failed turns** (Release D). The legacy panel keeps its single-turn **Retry turn**.
- **Clear and start over** (Release C).
- **A profile deleted while a scan uses it** now shows as an outage and then as failed turns; nothing prevents the deletion.
