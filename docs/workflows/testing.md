# Testing

How this project tests, where each test runs, and what to run for a change. The rule for every change is in `AGENTS.md`, under "Testing Requirements".

- [Layers](#layers)
- [Tiers](#tiers)
- [Choosing tests](#choosing-tests)
- [Running tests](#running-tests)
- [CI](#ci)
- [Checks for specific areas](#checks-for-specific-areas)

## Layers

Test each behavior at the lowest layer that can prove it. Add a higher layer only for a risk the lower one cannot see.

| Layer | Where | Use it for | Do not use it for |
| --- | --- | --- | --- |
| Static | `pnpm check` | Types, import boundaries, forbidden data | Behavior |
| Unit | `tests/unit` | Domain rules, parsers, contracts, page behavior in linkedom | Checking that a function name or CSS value appears in a file |
| Integration | `tests/integration` | SQL, transactions, locks, isolation, migrations, whole workflows on real PostgreSQL | Logic that a unit test already covers |
| Browser | `tests/e2e` | Focus, layout, navigation, saving and streaming in Chromium | Every API state at every width |
| Live | `tests/live` | A real provider, on request | Anything that a deterministic provider can show |

`tests/unit/test-suite-policy.test.ts` enforces four rules:

- Every test file is in one of these folders, so that some command runs it.
- File names say what the test protects. A name cannot start with `task-`.
- Screenshots go through `captureEvidence`, apart from the exceptions it lists.
- A unit test that reads application source is on its list, with a reason.

## Tiers

| Tier | When | Contents |
| --- | --- | --- |
| Pull request | Every pull request and push to `main` | Everything except the nightly cases |
| Nightly | Every night, and on request | Everything, with `TEST_SCOPE=full` |
| By hand | When you run it | `tests/live`, cases that skip unless their own variable is set, such as `settings-panel-restart`, and `pnpm compare:auxiliary`, which [compares two models](../installation/provider-configuration.md#compare-a-small-model-with-the-story-model) |

A case may move to nightly only if a pull request test still covers the same behavior at a smaller size or another width. These always stay in the pull request tier:

- campaign and world isolation
- ownership and authorization
- migrations
- safety when a generation is rejected
- Chronicle integrity
- archive round trips
- lease and lock races
- independent illustration failure

## Choosing tests

1. Review the tests for each changed file.
2. Extend or replace a related test before you add a file.
3. Check that the test fails when the behavior is broken.
4. When you add a browser test at several widths, run phone width on pull requests only if the test checks layout, touch targets or anything that depends on width. Otherwise pass `phoneNightly(width)` from `tests/helpers/test-scope.ts`.
5. Use the table below and [Checks for specific areas](#checks-for-specific-areas) for the rest. A change does not need every suite.

| Change | Tests must show |
| --- | --- |
| Generation or retrieval | Rejected or incomplete generations do not change campaign state or Chronicle memory. One campaign's data cannot appear in another campaign's prompt. |
| Illustrations | Images disabled, image endpoint unavailable, incompatible image models, independent retries, and a story that completes when its illustration fails. A passage keeps its people and their looks across retries, and only people from its own list reach the prompt. Portraits are sent only when the campaign has switched them on, and only those of its own characters. With the setting off or a model that takes none, the request is the same as before. |
| Ownership, import or the first user | Creating the first user twice has no extra effect. Content from before authentication gets an owner. Imports get the right owner. A caller cannot supply another identity. Queries never cross users. |
| OIDC, when it is built | Linking to the existing first user keeps its UUID. A first login cannot claim ownership automatically. Identity links are unique. |
| Visible UI | The interaction works in a rendered browser, with screenshots in the pull request. Consider startup, world and character selection, generation, choices, model switching, output-limit recovery, save and load, import and export, and narrow layouts. |
| Documentation only | `pnpm --filter @infinite-quest/docs build` passes, which checks local links. The diff is reviewed, and `git diff --check` passes. |

New services should introduce:

- Unit tests for domain transitions, prompt sanitization, parser recovery, retrieval ranking, and context budgeting.
- Contract tests for browser/API, worker/text endpoint, worker/image endpoint, and database boundaries.
- Integration tests using a real test database and a deterministic mock LM Studio server.
- End-to-end tests for world creation, version publication, campaign switching, turn generation, restart recovery, and export/import.
- Regression fixtures for truncated output, malformed JSON, reasoning-only output, missing stateful responses, model switching, duplicate submissions, and RPG-mechanic leakage.

## Running tests

| Command | Runs |
| --- | --- |
| `pnpm check` | Static checks |
| `pnpm test:unit` | Unit tests |
| `pnpm test:integration` | Integration tests, one file at a time, each with its own database |
| `pnpm test` | Unit, then integration |
| `pnpm test:local` | The same tests as `pnpm test`, in Linux containers and several files at a time |
| `pnpm test:e2e` | Browser tests |
| `pnpm test:e2e:story-only` | The two `story-only-*` browser suites, through a real runtime |

Run focused tests while you work. Before you submit, run the checks that apply to the change, including type and build checks.

### The fast local run

`pnpm test:local` is the quickest way to run every unit and integration test on one computer. It needs only Docker. Every database call from Windows into a container is slower than one inside Linux, and integration tests make many of them. On Windows it also runs the integration tests that `pnpm test` skips there.

```sh
pnpm test:local
pnpm test:local tests/unit/run-local-tests.test.ts tests/integration/migrations
pnpm test:local --workers=3
```

- It tests a copy of your working tree, including uncommitted and new files, but not ignored ones. You can keep editing while it runs.
- Each run has its own database and containers and publishes no port, so runs in different worktrees do not disturb each other. They do share the processor: use fewer workers if you run two at once.
- The first run builds an image of about 3 GB with Node.js, `psql` and Chromium. Later runs reuse it.
- `--workers` sets how many integration files run at once. The default is six on a computer with 16 threads or more, and fewer on smaller ones. More than that fills the processor, and tests with time limits then fail. Unit tests use twice as many workers.
- Unit tests get 20 seconds instead of 5 before they count as hung, because other programs may be using the computer. CI keeps the 5-second limit.
- The files in `RUN_APART` in `scripts/run-local-tests.mjs` run after the others. Add a file there if it changes shared build output or limits how long a step may take.
- The files share one PostgreSQL server. A test that reads `pg_locks` or `pg_stat_activity` must filter by its own database or process IDs, or it sees the locks of other files.

It honors `TEST_SCOPE` and `LOG_LEVEL`. CI does not use it.

### One file or one shard

For focused database tests, pass `--config vitest.integration.config.ts`; it provisions the dedicated test database and installs per-file isolation. Direct Vitest invocation without that configuration may exit successfully while skipping database cases when `TEST_DATABASE_URL` is absent. The full `pnpm test:integration` runner selects that configuration automatically.

To reproduce one shard locally:

```sh
pnpm build:web:legacy
pnpm build:web:next
pnpm test:integration --shard=2/4
pnpm test:e2e --shard=2/4
```

The integration runner continues after a failed file and lists every failure at the end. It sets `LOG_LEVEL=warn` unless you set another level. `tests/integration/timings.json` balances the shards. A new file needs no entry.

### The nightly cases

To run the same cases locally:

```sh
TEST_SCOPE=full pnpm test:integration
TEST_SCOPE=full pnpm test:e2e
pnpm test:e2e:story-only
```

In PowerShell, set `$env:TEST_SCOPE = "full"` first. On Linux, `test:e2e:story-only` needs built web clients. On Windows it builds its own container, and it uses the integration PostgreSQL container unless `INFINITEQUEST_TEST_DATABASE_URL` and `INFINITEQUEST_TEST_POSTGRES_CONTAINER` name another one.

### Nested worktrees

If this checkout contains nested worktrees, the root unit script can discover their tests. Use this explicit exclusion until test discovery is constrained in code:

```sh
pnpm test:unit --exclude '**/.worktrees/**' --exclude '**/.codex/**' --exclude '**/.claude/**'
```

### Screenshots

Screenshots are evidence for reviewers, not assertions. Browser tests take them only when `E2E_EVIDENCE=1` is set, or when one of the existing evidence-directory variables such as `CAST_SCREENSHOT_ROOT` is set:

```sh
E2E_EVIDENCE=1 pnpm exec playwright test legacy-ui-journeys
```

In PowerShell, set `$env:E2E_EVIDENCE = "1"` first. Files go to `test-results/` unless the test names another directory. Use `captureEvidence` from `tests/e2e/helpers/evidence.ts` in new tests, and never rely on a capture to let the page settle. Visible UI changes still need screenshots in the pull request.

### Reporting

Report passed, failed, and skipped checks separately, including reasons for skips. Unit tests do not establish real PostgreSQL, browser, or live-provider behavior. A skipped integration or browser check is not a pass.

## CI

`.github/workflows/ci.yml` runs on pull requests and on `main`. It calls `.github/workflows/test-suite.yml`, which runs these jobs in parallel:

- `static-unit`: data check, type check, and unit suite. It always runs.
- `integration`: four shards. Each has its own PostgreSQL.
- `browser`: four Playwright shards.
- `package`: application build, Compose and Swarm validation, and container image.

The `ci-passed` job passes only when every job passed. It is the required check on `main`.

A pull request that changes only `docs/` and root Markdown files skips `integration`, `browser`, and `package`. A new push cancels the previous run of the same pull request.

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

### Upkeep

Review the timings in the job summaries once a month. When the slowest shard runs more than 25% longer than the fastest, download the `integration-timings-*` artifacts of a pull request run and pass each JSON file to `node scripts/merge-integration-timings.mjs`.

## Checks for specific areas

### Nexus character workspace

The focused UI suites are `nexus-character-workspace`, `nexus-protagonist-workspace`, `nexus-roster-mechanics`, and `nexus-character-native-zoom` under `tests/e2e/`. Run them alongside character authoring, unified editor, campaign cast, authoring disclosures, campaign edits and campaign creation after changing shared character presentation. Set `CAST_SCREENSHOT_ROOT` to an evidence directory when capturing artifacts. The native-zoom proof uses a disposable Chromium profile and extension to set and verify tab zoom; CSS zoom or a smaller viewport is separate evidence.

[Acceptance evidence](../review/nexus-character-workspace-acceptance.md) distinguishes database, fixture-browser, native-zoom and physical-keyboard verification.

### Character review dismissal

For pending-review changes, run the decision, discovery, migration and API PostgreSQL suites, including automatic publication after detail dismissal and distinct identities sharing a quotation. Cover the whole path through the real API and database: dismiss a source-backed detail, resolve its identity, reload, repeat publication, inspect receipts and isolation, and undo from Dismissed. Pair it with the affected browser suite for both clients and narrow layouts, plus an actual browser zoom test. Record fixture-browser and composed database evidence separately. Native browser zoom does not establish physical mobile-keyboard behavior. See the [acceptance record](../review/character-review-dismissal-and-retraction-acceptance.md).

For fact-correction changes, also cover preview, retract, reload, context projection, exact-source rescan suppression, restore, merge/unmerge and portable journal remapping. Exercise archive, branch and transfer with PostgreSQL, preserve supersession edges, and check another campaign and pinned world. This coverage must use a real API and database; fixture saves do not prove persistence. Record expected console failures and any limitations of their correlation.

### Generation rejection review

Changes to the durable generation-review workflow require a composed real-PostgreSQL test with a deterministic streaming provider. It must capture a complete primary response, pause on a reviewable finding, make an explicit decision, commit through the normal transaction, and prove that final Keep makes no additional primary or continuity-repair request. Cover append and replacement plus Action and scene input paths. Pair it with the Story Direction choice/replacement integrations, private-memory and foreign-campaign retrieval isolation, and independent illustration-enqueue failure coverage. Browser fixtures establish player behavior; they do not replace the PostgreSQL workflow test. Deterministic providers establish workflow correctness, not live narrative quality.

### Story context integrity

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

### Continuity review release gate

Record deterministic workflow, real-PostgreSQL, browser, and live-review evidence separately. A full suite that contains unrelated or pre-existing failures is still a failed release gate; record its complete passed, failed, and skipped counts and baseline comparisons before triage. The v2 continuity checkpoint reader is incompatible with the baseline v1-only reader: before rolling back workers, pause intake and drain or explicitly pause every job that may read a v2 checkpoint. Never rewrite a frozen candidate or checkpoint to make rollback appear safe.

### Story continuity evaluation

The [continuity evaluator runbook](../runbooks/story-continuity-evaluation.md) covers the deterministic PostgreSQL authority-to-provider matrix and explicitly authorized live copied-campaign runs. Record release applicability and absent evidence in the [release-readiness report](../review/story-memory-release-readiness-2026-09-16.md); synthetic-provider tests do not establish live model quality.

Generation-review changes also require `tests/integration/story-continuity-review.integration.test.ts` with the PostgreSQL integration configuration. Its deterministic SSE fixture must cover a complete streamed candidate, the review decision, and the subsequent commit or restart. Record provider-call counts separately for primary generation, review, and repair. When a Keep decision is involved, verify the saved candidate hash and exact accepted payload, then verify the next turn receives accepted fiction but no private review finding or foreign-campaign canary. Illustration enqueue failures must leave the accepted turn intact.

### Story-only campaign policy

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

### Story-only runtime container on Windows

On Windows, the disposable [Story-only runtime CLI](../../scripts/story-only-ui-runtime.ts) connects its temporary Docker network to an existing PostgreSQL container. Set `STORY_ONLY_RUNTIME_POSTGRES_CONTAINER` to the coordinator-owned container name matching the private database configuration before invoking the CLI directly. An unset value retains `infinitequest-story-only-test`; an empty or unsafe name fails before database allocation, file cleanup, or Docker commands. The same resolved name is used for network connection, the runtime database hostname, and disconnection on both successful close and startup failure. Only the fixture's generated database is dropped.

This option does not change [the signal runner](../../scripts/story-only-runtime-signal-runner.ts), which retains its dedicated-container proxy contract. Use the direct CLI for a separately owned Windows test container. Keep database URLs and credentials in ignored local configuration and out of logs, screenshots, and committed evidence.

### Generation notifications

Run `tests/integration/generation-events.integration.test.ts` against real
PostgreSQL to verify commit visibility, notification-before-subscribe races,
deduplication, listener reconnect, reconciliation, bounded subscriber pool use,
and terminal SSE delivery.

The [reference results](../review/2026-12-07-benchmark-reference-results.md#generation-notifications) have the last measured latency.

### Worker concurrency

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

Compare the result with the [reference results](../review/2026-12-07-benchmark-reference-results.md#worker-concurrency).

### Play-loop reads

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

Compare the result with the [reference results](../review/2026-12-07-benchmark-reference-results.md#play-loop-reads). The query counts, zero errors and response sizes there are the targets, and a route whose code changes must not become more than 10% slower.

### Story activity history

The [activity history runbook](../runbooks/activity-history.md) documents additive rollout/rollback, retention, publication health, quarantine and cache coverage. See [acceptance evidence](../review/legacy-activity-verification.md) for the composed PostgreSQL/API/provider workflow, portability checks, browser screenshots and separately reported limitations.

### Local and proxied installation Settings

From the repository root, run the disposable Docker browser test with Docker Compose, Playwright Chromium, and OpenSSL installed:

```powershell
$env:SETTINGS_PROOF_SCREENSHOTS = Join-Path $env:TEMP 'iq-settings-screenshots'
node tests/fixtures/local-single-user-docker-proof.mjs
```

Set `OPENSSL` to the executable path if it is outside PATH. The test builds the application, starts isolated PostgreSQL volumes, holds a provider request open while the local owner applies a saved revision over HTTP, then submits an operator key through an HTTPS reverse proxy with an HTTP backend. It verifies that new work is refused during drain, the held request completes before activation, the container restarts once, and the same browser reconnects to the selected revision. It also checks rejected cross-origin writes and removes its disposable deployments. [Draining](../review/assets/local-single-user/local-settings-draining.png) · [Reconnected](../review/assets/local-single-user/local-settings-reconnected.png) · [Local HTTP screenshot](../review/assets/local-single-user/local-settings-saved.png) · [Proxied HTTPS screenshot](../review/assets/local-single-user/protected-settings-saved.png)
