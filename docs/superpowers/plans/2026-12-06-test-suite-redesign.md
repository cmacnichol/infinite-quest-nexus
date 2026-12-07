# Test Suite Redesign Plan

**Goal:** A pull request gets a complete, trustworthy result in 10 minutes or less (today: 50–60), and the suite is smaller and easier to maintain, with no loss of behavior coverage.

**Approach:** Split CI first, because that gives almost all of the speed and removes no tests. Then fix flaky tests, add a nightly tier for repeated or large-scale cases, and replace low-value tests one area at a time.

**Baseline:** `main` at `1c17a47a`, 2026-12-06. Branch `test-redesign`.

## 1. Where we are

Timings are medians of three successful CI runs (47701448706, 47699727012, 47667637045). The first two are the newest finished runs and predate the Phase 7b merge, which added more tests.

| Suite | Files on `main` | CI time | Share of a 60-minute run |
| --- | --- | --- | --- |
| PostgreSQL integration | 179 | 24–27 min, one file at a time | 45% |
| Browser (Playwright) | 81, of which 7 never run in CI | 23–27 min, 2 workers | 44% |
| Unit | 495 | about 3 min | 5% |
| Type check, build, Docker, setup | – | about 3 min | 5% |

Problems this plan fixes:

1. **One serial job.** Browser tests start after about 30 minutes. In 10 recent failed runs that reached them, all 10 failed there.
2. **A few files dominate integration time.** `story-continuity-evaluator` 170s, `generation-budget-growth` 81s, `story-continuity-review` 74s, `system-archive-e2e` 73s, `chronicle-chunk-retrieval` 72s.
3. **Hidden ordering dependency.** `tests/integration/legacy-management-build.integration.test.ts` needs `apps/web/dist` and `apps/web-next/dist`. In CI these exist only because the unit test `web-build-contract.test.ts` builds them earlier in the same job.
4. **Evidence capture on every run.** There are 371 `.screenshot(` call sites in `tests/e2e`. None compares images, and CI uploads none of them. Two calls in `legacy-ui-accessibility` measure contrast and must stay.
5. **Suites that never run.** `quiet-leaf-*` (4 files), `story-only-*` (2) and `web-awesome-core` (1) are excluded from the default Playwright config, and no CI job uses their configs. They can break unnoticed.
6. **Tests that check source text.** 49 unit files read application source or migration files. A regex count finds about 1,087 `toContain`/`toMatch` assertions on that text, 814 of them in `management-ui`, `story-player-ui` and `dashboard-ui`. They fail on harmless renames and can pass when behavior is broken.
7. **Names that describe old tasks.** 52 files are called `task-14…`, which says nothing about what they protect.
8. **Intermittent browser failures.** See Task 2.1.

## 2. Target design

### Test layers

| Layer | Proves | Does not do |
| --- | --- | --- |
| Static checks (`pnpm check`) | Types, import boundaries, forbidden data | Behavior |
| Unit | Domain rules, parsers, contracts, view models, DOM behavior in linkedom | Check that a function name or CSS value exists in a file |
| Integration | SQL, transactions, locks, isolation, migrations, composed workflows | Re-test pure logic already covered by unit tests |
| Browser | Focus, layout, navigation, persistence, streaming in real Chromium | Every API state at every width |

Test each behavior at the lowest layer that can really prove it. Add a higher layer only for a risk the lower one cannot see.

### Tiers

| Tier | When | Contents |
| --- | --- | --- |
| **PR** | Every PR and push to `main` | Everything except cases explicitly marked nightly |
| **Nightly** | Scheduled, and on demand | The full suite, large-scale cases, repeated widths, and the 2 `story-only-*` browser files that never run today |

`TEST_SCOPE=full` selects nightly behavior. Unset means PR scope. A test moves to nightly only if a named PR test still covers the same behavior at a smaller size or another width.

These **always stay in the PR tier**: campaign and world isolation, ownership and authorization, migrations, rejected-generation safety, Chronicle integrity, archive round trips, lease and lock races, and independent illustration failure. This matches the matrix in [testing.md](../../workflows/testing.md).

### CI shape

| Job | Work | Estimate |
| --- | --- | --- |
| `static-unit` | Data check, type check, unit suite | 5 min |
| `integration` ×4 | Web build (about 2s), one shard each | 7–8 min |
| `browser` ×4 | One Playwright shard each, 2 workers | 7–9 min |
| `package` | Build, bundle budget, Compose and Swarm validation, Docker image | 3–4 min |
| `ci-passed` | Fails unless every needed job succeeded | seconds |

- Balanced by measured duration, four integration shards take about 6.5 minutes each, plus setup. Four browser shards take about 6.3 minutes if balanced, but Playwright balances by test count, so allow more.
- Each integration shard has its own runner and its own PostgreSQL, so shards share no database state.
- This uses 11 jobs at peak. GitHub's free plan allows 20 at once, so a PR run and a `main` run together may queue briefly. Four shards, not more, is the starting point for that reason.

## 3. Rules for removing or moving a test

1. **Name the replacement.** Every removed test has a row in the PR description: old test, behavior protected, replacement test or reason none is needed.
2. **Prove the replacement.** Break the production behavior locally, confirm the replacement fails, then restore the code. Record it in the same row.
3. **"No replacement needed" has only three valid reasons:** it asserts on frozen fixtures, it checks an implementation detail with no user or security effect, or it repeats an identical case.
4. **Never mix removal with production changes.** If a test needs a code seam, add the seam in an earlier commit.
5. **Keep counts honest.** Each PR reports passed, failed and skipped counts before and after.

## 4. Work plan

Each phase is one PR unless noted. Phases 1 to 3 run in order. Phases 4 and 5 can overlap once Phase 3 has merged.

### Phase 1: Split CI (no tests removed)

**Task 1.1: Make the integration runner shardable**

Files: `scripts/run-isolated-integration.mjs`, `scripts/run-isolated-integration.d.mts`, `tests/unit/run-isolated-integration.test.ts`, new `tests/integration/timings.json`, new `scripts/merge-integration-timings.mjs`.

- [ ] Write failing unit tests for `selectShard(files, timings, { index, total })`:
  - the union of all shards is exactly the discovered files, with no duplicates;
  - the same input always gives the same shards;
  - a file missing from `timings` gets the median weight, or 1 when there are no timings;
  - entries for deleted files are ignored;
  - `0/4`, `5/4` and `abc` are rejected with a clear message.
- [ ] Implement greedy longest-first assignment:

```js
export function selectShard(files, timings, { index, total }) {
  const known = files.map((file) => timings[file]).filter((value) => value > 0).sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)] ?? 1;
  const weighted = files
    .map((file) => ({ file, weight: timings[file] > 0 ? timings[file] : fallback }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file, "en-US"));
  const shards = Array.from({ length: total }, () => ({ load: 0, files: [] }));
  for (const { file, weight } of weighted) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best));
    lightest.load += weight;
    lightest.files.push(file);
  }
  return shards[index - 1].files.sort((a, b) => a.localeCompare(b, "en-US"));
}
```

- [ ] Accept `--shard=<index>/<total>`. Without it, run everything, as today.
- [ ] Run every file in the shard even after a failure. Print the failed files at the end and exit 1. Today the runner stops at the first failure.
- [ ] Write per-file seconds to `test-results/integration-timings.json`. The merge script combines shard files into `tests/integration/timings.json`.
- [ ] Seed `timings.json` with the medians of the three measured runs.

**Task 1.2: Remove the hidden build dependency**

- [ ] On a clean checkout, confirm that `legacy-management-build.integration.test.ts` fails without `dist`.
- [ ] Add `pnpm build:web:legacy && pnpm build:web:next` to the integration job before the tests. Keep the test's existing clear error for local runs.
- [ ] Install Chromium in the integration job. `legacy-management-build`, `system-archive-e2e` and the opt-in part of `world-library` use it.

**Task 1.3: Let browser tests split within a file**

`campaign-cast.e2e.test.ts` takes 7.7 minutes by itself, so splitting by file cannot balance.

- [ ] Set `fullyParallel: true` in `playwright.config.ts`. I checked the default suite: no `beforeAll`/`afterAll` hooks, and the only module-level mutable state (`legacy-ui-campaign-edits`) is reset in `beforeEach`.
- [ ] Run the suite three times with `--repeat-each=1 --retries=0` and compare failures with `main`. Fix any order dependency in the test, rather than marking the file serial.
- [ ] Check that tests writing to fixed `test-results/…` paths do not read each other's files.

**Task 1.4: Rewrite the workflow**

Files: `.github/workflows/ci.yml`, `tests/unit/ci-workflow.test.ts`, `docs/workflows/testing.md`.

- [ ] Create the jobs from section 2. Use `fail-fast: false` on both matrices so one run shows every failure.
- [ ] Cancel outdated PR runs, but never `main` runs:

```yaml
concurrency:
  group: ci-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

- [ ] Add a `changes` job. When every changed file is under `docs/` or ends in `.md`, skip `integration`, `browser` and `package`. Always run `static-unit`, because some unit tests read documentation files. If the comparison fails, run everything.
- [ ] Make `ci-passed` use `if: always()` and list every job in `needs`. It accepts `skipped` only for a docs-only change.
- [ ] Upload Playwright traces on failure, and integration timings always, with 7-day retention. Use synthetic fixture data only, which is already the rule for these suites.
- [ ] Add per-job timeouts: 20 minutes for shards, 15 for `static-unit` and `package`.
- [ ] Update `ci-workflow.test.ts`. Keep its secret and database checks. Replace the exact step text with: each suite command is present, shard totals match the matrix, and `ci-passed` needs every job.
- [ ] Quiet integration logs. One run produces about 520,000 lines. Default `LOG_LEVEL` to `warn` in the runner when it is unset, then confirm that the tests that set or read log levels still pass.

**Done when:** three consecutive runs finish in 10 minutes or less, the executed test count matches the same commit on the old workflow, and a deliberately failing test in each suite turns `ci-passed` red.

**Owner action after merge:** make `ci-passed` a required check on `main`. `main` currently has no branch protection.

### Phase 2: Make browser results trustworthy

**Task 2.1: Fix the intermittent tests**

Seen failing or needing a retry in the runs I checked:

- [ ] `legacy-activity`: "persisted lifecycle revalidates before cache display…" (failed two runs)
- [ ] `legacy-ui-stream-rendering`: "manual wheel scrolling pauses auto-follow…" (needed a retry in two runs)
- [ ] `legacy-ui-workspaces`: "rapid_history_intent_keeps_latest_route…" (failed one run)
- [ ] `legacy-ui-action-drafts`: "same_text_ordinary_revision_survives_pending_opening_reload" (one run)
- [ ] `generation-review`: "web-next keeps the exact saved narration after Keep and result reload" (needed a retry in one run)

For each, reproduce with `--repeat-each=30 --workers=4`. Decide whether the product or the test is racing. Fix product races as bugs. Replace fixed waits with a wait on observable state. Do not raise timeouts or retries as the fix.

- [ ] Keep one CI retry, and list retried tests in the job summary so flakes stay visible.

**Task 2.2: Capture evidence only on request**

Files: new `tests/e2e/helpers/evidence.ts`, then the files with `.screenshot(`.

- [ ] Add `captureEvidence(target, options)`. It does nothing unless `E2E_EVIDENCE=1` or one of the existing screenshot-directory variables is set.
- [ ] Replace evidence screenshots with the helper. Leave the two contrast screenshots in `legacy-ui-accessibility` alone.
- [ ] Watch for tests that pass only because a screenshot added a delay. Add the missing assertion there.
- [ ] Where a test resizes only to take a picture, move the resize behind the same switch, unless an assertion follows it.
- [ ] The four `screenshots: cards and every origin's page…` tests in `web-next-campaign-characters-page`: keep any real assertions as a normal test and run the captures nightly.
- [ ] Record browser time before and after. This saving has not been measured.
- [ ] Document `E2E_EVIDENCE=1` in `testing.md`. UI PRs still need screenshots.

**Done when:** 10 consecutive browser runs on one commit pass without a hard failure, and no test in the list above needed a retry.

### Phase 3: Add the nightly tier

**Task 3.1: Scope switch and workflow**

- [ ] Add `tests/helpers/test-scope.ts`, exporting `fullScope = process.env.TEST_SCOPE === "full"`.
- [ ] In `playwright.config.ts`, exclude `@nightly` titles unless the scope is full.
- [ ] Add `.github/workflows/nightly.yml` with `schedule` and `workflow_dispatch`. Reuse the PR jobs through a reusable workflow so the two cannot drift.
- [ ] On failure, open or update one GitHub issue labelled `nightly-failure`. Give only that job `issues: write`.
- [ ] Document running the nightly workflow by hand before a release. `container.yml` runs no tests itself.

**Task 3.2: Move or shrink heavy integration cases**

| Case | PR tier | Nightly | Approx. PR saving |
| --- | --- | --- | --- |
| `story-continuity-evaluator` | 1 seed: 20 scenarios × 3 modes = 60 runs | 2 seeds = 120 runs | 85s |
| `chronicle-chunk-retrieval` "measures bounded v5…" | 300 turns | 300 and 2,000 turns | 38s |
| `history-coverage-context` "every supported envelope" | 1M budget | 1M and 4M budgets | measure first |

- [ ] Evaluator: the seed is only used in a label, so the second pass repeats identical inputs. Derive the expected counts from the seeds actually run instead of the literal `120`.
- [ ] Make `scripts/evaluate-story-continuity.ts` pass `TEST_SCOPE=full`, so `pnpm evaluate:story-continuity` still reports all 120 samples.
- [ ] Leave `generation-budget-growth` and `story-continuity-review` in the PR tier. `testing.md` requires both retrieval paths and the review workflow. Profile their setup separately if they become the longest files.

**Task 3.3: Stop repeating logic at phone width**

There are 74 phone-width tests with a desktop twin in the measured runs, about 246 seconds of test time (about 2 minutes of CI time at 2 workers). Phase 7b added more.

| Test checks | Rule |
| --- | --- |
| Overflow, sticky layers, zoom, touch targets, or anything that branches on width | Keep both widths on PRs |
| API calls, saved values, conflict handling, messages | Desktop on PRs, phone width `@nightly` |
| Both | Split out one short layout test for phone width |

- [ ] `generation-review` (20 phone cases): keep one phone case per interface for layout and tag the rest.
- [ ] `campaign-cast` (18 phone cases, plus those from 7b): keep lifecycle, sheet and review layout at phone width. Tag the rest.
- [ ] Apply the same rule to the remaining files that loop over widths.
- [ ] Keep both interfaces (`legacy` and `next`) on PRs. They are different code, so they are not duplicates.

**Task 3.4: Run the suites that never run**

- [ ] Run each suite from its documented commands and record the result:
  - `story-only-*` (2 files): these need a disposable runtime from `scripts/story-only-ui-runtime.ts`.
  - The Quiet Leaf and Web Awesome suites were removed by owner decision (section 8).
- [ ] Add each working suite to nightly. Make the `story-only-*` screenshots use the evidence helper, because they currently write into tracked `docs/review/` folders.
- [ ] If a suite is broken, file an issue, then fix it or bring the owner a removal proposal. Do not leave it silently excluded.

**Done when:** the nightly workflow passes on three consecutive nights and every test file in the repository runs in at least one tier. The live-provider test (`tests/live`) and opt-in fixtures such as `settings-panel-restart` are listed exceptions in `testing.md`.

### Phase 4: Replace source-text tests

Split into four PRs, smallest risk first. These barely change CI time. The benefit is fewer false failures and real coverage.

| PR | Files | Text assertions (approx.) |
| --- | --- | --- |
| 4a | `image-job-durability`, `legacy-provider-modal`, `story-settings`, `legacy-story-memory-ui`, migration text checks in `prompt-library` | 98 |
| 4b | `dashboard-ui`, `legacy-management-build`, `web-next-campaign-editor`, `web-next-story-page` | 185 |
| 4c | `management-ui` | 363 |
| 4d | `story-player-ui` | 360 |

Sort every assertion into one of these:

| Kind | Example | Action |
| --- | --- | --- |
| Frozen fixture text | `image-job-durability` checks SQL read from `pre-baseline-migrations.json.gz` | Delete. The file cannot change, and real migration tests cover the upgrade. |
| Name or style exists | `toContain('function toast(msg, duration)')`, `--bg: #0d1018` | Delete |
| Behavior described by text | "resumes a provider workflow instead of submitting it twice" | Name the behavior test that covers it, or write one |
| HTML structure and accessibility | Panel contains a file input and an `aria-live` status | Keep, using parsed DOM queries |
| Security or ownership rule | Passwords left out of edit snapshots, no browser-side archive parsing | Behavior test, or a rule in an existing `check-*-boundaries` script |

- [ ] Use existing coverage first. Example: `image-pipeline.integration.test.ts` "persists a Sogni workflow ID, resumes polling, and stores the downloaded artifact" already proves one submission and the idempotency key.
- [ ] Do not delete whole files. `management-ui` and `story-player-ui` also contain many real behavior tests, such as stale-response and history races.
- [ ] Some behavior tests there cut functions out of `nexus.js` and run them with `Function(...)`. When one needs changing, move that function into an importable module first. Do not start a general rewrite of the legacy interface.

**Done when:** every remaining unit test that reads application source is on a short allowlist with a reason.

### Phase 5: Rename and merge the `task-14` files

Two PRs, so reviewers can see that renames change nothing.

**PR 5a: pure renames with `git mv`**

- [ ] Rename each file and its `describe` title after the feature it protects. Examples:

| Today | New name |
| --- | --- |
| `task-14e3b2c-portable-repository.integration` | `portable-import-repository.integration` |
| `task-14e3b3-finalized-delivery.integration` | `export-finalized-delivery.integration` |
| `task-14e3b4-secure-storage-repository.integration` | `secure-storage-repository.integration` |
| `task-14e3e4-portable-normalized-publication.integration` | `portable-asset-publication.integration` |
| `task-14e3f-production-composed-parity.integration` | `production-import-export-routes.integration` |
| `task-14e3b4-secure-filesystem-adapter` | `secure-filesystem-adapter` |
| `task-14e3g-production-binding` | `production-import-binding` |

- [ ] Put the full 52-row map in the PR description. Update `timings.json` and the file lists in `run-e3f-…` and `run-e8-isolated-integration.mjs`.
- [ ] Confirm that test counts are identical before and after.

**PR 5b: merge overlaps**

- [ ] Merge the nine boundary files (`…composition-boundaries` ×3, `14e3e2-`, `14e3e3-`, `14e3e4-private-storage-`, `14e3e7-maintenance-`, `14e3e8-…parity-` and `14e3f-…boundaries`) into one file per checker script. Many repeat the same import-form cases (static, re-export, `require`, dynamic). Make those one shared table.
- [ ] `pnpm check` already scans the real source tree with several of these checkers. Keep unit tests for how a checker detects violations. Remove a second full-tree scan only where `check:repository` runs the same checker. At least the `14e3e8` and `14e3f` checkers are not imported there, so wire them in first.
- [ ] Merge the two image-normalization files and the small private-contract files.
- [ ] Review the `test:e8:integration` and `test:e3f:integration` scripts. The full runner already runs every integration file. Remove them if nothing needs them, and update the test that reads the e3f script.
- [ ] Do not delete the integration tests for storage, recovery or publication. All 23 together take only about 2 minutes, and they protect user data.

### Phase 6: Keep it healthy

Ship with the last Phase 5 PR.

- [ ] Add `tests/unit/test-suite-policy.test.ts`, which fails when:
  - a test filename starts with `task-`;
  - a browser test calls `.screenshot(` outside the evidence helper or the allowlist;
  - a unit test reads application source and is not on the allowlist;
  - a test file belongs to no tier.
- [ ] Restructure `docs/workflows/testing.md`: layers, tiers, how to choose, and how to run. Move dated benchmark results into `docs/review/`.
- [ ] Update `AGENTS.md` with one rule: extend or replace a related test before adding a file, and add a phone-width copy only for layout risk.
- [ ] Review the job-summary timings monthly. Refresh `timings.json` when the slowest shard runs more than 25% longer than the fastest.

## 5. Expected result

| Measure | Today | After Phase 1 | After Phase 6 |
| --- | --- | --- | --- |
| PR result | 50–60 min | 8–10 min (estimate) | 8 min or less (target) |
| Time to first browser failure | about 30 min | under 10 min | under 8 min |
| Browser files never run | 7 | 2 | 0 |
| `task-14` files | 52 | 52 | 0 by that name, about 40 after merging |
| Source-text assertions | about 1,087 | about 1,087 | Allowlist only |

The number of tests will fall modestly. That is intended: most of the cost came from how the tests run, not how many there are.

## 6. Risks

| Risk | Response |
| --- | --- |
| Splitting exposes hidden order dependencies | One is already known (Task 1.2). Run old and new workflows on the same commit and compare counts before merging. |
| `fullyParallel` creates new flakes | Three runs without retries before merge. Reverting is one line, at the cost of balance. |
| Nightly failures are ignored | One visible issue per failure. Nightly cases always have a smaller PR version. |
| Conflicts with ongoing character-editor work | `campaign-cast` and `management-ui` change often. Keep those PRs small and land them between feature phases. |
| A removed test was protecting something | Section 3 rules: name a replacement and prove that it fails when the code is broken. |

**Rollback:** every phase changes only tests, scripts, docs and CI, apart from small module extractions in Phase 4 and any product race fixed in Task 2.1. Each can be reverted on its own.

## 7. Results

The checklists above are the original plan and are not ticked off. This section records what was done and what differs.

### Phase 1

[PR 243](https://github.com/cmacnichol/infinite-quest-nexus/pull/243) finished in 10 minutes with no retries. The slowest jobs were browser shard 1 (9.7 minutes) and integration shard 4 (7.9 minutes). `ci-passed` is a required check on `main`.

### Phase 2

None of the five intermittent tests failed in 30 local repeats. With the CPU throttled 8 times, two failed with the same errors as CI.

| Test | Cause | Fix |
| --- | --- | --- |
| `generation-review` | **App bug.** The Story page replaced the Keep button between press and release, so the click was lost without a message. | The page waits for the button's release before rendering. Two regression tests. |
| `legacy-activity` | A restored page reads the feed when it opens and again after its illustration check, so the test counted reads too early. | Wait until the reads stop before counting. |
| `legacy-ui-action-drafts` | A request held by the page before the reload completed the job first. | Release it after the reloaded page watches the job. |
| `legacy-ui-stream-rendering` | `scrollend` could belong to the auto-follow scroll. | Check the scroll position. |
| `legacy-ui-workspaces` | Back arrived before the dialog's `close` event, so it joined the prompt just answered. The app keeps the edits, which is correct. | Wait for the dialog to finish closing. |

After the fixes, 175 throttled repeats passed.

[Ten full browser runs](https://github.com/cmacnichol/infinite-quest-nexus/actions/runs/47746701978) on one commit had no hard failure. The only retries were `legacy-activity`, in 4 of the 10, because the first fix waited for just one of the two reads. It now waits for both, and 15 local repeats passed.

In CI, the four browser shards took 26.4 minutes in total and the slowest took 7.4, compared with 27.8 and 9.7 in Phase 1. That is one run each, so treat it as an indication only.

A full local browser run without screenshots passed, apart from one test that failed because Windows ran out of sockets and passed when repeated.

### Phase 3

Local times for the reduced integration cases, whole file:

| File | Pull request | Nightly |
| --- | --- | --- |
| `story-continuity-evaluator` | 83s | 158s |
| `chronicle-chunk-retrieval` | 13s | 42s |
| `history-coverage-context` | 17s | 24s |

36 of the 928 browser tests moved to the nightly run. I kept phone width on pull requests wherever a test measures layout or branches on width, which is more than this plan expected. `campaign-cast` also keeps its sheet, review and lifecycle tests at phone width.

The two `story-only-*` suites had never run in CI. Two things were stale: a helper called the API before opening a page, and a message comparison did not allow for the correlation ID that errors now include. After fixing both, all 46 tests pass.

The first CI run failed in `campaign-cast-v2-context`. The test checks that a prompt does not contain `1d20`, and a random UUID did. That check and two like it now ignore generated ids.

### Phase 4

| | Before | After |
| --- | --- | --- |
| Unit tests that ran | 6,829 | 6,708 |
| Browser tests on pull requests | 892 | 958 |
| Lines of unit tests | | about 2,000 fewer |

143 source-text tests are gone and 26 others kept only their behavior checks. The PR lists each one with what covers it now. The 66 new browser tests replace what had no other coverage. They make the browser jobs slightly longer; this phase trades that for coverage that fails only when something breaks.

I checked the replacements by breaking 127 behaviors, one at a time. At first, more than 40 of the breakages went unnoticed, so those became new or stricter tests. Seven are still not caught on their own, because a second check in the code protects the same behavior. The PR names them.

The work found three faults in the old interface:

- Elements marked `hidden` stayed visible where a more specific style applied. These were the transfer acknowledgement, the import character choice and the import destination fields.
- The Story scratchpad had no name for screen readers.
- A script still looked for a Save button that no longer exists.

`tests/unit/test-suite-policy.test.ts` lists the 33 unit tests that still read application source, each with a reason.

### Phase 5

| | Before | After |
| --- | --- | --- |
| Files named `task-14…` | 52 tests and 1 helper | 0 |
| Unit test files | 495 | 484 |
| Unit test names | 6,708 | 6,687 |
| Integration test names | 2,284 | 2,284 |

The renames changed no test. Afterwards, 14 unit files became three, and each boundary checker has one test file. `check:repository` is now the only place that scans the real source for private storage, portable imports, private composition, capacity, asset maintenance and retired modules.

One part differs from the plan. The plan was to add the `14e3f` checker to `check:repository`. That checker describes the code from before production switched to the new storage. It reports ten violations on today's code, and its test expected exactly those ten. So I removed it.

`test:e8:integration` and `test:e3f:integration` are gone. The normal runner already runs every file they listed.

### Phase 6

`tests/unit/test-suite-policy.test.ts` now also fails when:

- a test file is where no test command would run it;
- a browser file is missing from both Playwright configurations;
- a file name starts with `task-`;
- a test takes a screenshot without the evidence helper.

The first rule found three files with 17 tests in `tests/fixtures/authoring` that no command ran. They pass, and are now in the unit suite.

[The testing guide](../../workflows/testing.md) now covers layers, tiers, how to choose, how to run, CI and checks for specific areas, in that order. The measured benchmark results are in [a separate record](../../review/2026-12-07-benchmark-reference-results.md).

Still open:

- **Three passing nights.** The schedule starts only once Phase 3 is on `main`.
- **`system-archive-e2e` fails now and then.** It failed on `main` before this work and once on the Phase 2 PR. The replacement worker reports `archive-export-inconsistent`, and the log does not say which check failed.
- **Monthly upkeep.** The guide describes it.

## 8. Owner decisions (2026-12-06)

1. **Nightly tier:** approved. The cases in Tasks 3.2 and 3.3 run nightly instead of on every PR.
2. **Required check:** approved. Make `ci-passed` required on `main` after Phase 1 merges.
3. **Quiet Leaf and Web Awesome browser suites:** remove for now. Done alongside Phase 1: five browser files, their two Playwright configs, and one permanently skipped case in `generation-review`. Unit tests and the manual catalogue stay.
