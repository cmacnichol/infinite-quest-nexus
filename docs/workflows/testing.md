# Testing Requirements (detail)

Extracted from `AGENTS.md` during the 2026-08-01 instruction-file migration. The one generalizable rule ("every code change must include a review of the tests associated with each changed file...") stayed in `AGENTS.md`; this is the detailed test matrix.

Automated unit and integration infrastructure exists. Supplement relevant automated coverage with rendered-browser checks for affected UI flows: startup, world and character selection, story generation, choice handling, model switching, output-limit recovery, save/load, import/export, and responsive layout.

New services should introduce:

- Unit tests for domain transitions, prompt sanitization, parser recovery, retrieval ranking, and context budgeting.
- Contract tests for browser/API, worker/text endpoint, worker/image endpoint, and database boundaries.
- Integration tests using a real test database and a deterministic mock LM Studio server.
- End-to-end tests for world creation, version publication, campaign switching, turn generation, restart recovery, and export/import.
- Regression fixtures for truncated output, malformed JSON, reasoning-only output, missing stateful responses, model switching, duplicate submissions, and RPG-mechanic leakage.

For generation or retrieval changes, tests must verify that rejected or incomplete generations do not mutate campaign state or Chronicle memory and that one campaign's data cannot appear in another campaign's prompt.
For illustration changes, tests must cover images disabled, image endpoint unavailable, incompatible image models, independent image retries, and successful story completion when illustration generation fails.
For ownership, import, or identity-bootstrap changes, tests must verify initial-user bootstrap idempotency, automatic ownership of pre-auth content, import ownership, rejection of caller-supplied identity spoofing, and cross-user query isolation. When implementing OIDC, add tests for explicit linking to the existing initial user without changing its internal UUID, rejection of automatic first-login ownership claims, and identity-link uniqueness.

## Selecting and reporting checks

Review the tests associated with each changed file and update coverage when behavior, contracts, fixtures, or expectations change. Use the applicable matrix above rather than requiring every domain suite for every change.

The root package scripts provide `pnpm test:unit`, `pnpm test:integration` (the isolated integration runner), and `pnpm test` (both). Select relevant focused tests during development; before submission, complete the applicable documented checks, including type/build checks when affected. Consult `package.json` for current script definitions and the applicable runbook for environment prerequisites.

### CI jobs

`.github/workflows/ci.yml` runs on pull requests and on `main`. It calls `.github/workflows/test-suite.yml`, which runs these jobs in parallel:

- `static-unit`: data check, type check, and unit suite. It always runs.
- `integration`: four shards. Each has its own PostgreSQL.
- `browser`: four Playwright shards.
- `package`: application build, Compose and Swarm validation, and container image.

The `ci-passed` job passes only when every job passed. It is the required check on `main`.

A pull request that changes only `docs/` and root Markdown files skips `integration`, `browser`, and `package`. A new push cancels the previous run of the same pull request.

To reproduce one shard locally:

```sh
pnpm build:web:legacy
pnpm build:web:next
pnpm test:integration --shard=2/4
pnpm test:e2e --shard=2/4
```

The integration runner continues after a failed file and lists every failure at the end. It sets `LOG_LEVEL=warn` unless you set another level. `tests/integration/timings.json` balances the shards. A new file needs no entry. When the slowest shard runs more than 25% longer than the fastest, download the `integration-timings-*` artifacts of a pull request run and pass each JSON file to `node scripts/merge-integration-timings.mjs`.

Browser tests run in parallel within a file, so each test must set up its own state and must not depend on test order.

CI retries a failed browser test once. The job summary lists every test that needed the retry. Treat each one as a bug: find the race and wait for the state the test depends on, rather than raising a timeout. To reproduce a race that appears only in CI, repeat the test with `--repeat-each=25` while throttling the page's CPU through a CDP session (`Emulation.setCPUThrottlingRate`).

### Nightly run

`.github/workflows/nightly.yml` runs the same suite every night with `TEST_SCOPE=full`. The nightly run adds:

| Added nightly | Pull requests run |
| --- | --- |
| Browser tests tagged `@nightly`: phone-width copies of tests that do not check layout, and dark-theme copies of layout tests | The desktop or light-theme copy |
| `story-only-*` browser suites, which play both interfaces through a real runtime with a synthetic provider | Nothing from these two files |
| `story-continuity-evaluator`: 2 repeats, 120 histories | 1 repeat, 60 histories |
| `chronicle-chunk-retrieval` bounded retrieval: 300 and 2,000 turns | 300 turns |
| `history-coverage-context` envelopes: 1M and 4M tokens | 1M tokens |

A failed run opens an issue labelled `nightly-failure`, or comments on the open one.

Before a release, open the **Nightly** workflow on the Actions tab and select **Run workflow**. The container workflow runs no tests itself.

To run the same cases locally:

```sh
TEST_SCOPE=full pnpm test:integration
TEST_SCOPE=full pnpm test:e2e
pnpm test:e2e:story-only
```

In PowerShell, set `$env:TEST_SCOPE = "full"` first. On Linux, `test:e2e:story-only` needs built web clients. On Windows it builds its own container, and it uses the integration PostgreSQL container unless `INFINITEQUEST_TEST_DATABASE_URL` and `INFINITEQUEST_TEST_POSTGRES_CONTAINER` name another one.

When you add a browser test at several widths, run phone width on pull requests only if the test checks layout, touch targets or anything that depends on width. Otherwise pass `phoneNightly(width)` from `tests/helpers/test-scope.ts`.

Two kinds of test run in no tier: `tests/live`, which needs a real provider, and opt-in cases that skip unless their own variable is set, such as `settings-panel-restart`.

### Browser evidence

Screenshots are evidence for reviewers, not assertions. Browser tests take them only when `E2E_EVIDENCE=1` is set, or when one of the existing evidence-directory variables such as `CAST_SCREENSHOT_ROOT` is set:

```sh
E2E_EVIDENCE=1 pnpm exec playwright test legacy-ui-journeys
```

In PowerShell, set `$env:E2E_EVIDENCE = "1"` first. Files go to `test-results/` unless the test names another directory. Use `captureEvidence` from `tests/e2e/helpers/evidence.ts` in new tests, and never rely on a capture to let the page settle. Visible UI changes still need screenshots in the pull request.

If this checkout contains nested worktrees, the root unit script can discover their tests. Use this explicit exclusion until test discovery is constrained in code:

```sh
pnpm test:unit --exclude '**/.worktrees/**' --exclude '**/.codex/**' --exclude '**/.claude/**'
```

For focused database tests, pass `--config vitest.integration.config.ts`; it provisions the dedicated test database and installs per-file isolation. Direct Vitest invocation without that configuration may exit successfully while skipping database cases when `TEST_DATABASE_URL` is absent. The full `pnpm test:integration` runner selects that configuration automatically.

Report passed, failed, and skipped checks separately, including reasons for skips. Unit tests do not establish real PostgreSQL, browser, or live-provider behavior. A skipped integration or browser check is not a pass.

## Nexus character workspace

The focused UI suites are `nexus-character-workspace`, `nexus-protagonist-workspace`, `nexus-roster-mechanics`, and `nexus-character-native-zoom` under `tests/e2e/`. Run them alongside character authoring, unified editor, campaign cast, authoring disclosures, campaign edits and campaign creation after changing shared character presentation. Set `CAST_SCREENSHOT_ROOT` to an evidence directory when capturing artifacts. The native-zoom proof uses a disposable Chromium profile and extension to set and verify tab zoom; CSS zoom or a smaller viewport is separate evidence.

[Acceptance evidence](../review/nexus-character-workspace-acceptance.md) distinguishes database, fixture-browser, native-zoom and physical-keyboard verification.

## Character review dismissal verification

For pending-review changes, run the decision, discovery, migration and API PostgreSQL suites, including automatic publication after detail dismissal and distinct identities sharing a quotation. Cover the whole path through the real API and database: dismiss a source-backed detail, resolve its identity, reload, repeat publication, inspect receipts and isolation, and undo from Dismissed. Pair it with the affected browser suite for both clients and narrow layouts, plus an actual browser zoom test. Record fixture-browser and composed database evidence separately. Native browser zoom does not establish physical mobile-keyboard behavior. See the [acceptance record](../review/character-review-dismissal-and-retraction-acceptance.md).

For fact-correction changes, also cover preview, retract, reload, context projection, exact-source rescan suppression, restore, merge/unmerge and portable journal remapping. Exercise archive, branch and transfer with PostgreSQL, preserve supersession edges, and check another campaign and pinned world. This coverage must use a real API and database; fixture saves do not prove persistence. Record expected console failures and any limitations of their correlation.

## Generation rejection review verification

Changes to the durable generation-review workflow require a composed real-PostgreSQL test with a deterministic streaming provider. It must capture a complete primary response, pause on a reviewable finding, make an explicit decision, commit through the normal transaction, and prove that final Keep makes no additional primary or continuity-repair request. Cover append and replacement plus Action and scene input paths. Pair it with the Story Direction choice/replacement integrations, private-memory and foreign-campaign retrieval isolation, and independent illustration-enqueue failure coverage. Browser fixtures establish player behavior; they do not replace the PostgreSQL workflow test. Deterministic providers establish workflow correctness, not live narrative quality.

For visible UI changes, verify affected interactions in a rendered browser and provide screenshots. For documentation-only changes, validate local links, review the complete scoped diff, and run `git diff --check`; application tests are needed only if executable behavior changes.

## Story context integrity verification

Story token-accounting regressions cover the shared estimate in
`tests/unit/story-token-estimate.test.ts` and the canonical transport boundary
in `tests/unit/provider-request-budget.test.ts`. The composed PostgreSQL
coverage in `tests/integration/generation-budget-growth.integration.test.ts`
must admit protected context whose character count exceeds the token budget
when its estimate fits. It must also reject estimated overflow before story
dispatch without changing accepted state, retain complete authority records,
and keep other campaigns out of the prompt. Growth assertions compare token
estimates with budgets, not character lengths. Test both semantic-ready and
fallback retrieval, full-request/output reservation, and backward-compatible
estimate diagnostics. Deterministic mock-provider results do not establish
an exact live-model token count.

The prompt-memory remediation is covered by the focused unit suites,
`tests/integration/story-continuity-remediation.integration.test.ts`, and the
full isolated integration harness. The composed test uses real PostgreSQL and a
deterministic provider to verify private authority loading, serialized payload,
validation, private checkpoint, commit, and next-turn replay. It is evidence of
application behavior, not a live-model quality claim.

Required regression coverage includes protected-context and full-request budget
ceilings; complete records and omission reasons; output feasibility; 0, 100,
150, and 500 threads with 501 rejected; empty correction semantics; historical
and import compatibility; provider-operation payload guards; self-contained
repair without `previous_response_id`; protocol/override incompatibility;
exact-draft reclaim; immediate versus deferred event accounting; no mutation on
recovery; and safe polling/SSE diagnostics. Rollback-reader coverage must also
prove that an empty summary, 500 threads, and a new snapshot are either read
correctly by the selected old binary or keep generation disabled behind a
compatible reader.

Before release, run the pinned package-manager commands from the implementation
checkout and record each result separately:

```sh
pnpm test:unit
pnpm test:integration
pnpm check
pnpm build
git diff --check
```

Run `tests/e2e/generation-integrity-diagnostics.e2e.test.ts` for browser
diagnostics coverage. It renders recoverable prompt-compatibility guidance and
available recovery actions in both Story surfaces, checks that a private
diagnostic canary is absent, and records desktop and 390x844 captures under
`docs/review/assets/generation-integrity-diagnostics/`. The same test verifies
that the Prompt Library submits a protected override with an implicit save
(no acknowledgement payload).
The production rollout still requires copied-campaign canaries with the actual
provider, payload/commit/next-turn checks, and observed usage/latency. A skipped
database, browser, or provider check is not a passed gate.

### Continuity-review reliability release gate

Record deterministic workflow, real-PostgreSQL, browser, and live-review evidence separately. A full suite that contains unrelated or pre-existing failures is still a failed release gate; record its complete passed, failed, and skipped counts and baseline comparisons before triage. The v2 continuity checkpoint reader is incompatible with the baseline v1-only reader: before rolling back workers, pause intake and drain or explicitly pause every job that may read a v2 checkpoint. Never rewrite a frozen candidate or checkpoint to make rollback appear safe.

## Story-only campaign-policy verification

Generation-policy changes need focused unit coverage for policy creation,
portable redaction, prompts, output validation, and bounded choice-only repair.
The real-PostgreSQL integration matrix must cover Story Direction dispatch and
commit, invalid and output-limited responses without authority mutation,
expired-lease reclaim, duplicate claims, frozen policy after a campaign-setting
change, latest-turn replacement, and cross-owner/campaign prompt isolation.
It must also prove that stored RPG data and pending events are preserved while
the story-only request omits mechanics and event evaluation.

Use a deterministic provider for those checks. A benchmark can measure the
fixture's dispatch and completion behavior, but it does not establish live
provider quality or production latency. Report a real PostgreSQL run, browser
coverage for each supported player surface, and any unavailable platform gate
separately.

## Generation Notification Verification

Run `tests/integration/generation-events.integration.test.ts` against real
PostgreSQL to verify commit visibility, notification-before-subscribe races,
deduplication, listener reconnect, reconciliation, bounded subscriber pool use,
and terminal SSE delivery. The Task 14f rerun on 2026-08-10 passed 4/4 cases.
Its 20-sample notification-to-frame evidence measured 3.930 ms minimum, 5.557
ms median, 7.680 ms p95, and 8.513 ms maximum, well inside the 500 ms budget;
23 authoritative job reads covered initial/reconciliation plus delivered
transitions without restoring the retired 350 ms polling loop.

## Worker-Concurrency Verification and Benchmark

Changes to worker scheduling or generation concurrency must retain automated coverage for all of these invariants:

- A configured story-generation capacity is filled and refilled without exceeding the per-process limit.
- Scheduler visits remain in the strict story → illustration → Chronicle → asset rotation; a busy story queue cannot starve optional work.
- Each optional lane has independent capacity `1`, and an error in one lane does not stop the others.
- Aborting the runtime prevents new claims, drains already active work, and does not pass the scheduler abort signal into an in-flight story request.
- Two worker replicas may claim different campaigns concurrently, but guarded commits and unique constraints still allow only one accepted next turn per campaign.
- An expired lease can be reclaimed and completed while the stale claimant is prevented from committing.
- Disabled, unavailable, incompatible, failed, retried, and attempt-exhausted image jobs never change story acceptance or rerun narration.

Run the focused unit and real-PostgreSQL coverage before the benchmark. The integration command uses the dedicated configuration to provision the repository test database and isolate test files:

```sh
node node_modules/vitest/vitest.mjs run --exclude '**/.worktrees/**' --exclude '**/.codex/**' tests/unit/worker-concurrency.test.ts tests/unit/security-config.test.ts tests/unit/worker-generation-adapter.test.ts tests/unit/runtime-shutdown.test.ts tests/unit/deployment-cors.test.ts
node node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts tests/integration/generation.integration.test.ts tests/integration/image-pipeline.integration.test.ts
```

The repeatable benchmark is `scripts/benchmark-worker-concurrency.mjs`. It uses production `runWorker` scheduling against deterministic PostgreSQL fixtures, covers concurrency `1`, `2`, and `4`, and checks queue latency, database use, active/peak lane counts, provider limits, and duplicate turn commits. The default fixture uses seed `task-12-c0-worker-v1`, 5 warmups, 30 measured samples, 12 generation jobs and 3 jobs per optional lane in every sample. If throughput coefficient of variation exceeds 5%, the script runs two additional batches and selects the median-throughput batch.

Run it in an actual C0 worker profile. On Linux with Docker and a host-accessible test database, the validated command is:

```sh
docker run --rm \
  --cpus 2 --memory 4g --memory-swap 4g --network host \
  --env-file .env.test.local -e LOG_LEVEL=silent \
  --user "$(id -u):$(id -g)" \
  -v "${PWD:?}:/workspace" -w /workspace \
  node:24-bookworm \
  ./node_modules/.bin/tsx scripts/benchmark-worker-concurrency.mjs --summary
```

The worker benchmark process must report `profile.targetSatisfied: true`, `availableCpuCount: 2`, and `effectiveMemoryLimitGiB: 4`. Docker's cgroup memory limit is intentional: a 4-GiB `prlimit --as` cap limits V8 virtual address reservation rather than physical memory and prevents `tsx` from starting. The PostgreSQL test service is an external deterministic dependency in this measurement; the C0 constraint applies to the worker process whose capacity is under test.

Task 12's reference C0 run on 2026-08-04 produced:

| Story concurrency | Throughput mean / median (jobs/s) | CV | Duration median (ms) | Queue median / p95 (ms) | DB peak / active | Story peak | Illustration / Chronicle / asset peak |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 27.224131 / 27.315826 | 2.6361% | 439.306 | 211.630 / 433.688 | 5 / 5 | 1 | 1 / 1 / 1 |
| 2 | 50.264285 / 50.297259 | 4.8323% | 238.582 | 111.903 / 226.472 | 6 / 6 | 2 | 1 / 1 / 1 |
| 4 | 83.736372 / 85.421612 | 7.6185% | 140.479 | 60.035 / 136.239 | 8 / 8 | 4 | 1 / 1 / 1 |

Concurrency `1` and `2` stayed below the 5% rerun threshold. Concurrency `4` measured 7.6185% in its first batch, so the benchmark ran three batches and selected batch `0` by median throughput; the selected batch's CV remaining above 5% is reported rather than concealed. Every selected batch completed 360 generation jobs and 90 jobs in each optional lane, respected the configured provider and lane limits, and passed the duplicate-turn guard. These numbers are a regression reference for the stated fixture, not a universal production capacity promise; repeat the benchmark against the intended deployment provider and database before raising concurrency there.

The Task 14f C0 rerun on 2026-08-10 used Node 24.19.0, PostgreSQL 18.4,
2 vCPU, 4 GiB, and the same 5/30 fixture. Throughput was
27.759385/51.782043/91.014247 jobs/s at concurrency 1/2/4; queue p95 was
417.061/227.380/112.584 ms; coefficient of variation was
2.8478%/4.6603%/4.2923%. Every point completed 360 story jobs and 90 jobs in
each optional lane, preserved lane peaks of 1, and passed the duplicate-turn
guard.

## Play-Loop Read Verification and Benchmark

Task 13b protects the bounded B4a/Task 13a-R read contracts without changing
their request schemas, response projections, cursor format, sync-token format,
polling behavior, or SSE behavior. Run the focused unit and real-PostgreSQL
coverage with:

```sh
node node_modules/vitest/vitest.mjs run --exclude '**/.worktrees/**' --exclude '**/.codex/**' tests/unit/database-pool.test.ts tests/unit/play-loop-read-repository.test.ts tests/unit/client-api-routes.test.ts
node node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts tests/integration/play-loop-read-performance.integration.test.ts tests/integration/gameplay.integration.test.ts tests/integration/dashboard-stats.integration.test.ts tests/integration/generation.integration.test.ts
```

The repeatable benchmark is `scripts/benchmark-play-loop.mjs`. It creates and
drops an isolated PostgreSQL database, migrates it, and seeds three owned
campaigns from fixture seed `task-13b-c0-play-loop-v1`:

| Fixture | Accepted turns | Generation jobs | Image jobs | Chronicle memories |
| --- | ---: | ---: | ---: | ---: |
| Small | 12 | 4 | 3 | 12 |
| 200-turn | 200 | 40 | 20 | 200 |
| Long-running | 2,000 | 400 | 100 | 2,000 |

Each run uses 5 warmups and 30 measured samples by default. It records p50/p95
latency, coefficient of variation, p50/p95 response bytes, error rate, exact SQL
query counts, PostgreSQL version, fixture cardinalities, bounded-page evidence,
and summarized `EXPLAIN (ANALYZE, BUFFERS)` results. It walks the long campaign's
first, middle, and last cursor pages; measures both replacement and unchanged
sync; and covers campaign list, dashboard, generation polling/result, and the
initial list-plus-sync Story Player hydration path. Use lower sample counts only
for local harness debugging:

```sh
PLAY_LOOP_BENCHMARK_WARMUPS=1 PLAY_LOOP_BENCHMARK_SAMPLES=3 pnpm exec tsx scripts/benchmark-play-loop.mjs
```

Route query counts are steady-state counts after the benchmark resolves the
process-lifetime initial-owner bridge once. The first request made by a newly
started process can add that one owner query; subsequent requests on the same
pool use the cached UUID.

Run the reference measurement in the actual C0 process profile:

```sh
docker run --rm \
  --cpus 2 --memory 4g --memory-swap 4g --network host \
  --env-file .env.test.local -e LOG_LEVEL=silent \
  --user "$(id -u):$(id -g)" \
  -v "${PWD:?}:/workspace" -w /workspace \
  node:24-bookworm \
  ./node_modules/.bin/tsx scripts/benchmark-play-loop.mjs
```

The run is valid only when `profile.targetSatisfied` is `true`,
`availableCpuCount` is `2`, `cgroupMemoryLimitGiB` is `4`, every error rate is
zero, fixture cardinalities match the table above, and query counts are stable
across all samples. The PostgreSQL service is the deterministic external test
dependency; the C0 constraint applies to the API/benchmark process.

Task 13b's paired C0 reference runs on 2026-08-04 used Node 24.19.0 and
PostgreSQL 18.4. The baseline retained the original sync and history-fingerprint
queries; the post-change run used the one-query unchanged-sync fast path and the
bounded latest-ID fingerprint lookup. Both used the same migrated fixture and
5/30 warmup/sample configuration:

| Route | Baseline p50 / p95 (ms) | Post p50 / p95 (ms) | Post CV | Response p50 / p95 (bytes) | Post SQL queries |
| --- | ---: | ---: | ---: | ---: | ---: |
| Campaign list | 2.649 / 4.119 | 2.905 / 3.818 | 13.7793% | 2,625 / 2,625 | 1 |
| Dashboard | 2.757 / 3.510 | 3.012 / 5.099 | 31.9089% | 1,007 / 1,007 | 2 |
| Sync — replacement | 10.017 / 13.466 | 6.652 / 9.272 | 19.6069% | 33,912 / 33,912 | 6 |
| Sync — unchanged | 7.568 / 9.556 | 3.861 / 6.710 | 28.1190% | 2,947 / 2,947 | 1 (baseline: 6) |
| History — first | 5.866 / 7.409 | 3.313 / 5.863 | 35.1030% | 30,971 / 30,971 | 5 |
| History — middle | 3.859 / 6.666 | 3.468 / 5.459 | 22.1075% | 30,971 / 30,971 | 5 |
| History — last | 5.745 / 7.288 | 5.256 / 6.008 | 18.4909% | 30,186 / 30,186 | 5 |
| Generation poll | 0.944 / 1.501 | 1.245 / 1.611 | 16.6915% | 760 / 760 | 1 |
| Generation result | 2.101 / 2.609 | 2.590 / 3.049 | 10.2181% | 961 / 961 | 2 |
| Initial hydration | 11.013 / 13.197 | 10.375 / 13.897 | 18.5190% | 36,537 / 36,537 | 7 |

The changed hot paths clear the 10% regression guardrail: replacement sync p95
improved 31.1%, unchanged sync p95 improved 29.8% while eliminating five SQL
statements, and first/middle/last history p95 improved 20.9%/18.1%/17.6%.
Unchanged route payloads remain byte-for-byte stable because B4b freezes the
public projections. Dashboard and generation-result p95 moved by more than 10%
in this paired run even though neither query changed; their reported CV and a
second post-change run (3.896 ms and 3.630 ms p95 respectively) show host-level
variance rather than a hidden query-count or payload regression. Treat those
absolute numbers as evidence to repeat, not as proof that an unrelated route
became slower. The approved deterministic targets are the query counts in the
table, zero errors, the recorded response bounds, and no greater than 10%
regression for a route whose implementation changes in a future patch.

The long fixture returned exactly 50 turns for first, middle, last, and initial
sync windows; the first page had a cursor and the last did not. No hot route had
a network-level N+1 query count. The generation result intentionally performs a
second, batched reported-cost query. The measured service tree contains 100
`initialOwnerId(` call sites; the lookup now coalesces in-flight and sequential
reads per actual pool/client object, while rejected lookups are evicted and
separate pools/databases remain isolated.

The summarized plans did not justify migration 0053. The history fingerprint
removed the all-ID aggregate sort: execution moved from 1.028 ms and 330 shared
hit blocks to 0.584 ms and 251 shared hit blocks, with zero shared reads/writes
and zero temporary blocks. The post-change sync-status statement completed in
0.356 ms with 164 shared hit blocks and no physical or temporary I/O; its added
bounded latest-turn/recovery checks use the existing turn ordering index. The
campaign-list and history-page plans completed in 1.728 ms and 0.320 ms. Adding
another turn or generation-job index at these cardinalities would impose write
amplification on every accepted turn/job without removing a demonstrated slow
scan. Consequently no index or rollback migration was added; rerun this profile
against production-scale cardinalities before revisiting that decision.

The Task 14f C0 rerun on 2026-08-10 used Node 24.19.0 and PostgreSQL 18.4
with the same 5/30 small/200/2,000-turn fixtures. All routes had zero errors;
first, middle, last, and initial-sync windows remained bounded at 50 turns.
Current post-B5 application-composition query counts are 3 campaign-list, 4
dashboard, 8 replacement-sync, 3 unchanged-sync, 5 per history page, 1
generation poll, 2 generation result, and 11 initial hydration; the executable
performance regression asserts these counts. Corresponding p95 values were
3.542, 4.898, 13.864, 5.364, 3.738/4.933/3.631, 0.585, 1.160, and 10.786 ms.
The four summarized plans reported zero shared reads/writes and zero temporary
blocks; execution times were 0.870 ms campaign-list, 0.273 ms sync-status,
0.765 ms history fingerprint, and 0.123 ms history page. These figures replace
the pre-B5 route-composition counts as the current regression reference without
changing the frozen public payload contracts.

## Story continuity evaluation

The [continuity evaluator runbook](../runbooks/story-continuity-evaluation.md) covers the deterministic PostgreSQL authority-to-provider matrix and explicitly authorized live copied-campaign runs. Record release applicability and absent evidence in the [release-readiness report](../review/story-memory-release-readiness-2026-09-16.md); synthetic-provider tests do not establish live model quality.

Generation-review changes also require `tests/integration/story-continuity-review.integration.test.ts` with the PostgreSQL integration configuration. Its deterministic SSE fixture must cover a complete streamed candidate, the review decision, and the subsequent commit or restart. Record provider-call counts separately for primary generation, review, and repair. When a Keep decision is involved, verify the saved candidate hash and exact accepted payload, then verify the next turn receives accepted fiction but no private review finding or foreign-campaign canary. Illustration enqueue failures must leave the accepted turn intact.

## Persistent Story activity history

The [activity history runbook](../runbooks/activity-history.md) documents additive rollout/rollback, retention, publication health, quarantine and cache coverage. See [acceptance evidence](../review/legacy-activity-verification.md) for the composed PostgreSQL/API/provider workflow, portability checks, browser screenshots and separately reported limitations.

## Owned Story-only runtime PostgreSQL container


On Windows, the disposable [Story-only runtime CLI](../../scripts/story-only-ui-runtime.ts) connects its temporary Docker network to an existing PostgreSQL container. Set `STORY_ONLY_RUNTIME_POSTGRES_CONTAINER` to the coordinator-owned container name matching the private database configuration before invoking the CLI directly. An unset value retains `infinitequest-story-only-test`; an empty or unsafe name fails before database allocation, file cleanup, or Docker commands. The same resolved name is used for network connection, the runtime database hostname, and disconnection on both successful close and startup failure. Only the fixture's generated database is dropped.

This option does not change [the signal runner](../../scripts/story-only-runtime-signal-runner.ts), which retains its dedicated-container proxy contract. Use the direct CLI for a separately owned Windows test container. Keep database URLs and credentials in ignored local configuration and out of logs, screenshots, and committed evidence.

## Local and proxied installation Settings

From the repository root, run the disposable Docker browser test with Docker Compose, Playwright Chromium, and OpenSSL installed:

```powershell
$env:SETTINGS_PROOF_SCREENSHOTS = Join-Path $env:TEMP 'iq-settings-screenshots'
node tests/fixtures/local-single-user-docker-proof.mjs
```

Set `OPENSSL` to the executable path if it is outside PATH. The test builds the application, starts isolated PostgreSQL volumes, holds a provider request open while the local owner applies a saved revision over HTTP, then submits an operator key through an HTTPS reverse proxy with an HTTP backend. It verifies that new work is refused during drain, the held request completes before activation, the container restarts once, and the same browser reconnects to the selected revision. It also checks rejected cross-origin writes and removes its disposable deployments. [Draining](../review/assets/local-single-user/local-settings-draining.png) · [Reconnected](../review/assets/local-single-user/local-settings-reconnected.png) · [Local HTTP screenshot](../review/assets/local-single-user/local-settings-saved.png) · [Proxied HTTPS screenshot](../review/assets/local-single-user/protected-settings-saved.png)
