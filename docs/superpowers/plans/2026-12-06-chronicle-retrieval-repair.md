# Chronicle Retrieval Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a player refers to something that happened long ago, the narrator receives that passage. Today it is often missing. In the recall test below, 7 of 10 cases fail on `main`, and none fail after the repair.

**Architecture:**
- **Keywords.** One new SQL helper scores text by the rarity of the words it shares with the direction. Passage search, the legacy lookup and both fact queries all use it.
- **Recency.** Rank fusion counts recency once. The copies of it in the importance, kind and temporal signals are removed.
- **Lore.** World entries that the player does not name are ordered by the same rarity idea instead of by their place in the file.

**Tech Stack:** TypeScript ESM, PostgreSQL full-text search with pgvector, Vitest unit and integration suites.

**Findings:** R1 to R3 in the [story memory handoff](../../review/2026-12-06-retrieval-and-sillytavern-handoff.md#separate-pull-request-retrieval-repair).

**Delivery:** one pull request from `main`, merged **before Phase 8a**. The user decided this order on 2026-12-06.

**The code is already written and tested.** Each code task has a patch in `docs/superpowers/plans/2026-12-06-chronicle-retrieval-repair/`. The patches were made against `59ffec93`, in a scratch copy of the repository. Nothing has been applied here.

## Rulings made while planning

1. **The change applies to every campaign at once.** This is the user's decision. There is no new policy version, protocol name or setting.
   - **Cost:** a job queued before the upgrade may get different memories when it runs.
   - **Rollback:** revert the code. Nothing stored changes, and there is no migration.
2. **Words are weighted by rarity. Plain OR matching is not enough.** With plain OR, common words such as "gate" and "night" compete equally with "hawthorn".
   - **Evidence:** in a 120-turn test with weak semantic matches and 16 places, OR found 8 to 12 of 12 events. Rarity weighting found 12 of 12 in every case.
   - **Speed:** plain OR with `ts_rank_cd` was also the slowest version measured on 2,000 turns.
3. **The score is a share from 0 to 1, and the `* 8` multiplier goes away.** The legacy formulas multiply the old `ts_rank_cd` value by 8 and cap it at 1. Once several words can match, nearly every memory reaches the cap, and keywords stop ranking anything. All three legacy inputs (memories, facts and the fact pool) must move to the new scale together.
4. **A query word that no memory contains still counts in the total.** Otherwise a memory could score 1 by matching the only familiar word in the direction.
5. **Recency stays, once.** Between two equally good matches, the newer one wins. The recall test checks this.
6. **The temporal signal runs only when the player names a turn.** Without a named turn it is anchored to the present, which repeats recency.
7. **The generated profile is not recalibrated.** After the repair, the benchmark's own staleness check passes with the existing profile.
   - That check **fails on `main` today**: `mrr` is recorded as 0.6538 and measures 0.6498. CI does not run it, so nobody was told.
   - A trial recalibration took 7 minutes, passed its gates, and did not improve recall. It also moves weights that the benchmark cannot judge.
8. **The recall test is a new integration file, not new benchmark cases.** The benchmark calls `buildContextPreview`, uses queries of 1 to 4 words and has no overflow facts. It scored the same before and after the repair, so it cannot see these defects.
9. **Lore eligibility does not change.** Only the order does. A world with 24 entries or fewer offers the same entries as today.

## Global Constraints

- **Scope and leakage.** Word counts come only from rows that the request may read: same owner, campaign and world version, at or before the turn cutoff, with no superseded facts. A score must never depend on another campaign or a future turn.
- **No change to** prompts, contracts, the database schema, stored memories, the embedding index, candidate limits or `packages/domain/src/generated/chronicle-retrieval-profile-v2.ts`.
- **Search syntax is no longer interpreted.** `websearch_to_tsquery` gave quotation marks, `or` and a leading minus a special meaning. A direction is prose, so these are now ordinary text. Cast aliases are sent in quotation marks and used to match as a phrase. They now match by word, so a memory with part of an alias gets part of the score.
- **Do not rewrite the SQL helper casually.** Three simpler forms gave the same results and were much slower. See [Review Focus](#review-focus).
- **Staging.** Other sessions have uncommitted files in this checkout. Work in a separate worktree, and stage files by explicit path.

### Tests and CI

- **Unit:** `pnpm vitest run <files>`
- **Integration:** `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`
- **Types:** `pnpm check`. **Docs:** `pnpm --dir docs build`.
- **Benchmark:** `pnpm evaluate:chronicle --implementation <legacy_hybrid or chunked_hybrid> --output tmp/<name>.json`. It uses `TEST_DATABASE_URL` if that is set.
- **The new integration file takes about 25 seconds** on a quiet machine. It needs no entry in `tests/integration/timings.json`.

## Review Focus

1. **The legacy path.** Campaigns without embeddings, and campaigns whose index is not ready, use it. Every recall case with `off` in its name covers it.
2. **Query plans.** These forms return the same rows and look simpler, but each was measured and rejected:

   | Rejected form | Why |
   | --- | --- |
   | Ranking the scores inside the final join, without the `best` CTE | PostgreSQL repeated the ranking once per passage. About 1.9 s at 2,000 turns, against 0.1 s |
   | A correlated subquery for each document's best score, without `lexical_best` | Rescans the score list for every document |
   | One `search_document @@ term` test per query word | 30 s on 8,000 passages, against 2.3 s |

3. **Parameter numbers in the static rank query.** Task 3 drops a bound value when there is no named turn, so the exclusion parameters move from 7 and 8 to 6 and 7. The test `still follows a turn number the player names` covers the other case.
4. **Changed expectations in an existing test.** `fuses exact, semantic, and authorized alias ranks…` pins every ranked row. Tasks 2 and 3 change those rows on purpose. Its leakage assertions must stay exactly as they are.

## File structure

| File | Change | Task |
| --- | --- | --- |
| `tests/integration/chronicle-generation-recall.integration.test.ts` | New. Recall on the path that generation really uses | 1 |
| `packages/database/src/chronicle-lexical-score.ts` | New. `weightedLexicalScoreCtes` | 2 |
| `packages/database/src/chronicle-context-repository.ts` | Keyword scoring, then recency | 2, 3 |
| `packages/database/src/chronicle-historical-fact-pool.ts` | Keyword scoring for facts | 2 |
| `tests/integration/chronicle-chunk-retrieval.integration.test.ts` | Pinned rows, and fresh statistics for the 2,000-turn test | 2, 3 |
| `packages/domain/src/world-fiction-reference.ts` | Order of unnamed lore | 4 |
| `tests/unit/world-fiction-reference.test.ts` | Three lore cases | 4 |
| `docs/architecture/0028-chunked-chronicle-retrieval.md`, `docs/concepts/chronicle-memory.md`, `docs/architecture/story-context-integrity.md` | Describe the new ranking | 5 |

### Applying a patch

Run this from the repository root, with the file name that the task gives:

```bash
git apply --3way docs/superpowers/plans/2026-12-06-chronicle-retrieval-repair/<patch>
```

If `main` has moved and a patch conflicts, make the change by hand from the patch and the task text. Read each patch before you commit it.

---

### Task 1: A recall test that fails today

**Files:** create `tests/integration/chronicle-generation-recall.integration.test.ts`. Patch: `task-1-recall-test.patch`.

**What it does.** It builds an invented 120-turn campaign with 12 events hidden in the first two thirds. Each event has a sentence-length direction that refers back to it, such as "I dig under the hawthorn for the collar I buried." The filler text shares the ordinary words. The test calls `loadPostgresChronicleGenerationCandidates`, which generation uses, and needs no model.

**Decisions**
- An event counts as found if it is among the first 16 candidates.
- Six cases combine a strong, weak or absent semantic match with 0 or 60 overflow facts. Each runs under history coverage (64 places) and the standard protocol (16 places).
- Two cases check that the newer of two equal matches wins. Two check that naming a turn still works.

- [ ] **Step 1: Apply the patch.**
- [ ] **Step 2: Run it and see 7 of 10 cases fail.**

  ```bash
  env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts tests/integration/chronicle-generation-recall.integration.test.ts
  ```

  These three pass: `strong semantic match, 0 overflow facts`, and both `still follows a turn number the player names` cases. If a different set passes, find out why before you go on.
- [ ] **Step 3: Commit together with Task 2,** so that no commit on the branch has a failing suite without its first fix. Task 3 clears the last three failures.

### Task 2: Score keywords by rarity

**Files:** create `packages/database/src/chronicle-lexical-score.ts`. Modify `chronicle-context-repository.ts`, `chronicle-historical-fact-pool.ts` and `chronicle-chunk-retrieval.integration.test.ts`. Patch: `task-2-keyword-scoring.patch`.

**Interface**

```ts
/** Returns CTEs to splice into a WITH clause. The caller's `source` CTE must come first. */
export function weightedLexicalScoreCtes(input: Readonly<{
  source: string;    // CTE with `id` and `document` (a tsvector), already limited to readable rows
  fragments: string; // query that returns `fragment_ordinal` and `fragment`
}>): string;
// lexical_scores(fragment_ordinal, id, score)   one row per matching fragment and document
// lexical_best(id, score)                       each document's best fragment
```

- **A word's weight** is `ln(1 + N / n)`. `N` is the number of rows in `source`, and `n` is the number that contain the word, or 1 if none do.
- **A document's score** is the weight of the query words it contains, divided by the weight of all the query words.

**Where it is used (line numbers at `59ffec93`)**

| Query | Change |
| --- | --- |
| Legacy memory lookup, `loadContextMemories` (573 to 580) | `base` keeps its filters and its name. A new `scored` CTE adds `relevance` |
| Facts without a Story Memory policy (from 646) | A new `eligible` CTE, then the same scoring |
| Fact pool, `HISTORICAL_FACT_POOL_SQL` (lines 20 to 36 of its file) | `facts` filters the rows, and `eligible` adds the score. The four lanes do not change |
| Passage search, `loadFullTextRankFamily` (1566 to 1585) | The `best` CTE picks the top rows, and then joins back for the columns |
| Legacy formulas, `applyContextSemanticRelevance` (966 and 1141) | Remove `* 8` in both |

- [ ] **Step 1: Apply the patch,** and check each row of the table against it.
- [ ] **Step 2: Run the recall test.** Three cases should still fail: `strong … 60 overflow facts`, `weak … 0 overflow facts` and `weak … 60 overflow facts`. Both `off` cases should now pass.
- [ ] **Step 3: Run the tests that must not change.**

  ```bash
  env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts tests/integration/chronicle-chunk-retrieval tests/integration/chronicle-historical-fact-pool tests/integration/history-protected-facts tests/integration/history-coverage-context
  ```

  All should pass. The only edits to existing tests in this patch are three pinned `full_text` row lists and one `ANALYZE`.
- [ ] **Step 4: Know why the `ANALYZE` is there.** `measures bounded v5 PostgreSQL retrieval over 2000 embedded turns` inserts its rows in bulk and then measures. Without fresh statistics, the planner expects one row. The test then took more than its 90-second limit in some runs, **on the old code as well**. This is an existing unreliable test, not an effect of the repair.
- [ ] **Step 5: Run `pnpm check`, then commit** Tasks 1 and 2: `fix(chronicle): score keyword matches by word rarity`

### Task 3: Count recency once

**Files:** modify `chronicle-context-repository.ts` and `chronicle-chunk-retrieval.integration.test.ts`. Patch: `task-3-recency-once.patch`.

**Decisions**

| Signal | Passages (`turn_fiction`) | Summaries and threads | Facts outside the protected block |
| --- | --- | --- | --- |
| Recency | Kept | Kept | Kept |
| Importance | Removed. Stored importance is `0.5 + ordinal / 100`, capped at 1 | Kept. These values do differ by kind | Removed. It is always 0.85, so the order was recency |
| Kind | Removed. All passages have the same kind | Kept | Removed, for the same reason |
| Temporal | Only with a named turn | Only with a named turn | Only with a named turn |

The kind filter is in the SQL, before `LIMIT`. If it ran afterwards, passages could fill the list and push out the summaries and threads.

- [ ] **Step 1: Apply the patch.**
- [ ] **Step 2: Run the recall test.** All 10 cases should pass.
- [ ] **Step 3: Run the chunk retrieval file again.** All should pass. This patch changes the pinned `importance` and `kind` lists, and removes the `temporal` list, because that test names no turn.
- [ ] **Step 4: Commit:** `fix(chronicle): count recency once when ranking memories`

### Task 4: Order unnamed lore by rarity

**Files:** modify `packages/domain/src/world-fiction-reference.ts` (the sort at line 86) and `tests/unit/world-fiction-reference.test.ts`. Patch: `task-4-lore-order.patch`.

**Decisions**
- Entries that the player names come first, as they do today.
- Other entries are ordered by the sum of `ln(N / n)` over the words they share with the scene. A word that appears in every entry adds nothing, so no list of common words is needed.
- Ties use the author's order as a number. Today `/entities/10` comes before `/entities/2`, because the paths are compared as text.

- [ ] **Step 1: Apply only the test part of the patch,** with `--include='tests/*'` added to the `git apply` command.
- [ ] **Step 2: Run it.** Two of the three new cases should fail. The small-world case passes, because eligibility does not change.

  ```bash
  pnpm vitest run tests/unit/world-fiction-reference.test.ts
  ```

- [ ] **Step 3: Apply the rest,** with `--include='packages/*'`, and run the covering tests.

  ```bash
  pnpm vitest run tests/unit/world-fiction-reference.test.ts tests/unit/generation-context-planner.test.ts tests/unit/generation-context-history-coverage-baseline.test.ts
  ```

- [ ] **Step 4: Commit:** `fix(world): rank unnamed lore by the words it shares with the scene`

### Task 5: Verify, document and hand over

**Files:** modify the three documentation pages in the file table.

- [ ] **Step 1: Run the benchmark for both implementations.** The expected results are below. The `chunked_hybrid` command must exit with 0. On `main` it exits with an error about a stale profile.

  | Implementation | Recall at 5, 10 and 20 | MRR | NDCG | Leakage counts |
  | --- | --- | --- | --- | --- |
  | `legacy_hybrid` | 0.643, 0.643, 0.643 | 0.637 | 0.630 | All 0 |
  | `chunked_hybrid` | 0.714, 0.714, 1.000 | 0.654 | 0.762 | All 0 |

- [ ] **Step 2: Compare speed with `main`** on a quiet machine. Run `-t "measures bounded"` on the chunk retrieval file, and read the `TASK4_DB_MEASURE` lines. Add the `ANALYZE` from Task 2 to the `main` copy first, or the comparison is unfair. At 2,000 turns and 32,000 tokens, both took about 100 ms. Stop and look at the query plan if the new code takes more than twice as long as `main`.
- [ ] **Step 3: Run the wider suites.** `pnpm vitest run tests/unit`, `pnpm check`, and the integration files for Chronicle, generation, cast, history and Story Context.
- [ ] **Step 4: Update the documentation.**
  - **ADR 0028:** add a dated section after "Calibrated production profile". Cover the rarity score, recency counted once, the named-turn rule, why the profile was kept, and that the benchmark cannot see these defects. Point to the recall test.
  - **`chronicle-memory.md`, line 31:** say that keyword matches are weighted by how rare the words are in the campaign.
  - **`story-context-integrity.md`, lines 285 and 286:** correct the list of fusion signals.
- [ ] **Step 5: Run `pnpm --dir docs build`, then commit:** `docs: record the Chronicle ranking repair`
- [ ] **Step 6: Ask the user before you push, open the pull request or merge.** In the description, say that all campaigns change at once, and that turns queued during the upgrade may get different memories.
- [ ] **Step 7: After it merges, tell the Phase 8 session.** Phase 8 Tasks 4 and 5 record their fixtures from a `main` that contains this repair.

## Evidence

All results come from an invented campaign on a local PostgreSQL. No real campaign, live model or production data was used. Invented directions share words with the events they refer to, which suits keyword search. Real play will be harder.

**Events found, out of 12, at 120 turns.** The two figures are for history coverage (64 places) and the standard protocol (16 places).

| Semantic match | Overflow facts | Today | After Tasks 2 and 3 |
| --- | --- | --- | --- |
| Strong | 0 | 12 and 12 | 12 and 12 |
| Strong | 60 | **3 and 0** | 12 and 12 |
| Strong | 200 | 7 and 1 | 12 and 12 |
| Weak | 0 | 12 and 3 | 12 and 12 |
| Weak | 60 | **2 and 0** | 12 and 12 |
| Weak | 200 | 3 and 0 | 12 and 12 |
| No embeddings | 0 | 5 and 12 | 12 and 12 |
| No embeddings | 60 | 5 and 12 | 12 and 12 |
| No embeddings | 200 | 3 and 12 | 12 and 12 |

- **Position matters as well.** Candidates are cut to the token budget in rank order. Without embeddings, the standard protocol found all 12 today, but at an average position of 69 to 161. After the repair, the average position is 1 to 3.5 in every row.
- **Both fixes are needed.** With recency counted once but today's keyword matching, a weak match under the standard protocol found only 2 to 4 of 12. With the keyword fix alone, the standard protocol with 60 facts found none.
- **At 1,000 turns with a weak match,** today's code found none in any case. The repair found 12 of 12 under history coverage. Under the standard protocol it found 12 with no facts, 4 with 60 and 5 with 200. See the first item under [Carry forward](#carry-forward).
- **Regression runs on the finished patches:** all 495 unit test files passed. So did `pnpm check`, and 42 integration files that cover Chronicle, generation, cast, history and Story Context. The full integration and browser suites were not run.

## Carry forward

- **Facts can still crowd out passages in very long campaigns under the standard protocol.** Passage lists are capped at 16 per signal, but fact lists are not. Giving facts their own allowance is the likely fix. It changes the balance of the prompt, so it needs its own decision.
- **The benchmark does not protect retrieval quality.** CI does not run it, and it cannot see the defects above. Consider running it on a schedule, and adding generation-path cases.
- **Later work, not part of this plan:** searching lore and facts by meaning, and a minimum similarity score.
- **Phase 8 items P1 to P5** stay in the Phase 8 plan. P1 adds a rule to the entity signal, which this repair does not change.
