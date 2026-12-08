# Character Editor Phase 8 — Point-of-View Selector and Generation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In a Storyteller campaign the player picks which character they control for the next turn. The narration addresses that character as "you", and the prompt, the character context and the illustrations follow them.

**Architecture:**
- One database module decides who a turn belongs to: the default, the allowed choices and the refusal codes. The selector read, submission, claim and commit all call it.
- A job that involves a switch freezes new identities: prompt `story-v20-point-of-view`, context `current-continuity-v10` or `v11`, and base identity `generation-base-v5`. A campaign that never switches keeps producing today's bytes.
- The planner takes its protected character authority from the Point-of-View Character. The Starting Character becomes an ordinary ranked Cast member for that turn.
- Both clients render one shared selector model from `packages/client-core`.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify, Vitest unit and integration suites, Playwright, VitePress docs.

**Spec:** [character editor redesign](../specs/2026-12-02-character-editor-redesign-design.md) §7.6, §7.7 and §9 row 8, with decisions D-R3, D-R5, D-R12, D-R13, D-R15, D-R19, D-R20, D-R22, D-R23, D-R25 and D-R27 to D-R29. [ADR 0049](../../architecture/0049-point-of-view-candidates-and-selection.md) extends [ADR 0046](../../architecture/0046-point-of-view-character-per-turn.md).

**Delivery:** three pull requests, in this order.

| Part | Tasks | Content | Rollback |
| --- | --- | --- | --- |
| **8.0 Retrieval repair** | C1 to C5 | Better memory and lore selection, for every campaign | Revert the code. No stored format changes |
| **8a Server** | 1 to 9, with 5a | Accept, freeze, write and record the chosen character | Rollback boundary |
| **8b Selector** | 10 to 14 | The control in both clients | As 8a |

Merge 8.0 before 8a starts, and 8a before 8b. 8.0 can reach production on its own. 8a and 8b reach it together, because 8a alone gives players no control and adds a rollback boundary.

**Findings behind 8.0 and Task 5a:** the [story memory handoff](../../review/2026-12-06-retrieval-and-sillytavern-handoff.md), R1 to R3 and P1 to P5. Its "Later work" is not part of this phase.

## Rulings made while planning

The user accepted all ten on 2026-12-07. Rulings 8 to 10 came from the story memory findings and the second review, and were accepted after the others. The repair has [its own rulings](#repair-rulings).

1. **The new identities are written only when a switch is involved.** That means the chosen character is not the Starting Character, or an accepted turn at or before the base turn has another character's id.
   - **Why:** a campaign that never switches keeps byte-identical requests, so this phase cannot change its story voice. The second condition covers switching back, when older turns still say "you" about somebody else.
   - **Cost if wrong:** two live paths instead of one. Phase 10 joins them (its Ruling 3).
2. **`pointOfViewCharacterId` is optional in the request.** When it is missing, the server uses its own default: the latest accepted turn's id, then the merge target if eligible, then the Starting Character. Older clients and the opening turn omit it. The selector always sends it.
3. **The selector appears after the first accepted turn.** The opening turn belongs to the Starting Character, which is what "started as" means.
   - **Cost if wrong:** showing it earlier is a one-line change in the shared model.
4. **Replacing the latest turn reuses that turn's recorded id.** The server resolves it and ignores any id the client sends. It checks that the character is still available, the Play Mode and the context. It does not check the eligibility tick, because it repeats a past choice. If the character was merged away, the merge target is used. If the character is unavailable, the request is refused and the message suggests rewinding.
5. **Older turns need attribution.** After a switch, "you" means different people in different turns. A short protected `pointOfViewHistory` block lists who was "you" in which turn range. The v20 wording tells the model to write summaries and facts with names.
   - **Why:** recent turns, the ledger and retrieved excerpts keep their original text and carry turn numbers, so a range list is enough to read them. The text that has no turn number is covered by Ruling 9.
   - **Cost if wrong:** about 20 tokens for each run of turns.
6. **The specific check runs before the generic staleness check, at claim and at commit.** Any cast change makes the frozen identity stale, so the generic check would otherwise hide `pov_character_unavailable` behind `stale_campaign`.
   - Cast edits are already refused with `cast_generation_active` while a generation is unfinished, including `recoverable`. This check is therefore a second line of defence, which the spec requires. Players normally see the refused edit.
7. **If context is turned off after a switch, the next turn falls back to the Starting Character under today's prompt.** That prompt has no history block, so older "you" text stays ambiguous. The notice says the point of view changed. This follows D-R27.
8. **A turn can be found by the character who led it, even if its text never names them.** Alden hides a key in a turn that says only "I" and "you". After a switch to Mara, "I ask Alden where he hid the key" must find that turn. Retrieval matches the recorded id, but only when the turn also shares a word with the direction, and only when the past leaders and the chosen character are more than one person.
   - **Why the shared word:** a character may have led hundreds of turns. Without it, the entity signal would fill with arbitrary ones.
   - **Why at query time:** a leader written into `entity_ids` would be removed by `refreshCastChronicleMetadata`, which recomputes those ids from the text. Recorded ids also follow merges.
   - **Cost if wrong:** a led turn that shares no word with the direction is found only by semantic search, as today.
9. **Text without a turn number names its "you".** `pointOfViewHistory` carries `latestTurnCharacter`, the leader of the base turn, for `currentScene` and `currentContinuity`. The contract also explains "I" in directions, and that `ordinal` is a turn number.
   - **Facts without a turn number are left out of this rule.** Without history coverage, `currentContinuity.canonicalFacts` holds facts from the whole campaign. "You are allergic to silver" may be about an earlier leader. The contract says that such a "you" has no known owner.
   - **Known limit:** the summary may still hold older text about an earlier leader. Old summaries are not rewritten.
10. **Suggested choices belong to the character who led the turn.** While the selector shows somebody else, both Story pages hide the latest turn's choices and its custom suggestion, and clear a selected choice. They return when the player switches back. Typed text stays.
   - **Why:** "Pry open the chest" was written for Alden in the vault, not for Mara in the tavern.
   - **Cost if wrong:** showing them again is one condition in the shared model.

## Global Constraints

- **Identifiers, all defined since Phase 2:** `story-v20-point-of-view`, `current-continuity-v10` (cast), `current-continuity-v11` (cast and history coverage), `generation-base-v5`.
- **Frozen jobs replay unchanged.** Every protocol up to v19 and every base identity up to V4 keeps its exact prompt bytes, catalog, ranking and fingerprints. For retrieved memories and lore, this promise starts from the release that contains Part 8.0, which changes their selection for every job once.
- **Error codes:** `pov_not_in_cast`, `pov_not_eligible`, `pov_character_unavailable`, `pov_game_mode`, `pov_context_unavailable`. All are HTTP 422 at submission.
- **Order of checks:** in cast, then not removed or merged away, then eligible, then Play Mode, then context. The Starting Character's id passes all of them in any campaign.
- **Recorded ids are never rewritten.** Merge, Undo merge, rewind and branch leave `turns.pov_character_id` alone. Readers resolve a merged id for display.
- **The null fill keeps the Starting Character's id.** The commit fills older turns that have no id. After this phase the new turn and the fill use two different ids.
- **D16:** no stats, triggers, trackers, assessments or mechanics reach a Storyteller prompt, including from a chosen character's world profile.
- **Scope:** owner, campaign, world version, character version and turn. Every new query filters by owner and campaign.
- **Copy:** selector label `Point of view`; placeholder `What does {name} do?`; switch line `Point of view changes to {name}.`; thin notice `Only a name so far. The narrator will invent the rest.`
- **No migration is expected.** If one is needed, take the next free number when the task starts (`0145` on 2026-12-06).
- **Rollback boundary.** 8a is the first writer of v20, v10, v11, V5 and a non-null `context_options.pointOfView.characterId`. Roll back only to a build with the Phase 2 readers. That build holds such jobs and never runs them. No rolling deploys.

### Tests and CI

All six phases of the test redesign are on `main` since PR 249 (2026-12-07).

- **CI** runs unit tests and types in one job, integration tests in four shards, browser tests in four shards, and packaging in its own job. `ci-passed` is the required check. A browser test that needed its one retry is listed in the job summary. Screenshots are taken only with `E2E_EVIDENCE=1`, through `captureEvidence` in `tests/e2e/helpers/evidence.ts`.
- **The jobs are in** `.github/workflows/test-suite.yml`. A nightly run with `TEST_SCOPE=full` adds the `@nightly` cases and the `story-only-*` browser suites. `tests/unit/test-suite-policy.test.ts` fails a test outside the known folders, a `task-` file name, a direct `.screenshot(` call, and a unit test that reads application source without a listed reason.

- **Playwright runs in CI, but `pnpm test` leaves it out.** Run the named browser files locally before each push.
- **Test each rule at the lowest layer that can prove it.** Most of this phase is domain, planner and repository behaviour. The browser tests prove only that the control sends the right id and shows the right state.
- **New files, not longer ones.** Shards balance by whole integration file. The new integration tests go into two focused files. `generation.integration.test.ts` and `campaign-cast.e2e.test.ts` stay as they are. A new integration file needs no entry in `tests/integration/timings.json`.
- **Playwright is fully parallel.** Every browser test makes its own campaign state and uses the configured server ports. No `beforeAll` state, no order between tests.
- **Phone width** gets a test only where the layout can break: the selector beside the composer. The logic runs once, at desktop width, in each client.
- **Pictures go through `captureEvidence`.** Never rely on a capture to let the page settle. A phone-width test that checks layout stays in the pull request tier, so this phase needs no `phoneNightly` case.
- **These stay in the pull request tier:** campaign isolation, refused submissions, the commit race, older-job replay, archive round trips and independent illustration failure.
- **No assertions on source text,** and no `task-` file names.
- **Commands:**
  - Unit: `pnpm vitest run <files>`.
  - Integration: `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`.
  - Browser: `pnpm exec playwright test <names>`. Playwright starts its own Vite servers, so no build is needed. Build both clients with `pnpm build:web:legacy` and `pnpm build:web:next` before integration tests that serve them.
  - `story-only-campaigns` and `story-only-new-ui` are ignored by the normal Playwright config and run only in the nightly CI run. They need `playwright.story-only-runtime.config.ts` with `IQ_UI_RUNTIME_BASE_URL` and `IQ_UI_TEST_CAMPAIGN_ID` from a disposable server. `pnpm test:e2e:story-only` starts that server for you. Those suites play both Story pages for real, so run them before the 8a and 8b pull requests.
  - To repeat a failing CI shard: `pnpm test:integration --shard=2/4` or `pnpm test:e2e --shard=2/4`.
  - Types: `pnpm check`. Docs: `pnpm --dir docs build`.

## Review Focus

Each line has its test in the task named.

1. **The player switches once, and older turns change owner.** The commit must not write the chosen id into earlier turns that had none (Task 6).
2. **The player switches to Mara and back.** The Starting Character is "you" again, Mara is in the third person, and the turns Mara led are still attributed to Mara (Tasks 3 and 5).
3. **The player tries to untick, remove or merge the character while the story is being written.** The edit is refused. If the cast changes by any other route, the turn fails with the specific reason and the typed direction survives (Tasks 6 and 10).
4. **A campaign that never switches.** Its request, prompt and stored job are byte-identical to the previous release (Tasks 3 and 5).
5. **The chosen character has world stats.** None of them may reach the prompt (Task 5).
6. **The player replaces the latest turn after changing the selector.** The replacement keeps the turn's character (Task 4).
7. **An illustration is requested for an old turn after a switch.** It shows that turn's character, not the current one (Task 7).
8. **The player asks about something another character did as "you".** The turn is found (Task 5a), and the model is told whose action it was (Tasks 1 and 5).
9. **The first turn after a switch.** The latest scene still says "you" about the previous character, and the request names them (Task 5).

## File structure

| File | Responsibility |
| --- | --- |
| Create `packages/contracts/src/point-of-view.ts` | Error codes, the selector response and the history block schema. |
| Create `packages/database/src/point-of-view-repository.ts` | Default, checks, history runs and the selector read. The only place these rules live. |
| Create `packages/domain/src/point-of-view-authority.ts` | Pure projection from a cast profile to character authority and to a visual reference. |
| Modify `packages/contracts/src/story-prompt.ts` | v20 contract text; shared protocol helpers. |
| Modify `packages/database/src/generation-authority.ts` | V5 capture and fingerprint. |
| Modify `packages/database/src/generation-repository.ts` | Freeze the choice for append and replacement. |
| Modify `packages/database/src/generation-execution-repository.ts` | Run v20 jobs; check and write the chosen id. |
| Modify `packages/database/src/chronicle-generation-context.ts` and `services/runtime/src/generation-context-planner.ts` | Authority swap, history block, switch line. |
| Modify `packages/domain/src/{campaign-cast-context,entity-references}.ts` | Rank and reference the Starting Character when it is not the viewpoint. |
| Modify `packages/database/src/chronicle-context-repository.ts` | Find the turns a character led. Part 8.0 changes this file first. |
| Create `packages/client-core/src/characters/point-of-view-selector.ts` | Shared selector model for both clients. |
| Create `apps/web/src/point-of-view-selector.ts` | Legacy Story control. |
| Create `apps/web-next/src/story-point-of-view.ts` | web-next control. Keeps new logic out of `story-player-page.ts`. |
| Create `tests/integration/generation-point-of-view.integration.test.ts` | Submission, freeze, claim, commit and race. |
| Create `tests/integration/point-of-view-retrieval.integration.test.ts` | Retrieval by leader, on the generation path. |
| Create `tests/integration/point-of-view-read.integration.test.ts` | Selector read, merge display, rewind and branch. |
| Create `tests/e2e/point-of-view-selector.e2e.test.ts`, `tests/e2e/web-next-point-of-view-selector.e2e.test.ts` | One file per client. |

---

## Part 8.0: Chronicle retrieval repair

This part holds everything from the standalone [repair plan](2026-12-06-chronicle-retrieval-repair.md). Work from this copy. Its tasks are C1 to C5, so that they do not clash with Tasks 1 to 14. It is one pull request from `main`, merged before 8a starts.

**Why first:** Phase 8 is judged by whether the story stays consistent after a switch. Faulty retrieval would hide the cause of a mistake. Merging the repair first also means that the fixtures from `main` are recorded once.

**Goal of this part:** When a player refers to something that happened long ago, the narrator receives that passage. Today it is often missing. In the recall test below, 7 of 10 cases fail on `main`, and none fail after the repair.

**Architecture:**
- **Keywords.** One new SQL helper scores text by the rarity of the words it shares with the direction. Passage search, the legacy lookup and both fact queries all use it.
- **Recency.** Rank fusion counts recency once. The copies of it in the importance, kind and temporal signals are removed.
- **Lore.** World entries that the player does not name are ordered by the same rarity idea instead of by their place in the file.

**Findings:** R1 to R3 in the [story memory handoff](../../review/2026-12-06-retrieval-and-sillytavern-handoff.md#separate-pull-request-retrieval-repair).

**The code is already written and tested.** Each code task has a patch in `docs/superpowers/plans/2026-12-06-chronicle-retrieval-repair/`. The patches were made against `59ffec93`, in a scratch copy of the repository. Nothing has been applied here. On 2026-12-07 all four also applied cleanly, in order, to `main` at `20944ce6` and to the unmerged test stack (see [Tests and CI](#tests-and-ci)). Only the application was checked there. The tests were not run again. Step 6 of Task C2 is new and has no patch.

**Carried out on 2026-12-07** on the branch `fix/chronicle-retrieval-repair`, from `main` at `20944ce6`. Differences from the text below:

- After Task C2 alone, `still follows a turn number the player names: standard` failed in one run out of seven, because equal scores are ordered by random ids. With Task C3 it passed every time.
- Task C2 Step 6 was committed after Task C3. Each alias extends the part of the direction that names the character, because a long direction is sent in parts. Its test uses 120 turns. With 20 aliases and a long direction at 2,000 turns, a lookup takes about 240 ms, against 130 ms before that step and 420 ms on `main`.
- One more existing test changed: `story-continuity-remediation` expected 1 selected memory and now gets 3. The other two are the turn that recorded the fact and the summary, which share words with the direction.

**Get the patches into the worktree.** The plans and patches were not committed when this was written. Commit them first, as the first commit of this branch, or give `git apply` their absolute path in the main checkout.

### Repair rulings

Ruling 1 and the order before 8a are the user's decisions (2026-12-06). The others come from the repair plan, which the user asked to merge into this one on 2026-12-07.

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

### Repair constraints

- **Scope and leakage.** Word counts come only from rows that the request may read: same owner, campaign and world version, at or before the turn cutoff, with no superseded facts. A score must never depend on another campaign or a future turn.
- **No change to** prompts, contracts, the database schema, stored memories, the embedding index, candidate limits or `packages/domain/src/generated/chronicle-retrieval-profile-v2.ts`.
- **Search syntax is no longer interpreted.** `websearch_to_tsquery` gave quotation marks, `or` and a leading minus a special meaning. A direction is prose, so these are now ordinary text. Cast aliases are sent in quotation marks and used to match as a phrase. They now match by word, so a memory with part of an alias gets part of the score. Task C2 Step 6 changes how they are sent.
- **Do not rewrite the SQL helper casually.** Three simpler forms gave the same results and were much slower. See [Repair review focus](#repair-review-focus).
- **Staging.** Other sessions have uncommitted files in this checkout. Work in a separate worktree, and stage files by explicit path.

### Repair tests

The unit, integration, type and docs commands are the ones under [Tests and CI](#tests-and-ci).

- **Benchmark:** `pnpm evaluate:chronicle --implementation <legacy_hybrid or chunked_hybrid> --output tmp/<name>.json`. It uses `TEST_DATABASE_URL` if that is set.
- **The new integration file takes about 25 seconds** on a quiet machine. It needs no entry in `tests/integration/timings.json`.
- **It stays in the pull request tier.** It protects Chronicle retrieval, and no smaller test covers the same behaviour.
- **The 2,000-turn speed case becomes nightly** when test redesign phase 3 reaches `main`. Run it with `TEST_SCOPE=full` then, or Vitest skips it without saying so.

### Repair review focus

1. **The legacy path.** Campaigns without embeddings, and campaigns whose index is not ready, use it. Every recall case with `off` in its name covers it.
2. **Query plans.** These forms return the same rows and look simpler, but each was measured and rejected:

   | Rejected form | Why |
   | --- | --- |
   | Ranking the scores inside the final join, without the `best` CTE | PostgreSQL repeated the ranking once per passage. About 1.9 s at 2,000 turns, against 0.1 s |
   | A correlated subquery for each document's best score, without `lexical_best` | Rescans the score list for every document |
   | One `search_document @@ term` test per query word | 30 s on 8,000 passages, against 2.3 s |

3. **Parameter numbers in the static rank query.** Task C3 drops a bound value when there is no named turn, so the exclusion parameters move from 7 and 8 to 6 and 7. The test `still follows a turn number the player names` covers the other case.
4. **Changed expectations in an existing test.** `fuses exact, semantic, and authorized alias ranks…` pins every ranked row. Tasks C2 and C3 change those rows on purpose. Its leakage assertions must stay exactly as they are.

### Repair file structure

| File | Change | Task |
| --- | --- | --- |
| `tests/integration/chronicle-generation-recall.integration.test.ts` | New. Recall on the path that generation really uses | C1 |
| `packages/database/src/chronicle-lexical-score.ts` | New. `weightedLexicalScoreCtes` | C2 |
| `packages/database/src/chronicle-context-repository.ts` | Keyword scoring, then recency | C2, C3 |
| `packages/database/src/chronicle-historical-fact-pool.ts` | Keyword scoring for facts | C2 |
| `tests/integration/chronicle-chunk-retrieval.integration.test.ts` | Pinned rows, and fresh statistics for the 2,000-turn test | C2, C3 |
| `packages/domain/src/world-fiction-reference.ts` | Order of unnamed lore | C4 |
| `tests/unit/world-fiction-reference.test.ts` | Three lore cases | C4 |
| `docs/architecture/0028-chunked-chronicle-retrieval.md`, `docs/concepts/chronicle-memory.md`, `docs/architecture/story-context-integrity.md` | Describe the new ranking | C5 |

#### Applying a patch

Run this from the repository root, with the file name that the task gives, in task order:

```bash
git apply --3way docs/superpowers/plans/2026-12-06-chronicle-retrieval-repair/<patch>
```

If `main` has moved and a patch conflicts, make the change by hand from the patch and the task text. Read each patch before you commit it.


### Task C1: A recall test that fails today

**Files:** create `tests/integration/chronicle-generation-recall.integration.test.ts`. Patch: `task-1-recall-test.patch`.

**What it does.** It builds an invented 120-turn campaign with 12 events hidden in the first two thirds. Each event has a sentence-length direction that refers back to it, such as "I dig under the hawthorn for the collar I buried." The filler text shares the ordinary words. The test calls `loadPostgresChronicleGenerationCandidates`, which generation uses, and needs no model.

**Decisions**
- An event counts as found if it is among the first 16 candidates.
- Six cases combine a strong, weak or absent semantic match with 0 or 60 overflow facts. Each runs under history coverage (64 places) and the standard protocol (16 places).
- Two cases check that the newer of two equal matches wins. Two check that naming a turn still works.

- [x] **Step 1: Apply the patch.**
- [x] **Step 2: Run it and see 7 of 10 cases fail.**

  ```bash
  env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts tests/integration/chronicle-generation-recall.integration.test.ts
  ```

  These three pass: `strong semantic match, 0 overflow facts`, and both `still follows a turn number the player names` cases. If a different set passes, find out why before you go on.
- [x] **Step 3: Commit together with Task C2,** so that no commit on the branch has a failing suite without its first fix. Task C3 clears the last three failures.

### Task C2: Score keywords by rarity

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

- [x] **Step 1: Apply the patch,** and check each row of the table against it.
- [x] **Step 2: Run the recall test.** Three cases should still fail: `strong … 60 overflow facts`, `weak … 0 overflow facts` and `weak … 60 overflow facts`. Both `off` cases should now pass.
- [x] **Step 3: Run the tests that must not change.**

  ```bash
  env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts tests/integration/chronicle-chunk-retrieval tests/integration/chronicle-historical-fact-pool tests/integration/history-protected-facts tests/integration/history-coverage-context
  ```

  All should pass. The only edits to existing tests in this patch are three pinned `full_text` row lists and one `ANALYZE`.
- [x] **Step 4: Know why the `ANALYZE` is there.** `measures bounded v5 PostgreSQL retrieval over 2000 embedded turns` inserts its rows in bulk and then measures. Without fresh statistics, the planner expects one row. The test then took more than its 90-second limit in some runs, **on the old code as well**. This is an existing unreliable test, not an effect of the repair.
- [x] **Step 5: Run `pnpm check`, then commit** Tasks C1 and C2: `fix(chronicle): score keyword matches by word rarity`
- [x] **Step 6: Stop names from outranking everything.** The second review found this, and no patch covers it.
  - **Problem:** `loadContextMemories` sends each alias of a named character as its own fragment, and a memory's score is its best fragment. A one-word alias therefore gives every memory that contains "Alden" a score of 1. The turn that matches "silver" and "key" scores lower. The recall test has no cast snapshot, so it never reaches this code.
  - **Failing test first:** add a recall case with a cast snapshot, 150 turns that name Alden, and the direction "I ask Alden where he hid the silver key." The right turn says "You slide the silver key under the stone." Run it on the legacy path, because passage search does not use these fragments.
  - **Fix:** make each alias fragment the direction followed by the alias, in place of the alias alone. A memory with only the name then gets only part of the score. Keep the limit of 24 aliases.
  - **Check:** all recall cases, the files from Step 3 and the 2,000-turn speed. These fragments are longer. If the new case still fails or the query takes more than twice as long, stop and tell the user. The fix has not been tried.
  - **Commit:** `fix(chronicle): keep a character's name from outranking the direction`

### Task C3: Count recency once

**Files:** modify `chronicle-context-repository.ts` and `chronicle-chunk-retrieval.integration.test.ts`. Patch: `task-3-recency-once.patch`.

**Decisions**

| Signal | Passages (`turn_fiction`) | Summaries and threads | Facts outside the protected block |
| --- | --- | --- | --- |
| Recency | Kept | Kept | Kept |
| Importance | Removed. Stored importance is `0.5 + ordinal / 100`, capped at 1 | Kept. These values do differ by kind | Removed. It is always 0.85, so the order was recency |
| Kind | Removed. All passages have the same kind | Kept | Removed, for the same reason |
| Temporal | Only with a named turn | Only with a named turn | Only with a named turn |

The kind filter is in the SQL, before `LIMIT`. If it ran afterwards, passages could fill the list and push out the summaries and threads.

- [x] **Step 1: Apply the patch.**
- [x] **Step 2: Run the recall test.** All 10 cases should pass.
- [x] **Step 3: Run the chunk retrieval file again.** All should pass. This patch changes the pinned `importance` and `kind` lists, and removes the `temporal` list, because that test names no turn.
- [x] **Step 4: Commit:** `fix(chronicle): count recency once when ranking memories`

### Task C4: Order unnamed lore by rarity

**Files:** modify `packages/domain/src/world-fiction-reference.ts` (the sort at line 86) and `tests/unit/world-fiction-reference.test.ts`. Patch: `task-4-lore-order.patch`.

**Decisions**
- Entries that the player names come first, as they do today.
- Other entries are ordered by the sum of `ln(N / n)` over the words they share with the scene. A word that appears in every entry adds nothing, so no list of common words is needed.
- Ties use the author's order as a number. Today `/entities/10` comes before `/entities/2`, because the paths are compared as text.

- [x] **Step 1: Apply only the test part of the patch,** with `--include='tests/*'` added to the `git apply` command.
- [x] **Step 2: Run it.** Two of the three new cases should fail. The small-world case passes, because eligibility does not change.

  ```bash
  pnpm vitest run tests/unit/world-fiction-reference.test.ts
  ```

- [x] **Step 3: Apply the rest,** with `--include='packages/*'`, and run the covering tests.

  ```bash
  pnpm vitest run tests/unit/world-fiction-reference.test.ts tests/unit/generation-context-planner.test.ts tests/unit/generation-context-history-coverage-baseline.test.ts
  ```

- [x] **Step 4: Commit:** `fix(world): rank unnamed lore by the words it shares with the scene`

### Task C5: Verify, document and hand over

**Files:** modify the three documentation pages in the file table.

- [x] **Step 1: Run the benchmark for both implementations.** The expected results are below. The `chunked_hybrid` command must exit with 0. On `main` it exits with an error about a stale profile.

  | Implementation | Recall at 5, 10 and 20 | MRR | NDCG | Leakage counts |
  | --- | --- | --- | --- | --- |
  | `legacy_hybrid` | 0.643, 0.643, 0.643 | 0.637 | 0.630 | All 0 |
  | `chunked_hybrid` | 0.714, 0.714, 1.000 | 0.654 | 0.762 | All 0 |

- [x] **Step 2: Compare speed with `main`** on a quiet machine. Run `-t "measures bounded"` on the chunk retrieval file, and read the `TASK4_DB_MEASURE` lines. Set `TEST_SCOPE=full` if `tests/helpers/test-scope.ts` exists, or the 2,000-turn case does not run. Add the `ANALYZE` from Task C2 to the `main` copy first, or the comparison is unfair. At 2,000 turns and 32,000 tokens, both took about 100 ms. Stop and look at the query plan if the new code takes more than twice as long as `main`.
- [x] **Step 3: Run the wider suites.** `pnpm vitest run tests/unit`, `pnpm check`, and the integration files for Chronicle, generation, cast, history and Story Context.
- [x] **Step 4: Update the documentation.**
  - **ADR 0028:** add a dated section after "Calibrated production profile". Cover the rarity score, recency counted once, the named-turn rule, why the profile was kept, and that the benchmark cannot see these defects. Point to the recall test.
  - **`chronicle-memory.md`, line 31:** say that keyword matches are weighted by how rare the words are in the campaign.
  - **`story-context-integrity.md`, lines 285 and 286:** correct the list of fusion signals.
- [x] **Step 5: Run `pnpm --dir docs build`, then commit:** `docs: record the Chronicle ranking repair`
- [ ] **Step 6: Ask the user before you push, open the pull request or merge.** In the description, say that all campaigns change at once, and that turns queued during the upgrade may get different memories.
- [ ] **Step 7: After it merges, start 8a from that `main`.** Tasks 1, 4 and 5 record their fixtures from it.

### Repair evidence

All results come from an invented campaign on a local PostgreSQL. No real campaign, live model or production data was used. Invented directions share words with the events they refer to, which suits keyword search. Real play will be harder.

**Events found, out of 12, at 120 turns.** The two figures are for history coverage (64 places) and the standard protocol (16 places).

| Semantic match | Overflow facts | Today | After Tasks C2 and C3 |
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
- **At 1,000 turns with a weak match,** today's code found none in any case. The repair found 12 of 12 under history coverage. Under the standard protocol it found 12 with no facts, 4 with 60 and 5 with 200. See the first item under [Repair carry forward](#repair-carry-forward).
- **Regression runs on the finished patches:** all 495 unit test files passed. So did `pnpm check`, and 42 integration files that cover Chronicle, generation, cast, history and Story Context. The full integration and browser suites were not run.

### Repair carry forward

- **Facts can still crowd out passages in very long campaigns under the standard protocol.** Passage lists are capped at 16 per signal, but fact lists are not. Giving facts their own allowance is the likely fix. It changes the balance of the prompt, so it needs its own decision.
- **The benchmark does not protect retrieval quality.** CI does not run it, and it cannot see the defects above. Consider running it on a schedule, and adding generation-path cases.
- **Later work, not part of this plan:** searching lore and facts by meaning, and a minimum similarity score.
- **After a switch, retrieval needs one more rule,** for turns whose text never names the character who led them. That is Task 5a, not part of the repair.

---

## Part 8a: server

Start from a `main` that contains Part 8.0. Record every "from `main`" fixture there.

### Task 1: Contracts and shared protocol helpers

**Files:**
- Create: `packages/contracts/src/point-of-view.ts`
- Modify: `packages/contracts/src/{generation,story-prompt,index}.ts`, `packages/application/src/generation/errors.ts`, `services/api/src/generation-application-adapter.ts`
- Modify (replace direct v8/v9/v19 comparisons): `packages/domain/src/campaign-cast-context.ts`, `packages/database/src/campaign-cast-repository.ts`, `packages/database/src/prompt-repository.ts`, `services/runtime/src/campaign-cast-context-preview.ts`, `services/runtime/src/generation-api-composition.ts`, `services/runtime/src/story-continuity-review-adapter.ts`
- Test: `tests/unit/generation-point-of-view-readers.test.ts`, `tests/unit/campaign-cast-generation-protocol.test.ts`, `tests/unit/generation-application-adapter.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // point-of-view.ts
  export const pointOfViewErrorCodeSchema = z.enum(["pov_not_in_cast","pov_not_eligible","pov_character_unavailable","pov_game_mode","pov_context_unavailable"]);
  export const pointOfViewHistorySchema = z.object({ version: z.literal("point-of-view-history-v1"),
    latestTurnCharacter: z.string().min(1).max(200), // who led the base turn (Ruling 9)
    runs: z.array(z.object({ name: z.string().min(1).max(200), fromTurn: z.number().int().min(1), toTurn: z.number().int().min(1) }).strict()).max(24),
    earlier: z.object({ toTurn: z.number().int().min(1), names: z.array(z.string().min(1).max(200)).max(20) }).strict().nullable() }).strict();
  // story-prompt.ts
  export function usesYieldingStateEdits(contextProtocol: string | undefined): boolean;   // v8, v9, v10, v11
  export function isPointOfViewStoryProtocol(promptProtocol: string | undefined): boolean; // v20
  export function isPointOfViewContextProtocol(contextProtocol: string | undefined): boolean; // v10, v11
  export function castStoryMemoryProtocolVersion(promptProtocol: string): "v1" | "v2" | "v3" | "v4"; // v20 is "v4"
  ```
- `generationRequestSchema` gains `pointOfViewCharacterId: z.uuid().optional()`. `generationRetryLatestRequestSchema` inherits it. The server ignores it there (Ruling 4).

**The v20 mandatory contract** is the v19 contract, then these rules:

> The Point-of-View Character is the person in `selectedCharacterAuthority`. Second person ("you") addresses only them. Write every other character in the third person, including the character the campaign started with. `pointOfViewHistory` lists who led which turns. When it is present, "you" in a turn's narration, and "I", "me" or "my" in that turn's player direction, mean the character who led that turn. Words inside quoted dialogue belong to the speaker. The turn number is `turnNumber` in recent turns, facts and the ledger, and `ordinal` in `chronicle` records. `currentScene` and `currentContinuity` have no turn number: in them, "you" means `latestTurnCharacter`. The exception is `canonicalFacts` inside `currentContinuity`: a "you" there may be any earlier leader, so do not assume who it is. Never carry one character's memories, knowledge, injuries or possessions over to another. Write `continuity_summary`, `canonical_facts`, `open_threads` and `scratchpad` with character names, never "you". When a line says the point of view changes, move the scene to that character, starting from their last known situation, and do not explain the change.

- [x] **Step 1: Write the failing tests**
  - `accepts an optional point of view id and keeps the request hash without one`: parse the same body with and without the field. The hash of the body without it equals a literal hash recorded from `main`.
  - `v10 and v11 use yielding state edits; v6 and v7 do not`.
  - `the v20 contract contains the v19 contract, the second-person rule, the first-person rule, the turn-number fields, the undated blocks and the exception for undated facts`.
  - `every context protocol newer than v7 goes through usesYieldingStateEdits`: a table over all exported protocol constants. `castContextNotice` for v10 equals the v8 text, and for v11 the v9 text.
  - `maps each point of view code to 422 with that code`.
- [x] **Step 2: Run them.** `pnpm vitest run tests/unit/generation-point-of-view-readers.test.ts tests/unit/campaign-cast-generation-protocol.test.ts tests/unit/generation-application-adapter.test.ts`. Expect failures for the missing exports.
- [x] **Step 3: Implement.** Search for `CAST_V3_STORY_MEMORY`, `HISTORY_V3_STORY_MEMORY` and `CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION`. Replace every comparison with a helper. Leave constants used as values alone.
- [x] **Step 4: Run the tests and `pnpm check`.**
- [x] **Step 5: Commit.** `feat(contracts): add point-of-view request field, codes and v20 contract`

### Task 2: Who a turn belongs to

**Files:**
- Create: `packages/database/src/point-of-view-repository.ts`
- Test: `tests/integration/point-of-view-read.integration.test.ts`

**Interfaces:**
- Consumes: `castPointOfViewEligible` (`campaign-cast.ts`), `ensureStartingCharacterCastRow`, `readCastSnapshotWithClient`, `resolveCharacterTracking`.
- Produces:
  ```ts
  export type PointOfViewCheck = "submission" | "replacement" | "commit";
  export type PointOfViewDefault = { characterId: string; startingCharacterId: string; recordedCharacterId: string | null;
    fallback: null | { reason: "merged" | "unavailable" | "not_eligible" | "context_off"; previousName: string } };
  /** Caller holds the campaign lock. `throughTurn` is the base turn. */
  export function resolvePointOfViewDefault(client, scope, input: { throughTurn: number; contextAvailable: boolean }): Promise<PointOfViewDefault>;
  /** Returns the usable id, following a merge. Throws PointOfViewError(code). */
  export function assertPointOfViewCharacter(client, scope, input: { characterId: string; check: PointOfViewCheck; playMode: "game" | "story_only"; contextAvailable: boolean }): Promise<{ characterId: string; isStartingCharacter: boolean }>;
  /** Contiguous runs of the recorded id through a turn, named as the cast names them now. */
  export function readPointOfViewHistory(client, scope, throughTurn: number): Promise<PointOfViewHistory>;
  export function hasSwitchedPointOfView(client, scope, throughTurn: number): Promise<boolean>;
  /** Accepted turns through `throughTurn` led by these Cast members, with merged ids followed and null read as the Starting Character. */
  export function readLedTurnIds(client, scope, input: { characterIds: readonly string[]; throughTurn: number }): Promise<string[]>;
  ```

**Decisions:**
- A null recorded id counts as the Starting Character (ADR 0046).
- `submission` follows no merge. A merged-away id is `pov_character_unavailable`, because the selector would not have offered it. `replacement` and the default follow the merge chain with the existing cycle guard.
- `commit` checks in cast, available, eligible (append jobs only) and Play Mode. It does not check the context, which the job froze.
- The history keeps the 24 latest runs. Older runs collapse into `earlier`, with their distinct names.
- **Boundaries for a replacement of turn N.** Availability and merges are judged on the cast as it is now. The profile, situation and captured cast come from the base turn N-1, as today. The resolved character must also exist in the N-1 projection. If it does not (for example, the merge target first appeared in turn N), refuse with `pov_character_unavailable`. The check returns the resolved id, and every later step uses that id.
- `latestTurnCharacter` is the resolved leader of `throughTurn`. It is also the last run's name.
- `readLedTurnIds` filters by owner and campaign, and never returns a turn after `throughTurn`.
- Names go through `projectCastFictionText`. An empty result becomes `Unnamed character`.

- [x] **Step 1: Write the failing integration tests** with a small campaign fixture in the same file: `defaults to the latest accepted turn's character`; `a null id is the Starting Character`; `follows a merge when the target is eligible, otherwise the Starting Character`; `an unticked character falls back and reports the name`; `refuses another campaign's character id and another owner's`; `refuses removed, merged, unticked, Game mode and missing context with their codes`; `the Starting Character passes every check, in Game mode and without context`; `a dead or departed candidate is accepted`; `a replacement after a merge made at turn N uses the target's profile at N-1`; `a replacement whose merge target first appeared in turn N is refused`; `history runs survive a merge and Undo merge and end at the rewound turn`; `a branch keeps its runs`; `led turns follow a merge, read null as the Starting Character, and stop at the cutoff`; `led turns of another campaign or owner are never returned`.
- [x] **Step 2: Run and confirm they fail.**
- [x] **Step 3: Implement.** One ordered query over `turns(turn_number, pov_character_id)`, folded in memory. One cast snapshot per call.
- [x] **Step 4: Run the file, then `pnpm check`.**
- [x] **Step 5: Commit.** `feat(database): decide and check the point-of-view character in one place`

**As built:** `assertPointOfViewCharacter` takes two more inputs than planned. `baseTurnNumber` is for a replacement, where the character must exist at the turn before the one replaced. `skipEligibility` is for a replacement's check at commit.

### Task 3: Freeze the new identities

**Files:**
- Modify: `packages/application/src/memory/generation-context.ts`, `packages/database/src/generation-authority.ts`, `packages/database/src/story-memory-policy-repository.ts`, `packages/database/src/prompt-repository.ts`
- Create: `packages/domain/src/point-of-view-authority.ts`
- Test: `tests/unit/generation-authority.test.ts`, `tests/unit/generation-context-contracts.test.ts`, `tests/unit/point-of-view-authority.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Fiction-only authority for a Cast member who is not the Starting Character. */
  export function castCharacterAuthority(person: CastCharacter): GenerationCharacterAuthority; // source: "cast_profile"
  export function castVisualReference(person: CastCharacter, limit: number): string;
  export function pointOfViewProfileFingerprint(authority: GenerationCharacterAuthority): string;
  // the policy resolver takes one more input
  resolveStoryMemoryPolicySnapshot(client, { ...scope, pointOfViewSwitched?: boolean }, config)
  ```
- `generationCharacterAuthoritySchema.source` gains `cast_profile`. `resolveGenerationAuthoritySnapshot` gains `pointOfViewCharacterId`, required for V5.

**Decisions:**
- With `pointOfViewSwitched`, a policy that would be v8 or v9 with v19 becomes v10 or v11 with v20. Any other policy stays as it is. The submission check has already refused a switch in that case.
- V5 is V4 plus the two point-of-view fields. Cast capture, the recent window and `characterProfileRevision` work as in V4. Add `hasCapturedCast(identity)` for "V4 or V5", and use it for every V4-only check: `assertGenerationBaseIdentityRecentWindowCompatibility`, the second check in the same file, and both planner sites.
- The projection starts from `campaignProfile` when the character has one, otherwise from the folded `profile`. Accepted State Edits and Observations on stable fields win over the authored value, as the character page shows. Situation fields are left out, because the situation block carries them. Mechanics are never copied, because they live outside `characterProfileSchema`.
- **Changed while building:** an authored goal stays in the projection. The situation block carries only goals with story evidence or a user edit, so an authored goal would otherwise be lost. The planner already drops it when the block has a newer goal.
- **Done before Task 2,** because its tests need no database. The V5 capture itself has no test yet: Task 4's `freezes v20, V5 and the id for a switch` covers it.
- The fingerprint hashes the projected authority, not the cast revision.
- When the Point-of-View Character is the Starting Character (switching back), the authority comes from today's campaign profile path and `source` keeps its value.

- [x] **Step 1: Write the failing tests:** `a campaign that never switched resolves the v19 policy byte for byte`; `a switch resolves v10 with v20, or v11 with history coverage`; `pointOfViewProfileFingerprint changes with the chosen character's profile and not with another character's` (the whole identity also changes, because `castFingerprint` covers the full cast); `V5 is accepted with an eleven-turn window`; `V4 and V3 parse and match as before`; `projects an unseeded character from its folded profile`; `drops mechanics language and situation fields from the projection`; `a thin character yields a name and an empty profile`.
- [x] **Step 2: Run and confirm they fail.**
- [x] **Step 3: Implement.**
- [x] **Step 4: Run the three files plus `tests/unit/campaign-cast-context.test.ts`, then `pnpm check`.**
- [x] **Step 5: Commit.** `feat(generation): freeze the point-of-view character in the job identity`

### Task 4: Submission and replacement

**Files:**
- Modify: `packages/database/src/generation-repository.ts`, `services/runtime/src/generation-api-composition.ts`
- Test: `tests/integration/generation-point-of-view.integration.test.ts`

**Interfaces:**
- Consumes: Task 2 functions, under the campaign lock that both enqueue paths already take.
- Produces: `context_options.pointOfView = { characterId }`. The value is `null` for the unswitched path, as today. It is an id whenever the job is v20.

**Decisions:**
- An idempotent repeat returns the stored job before any point-of-view check. A player who retries a lost response must not get a refusal.
- `contextAvailable` is true when the resolved policy has cast context and the v19 prompt protocol. That needs a Story Memory enrollment, `CAST_CONTEXT_ENABLED`, cast editing and a tracking setting that allows context.
- When an omitted id falls back because context is off, the job is today's job. When the client sends another character's id without context, the answer is `pov_context_unavailable`.
- `enqueueReplacement` reads the id of the turn it replaces. `throughTurn` for `hasSwitchedPointOfView` is the base turn, not the replaced turn.
- **The order, all under the campaign lock:**
  1. Resolve the Story Memory policy as today.
  2. Derive `contextAvailable` from it.
  3. Resolve the default or check the requested character.
  4. Work out `pointOfViewSwitched`, and resolve the policy again with it when true.
  5. Resolve the response policy, the authority and the prompt snapshot from that final policy, then insert.
- Only provider and route preparation runs before the lock. It does not depend on the choice, so it does not change.

- [x] **Step 1: Write the failing integration tests:** `stores today's job for a campaign that never switched`, which compares the whole `context_options`, `generation_base_identity` and `prompt_snapshot` with a fixture recorded from `main`; `freezes v20, V5 and the id for a switch`; `switching back freezes v20 with the Starting Character's id`; `an omitted id uses the default`; `a replacement uses the replaced turn's id and ignores the request's`; `a replacement of a turn whose character was removed is refused`; `a repeated idempotency key returns the first job after an untick`; one test per refusal code through the HTTP route.
- [x] **Step 2: Run and confirm they fail.**
- [x] **Step 3: Implement.**
- [x] **Step 4: Run the file, `tests/integration/generation-repository.integration.test.ts` and `tests/integration/story-only-generation.integration.test.ts`.**
- [x] **Step 5: Commit.** `feat(generation): accept and freeze the chosen point-of-view character`

**As built:** both enqueue paths call `resolveJobPointOfView` in `point-of-view-repository.ts`. It returns the id to freeze, or null for the job as it was before. An unswitched campaign gets its answer without projecting the cast, and a submission never creates cast rows for it.

### Task 5: The prompt

**Files:**
- Modify: `packages/database/src/chronicle-generation-context.ts`, `packages/database/src/campaign-cast-repository.ts` (`readPointOfViewSituationWithClient`, `captureCastGenerationSnapshotWithClient`), `packages/domain/src/{campaign-cast-context,entity-references,campaign-cast-mentions}.ts`, `packages/story-engine/src/{prompt,story-only-prompt}.ts`, `services/runtime/src/generation-context-planner.ts`, `services/runtime/src/generation-executor-adapter.ts` (the choice repair input), `services/runtime/src/story-continuity-review-adapter.ts`, `services/runtime/src/campaign-cast-context-preview.ts`
- Test: `tests/unit/generation-context-planner.test.ts`, `tests/unit/campaign-cast-context.test.ts`, `tests/unit/campaign-cast-mentions.test.ts`, `tests/integration/generation-point-of-view.integration.test.ts`

**Interfaces:**
- Produces: `readPointOfViewSituationWithClient(client, scope, { boundary, characterId? })`; `generationContextAuthoritySchema.pointOfViewHistory` and `.pointOfViewSwitch: { name }`; `buildScopedEntityCatalog({ …, includeStartingCharacter?: boolean })`.

**Decisions:**
- **Authority.** For V5, `selectedCharacterId` is the cast id and `characterAuthority` is the chosen character's projection. It stays rank 0 and protected, at the same place in the request. Its manifest entry uses the cast id, with `pointOfViewProfileFingerprint` as its revision.
- **Situation.** The existing block for the chosen id, dated as today. A character elsewhere therefore carries their last known situation and its turn (D-R22).
- **History.** `pointOfViewHistory` is protected and follows the situation block. `projectHistoryCoverageContext` (`packages/story-engine/src/prompt.ts`) orders the request by key and puts a key it does not name after `recentTurns`, so add `pointOfViewHistory` there, directly after `pointOfViewSituation`.
- **Who the latest scene is about.** The block's `latestTurnCharacter` names them. `currentScene` and `currentContinuity` keep their shapes.
- **Switch line.** `Point of view changes to {name}.` goes before the direction when the chosen id differs from the base turn's id, with a null id read as the Starting Character. A repair or retry of the same job repeats it. The line is never stored as part of the player's action.
- **Ranking.** Under v10 and v11 only the viewpoint is unranked. The Starting Character is ranked by the normal rules and under the normal budget, and it is never pinned automatically. Its record needs authored fields, but the v2 capture keeps only fields with an `evidenceId`. For V5, add its authored fields to the capture explicitly: the same fields, including `appearance.summary`, that a character with a `campaignProfile` gets. Give them the source `authored` and the evidence id `starting-profile:{characterProfileRevision}`. An evidence id alone is not enough, because the source then falls back to `observation`.
- **The previous leader stays in view.** Ranking uses names in the scene, the pin and recent mentions. A character who led the last turns was "you" there, so they have none of these and would drop out just after a switch, above all when discovery is late or off. Under v10 and v11, treat the leader of the base turn as named in the scene, and the leaders of the two turns before it as recent. Work it out from the recorded ids when selecting. Do not write mentions.
- **The other characters keep their order.** `selectCastContextV2` changes the pinned and recent order and the budget pass when any field in the snapshot is `authored` or `campaign_edit` (`usesPresets`). Leave the Starting Character and the viewpoint out of that test, so a campaign without presets keeps its ranking.
- **References.** `selectedCharacterAliases`, the world reference selection and the scoped catalog use the chosen character's names. The Starting Character enters the catalog as a campaign character.
- **Lexical mentions** run after a turn is accepted. They skip the character whose id the turn recorded, and record the Starting Character when it is not that character.
- **Continuity review and repair** take the same authority and history, so they cannot "correct" the switch back.
- **Choice repair** gets the whole contract, but its input has only the narration, summary, facts and threads (`buildStoryOnlyChoiceRepairInput` in `packages/story-engine/src/story-only-prompt.ts`). Under v20, add `point_of_view_character` with the chosen name to that input, so the rule about "you" has a person to refer to. Earlier protocols keep their bytes.
- **Other model calls need no change.** Scene and event coverage read only the direction or event and the narration. Event triggers, event extension and RPG assessment use the planned context, so they follow the authority. They run only in Game mode.

- [x] **Step 1: Write the failing tests**
  - Planner: `puts the chosen character in protected authority and nobody else`; `keeps the v19 request byte-identical`, against a recorded request; `adds the switch line only when the character changed`; `sends history after a switch back, directly after the situation block`; `names the character that the latest scene and continuity address`, for a switch and for a switch back; `a shortened chronicle excerpt still carries its turn number in ordinal`; `keeps the situation and history when the cast budget is zero`; `sends no stats, triggers, trackers or mechanics for a chosen world character that has them`; `the manifest covers the new blocks`.
  - Cast context: `ranks the Starting Character by reference, pin and recency under v10`; `never ranks it under v8`; `the Starting Character's authored fields do not change the order or budget of the others`; `the viewpoint is never also a cast record`; `the previous leader keeps a cast record after a switch and after a switch back, with discovery off`.
  - Choice repair: `names the chosen character under v20 and keeps the v19 input byte-identical`.
  - Mentions: `records the Starting Character in a turn led by someone else`.
  - Integration: one full switched turn against the synthetic provider in `tests/helpers/story-only-synthetic-provider.ts`, checking the request body.
- [x] **Step 2: Run and confirm they fail.**
- [x] **Step 3: Implement.** Gate each change on the frozen protocol, never on campaign state.
- [x] **Step 4: Run the files, plus `tests/unit/generation-context-history-coverage-baseline.test.ts` and `tests/integration/campaign-cast-v2-context.integration.test.ts`.**
- [x] **Step 5: Commit.** `feat(generation): write the story from the point-of-view character`

**As built:** `readPointOfViewContext` returns the history, the switch and the last three leaders. `storyDirection` in `generation-context-planner.ts` adds the switch line for the writer, the reviewer and the repair. The integration tests plan the request of a frozen job and compare the v19 one with a recording from `main`. The full switched turn through the executor is tested in Task 6, because the worker still holds v20 jobs here.

### Task 5a: Find the turns a character led

**Files:**
- Modify: `packages/database/src/{chronicle-context-repository,chronicle-generation-context}.ts`, `packages/domain/src/entity-references.ts`
- Test: `tests/integration/point-of-view-retrieval.integration.test.ts`, `tests/unit/entity-references.test.ts`

**Interfaces:**
- Consumes: `readLedTurnIds` (Task 2), `includeStartingCharacter` (Task 5), `isPointOfViewContextProtocol` (Task 1), `weightedLexicalScoreCtes` (Task C2).

**How it fails today.** Two places block it, and changing one is not enough:
- `resolveEntityMetadata` tags a turn only with names in its text, so `entity_ids` does not hold the leader.
- `chunkQueryPlanInput` drops a matched character when no loaded memory carries their id. The variant then has no `entityIds`, and the entity signal never runs.

**Decisions:**
- **Gate.** Build the set of leaders of the turns through the cutoff, and add the character chosen for this job. The rule runs when `isPointOfViewContextProtocol` is true and that set has more than one member.
  - Counting only past turns is wrong. On the first turn after a switch they all have one leader, and that is when the player asks the old leader something.
  - With one member, everything below is off, including the catalog change. Every query then keeps its SQL text and its parameters.
- **The chosen id reaches retrieval** through a new field, `ChronicleRetrievalScope.pointOfView: { characterId, startingCharacterId }`. `chronicle-generation-context.ts` fills it from the frozen V5 identity.
- **Matched leaders.** Match the direction against the retrieval catalog. Take the `campaign:` ids of each match and its `equivalentIds`, and pass them to `readLedTurnIds`. Do this before `chunkQueryPlanInput` can drop them.
- **What counts as a match.** A `turn_fiction` passage whose turn is in the led list, and whose keyword score for the direction is above 0. Summaries and threads are not "led", although they have a turn id.
- **Led passages have their own ranked request,** with its own `LIMIT`, under the signal `entity` and the action variant. Order them by keyword score, then by the existing tie-breakers, and never by turn.
  - **Why not one list:** the entity list holds 16 passages at the usual budgets, in an arbitrary order within one match count. Passages that merely name Alden would fill it.
  - `query_family_max_v1` keeps only the best rank for each signal and variant, so the weight is not counted twice. The generated profile does not change.
- **The legacy path gets the same rule** (`legacy_hybrid`, and the fallback while the index is not ready), in two places:
  - `loadContextMemories` loads a led turn with a keyword score above 0, up to its own limit. Its present limits could leave the turn out.
  - `applyContextSemanticRelevance` gives it the entity score, in both places that compute it.
- **The Starting Character has two ids.** Stored memories and chunks carry the old `character:` id, because Task 6 keeps the stored catalog. When the gate is open, the catalog holds one entry, `campaign:<cast id>`, with the old id in `equivalentIds`.
  - Take the old id from `toReference`. A snapshot without an id uses a fallback.
  - Merge a world entity whose `linkedCharacterId` is the Starting Character's roster entry into the same entry. Two entries with one name are ambiguous, and both would be dropped.
  - Send `entity.id` **and** `equivalentIds` to `loadEntityRankFamily`, and compare both in `chunkQueryPlanInput`. With only the new id, no stored chunk that names Alden would match, which is worse than today.
- **Their name is no longer dropped.** `cutoffSafeEntityCatalog` removes a `character` entry that no loaded memory names. `campaign` entries are exempt, so the new entry survives.

- [x] **Step 1: Write the failing tests.** Each runs `loadPostgresChronicleGenerationCandidates`, with the chunk index and on the legacy path. After Part 8.0, keyword search alone finds an easy passage, so a small fixture would prove nothing. Use many passages that share the direction's common words and a tight budget, and check the led passage's entity contribution and rank as well as the result.
  - `finds a led turn on the first turn after a switch`: every accepted turn was led by Alden, and the chosen character is Mara.
  - `finds a turn by the character who led it when the text never names them`
  - `more than 16 passages that name the character do not push out the led one`
  - `a character who led 100 turns does not push out the one the direction describes`
  - `still finds memories tagged with the Starting Character's old id`: check the rows of the entity signal, not only the final list.
  - `a world entry linked to the Starting Character does not make their name ambiguous`
  - `follows a merge when matching a turn's leader`
  - `does not match a led turn after the cutoff or from another campaign`
  - `a v10 job whose only leader is also the chosen character returns the same candidates as a v8 job`: the direction names the Starting Character.
  - `a v19 job issues the same retrieval queries as before`: compare SQL text and parameters with a recording from `main`.
- [x] **Step 2: Run them.** The isolation case and the last two must pass from the start, because they guard behaviour that must not change. The others must fail. If one passes, its fixture is too easy.
- [x] **Step 3: Implement.** Keep the query forms listed under [Repair review focus](#repair-review-focus). Compare the query time at 2,000 turns before and after.
- [x] **Step 4: Run the files, plus** `chronicle-generation-recall`, `chronicle-chunk-retrieval` and `campaign-cast-v2-context` integration tests, and `pnpm check`. Turn the rule off once by hand, and confirm that the first test fails again.
- [x] **Step 5: Commit.** `feat(chronicle): find turns by the character who led them`

**As built:** retrieval gets `pointOfViewCharacterId` alone, because the captured cast already holds the Starting Character. `readTurnLeaders` replaces `readLedTurnIds`. It reads the leaders once and answers both questions: did anybody else lead, and which turns did these characters lead. On `main`'s code 9 of the 15 cases fail and the guards pass. At 2,000 turns the rule adds about 20 ms to a 190 ms search.

### Task 6: Run and commit

**Files:**
- Modify: `packages/application/src/memory/generation-context.ts` (`generationJobNeedsNewerBinary`), `packages/database/src/generation-execution-repository.ts`, `services/runtime/src/generation-executor-adapter.ts`, the safe diagnostic list in `packages/contracts/src/story-prompt.ts`
- Test: `tests/integration/generation-point-of-view.integration.test.ts`, `tests/unit/generation-point-of-view-readers.test.ts`

**Decisions:**
- `generationJobNeedsNewerBinary` returns false for valid v20, V5 and chosen-id jobs. Keep the function and its call sites for the next protocol. A job with a chosen id but without v20 and V5, or the reverse, is corrupt: hold it as `generation_checkpoint_incompatible`.
- Claim and commit call `assertPointOfViewCharacter(… "commit")` under the campaign lock, before re-resolving authority. **Neither holds that lock at this point today.** `commitAcceptedTurn` locks only the job row, and the campaign row is locked later, inside `resolveGenerationAuthoritySnapshot`. Keep the order job, then campaign: after the job row, lock the campaign row for this owner with `FOR UPDATE`, then run the check. On failure the job becomes recoverable with `error_code = 'pov_character_unavailable'`, and recovery metadata carries `{ reason, pointOfViewCode }`. Replacement jobs skip the eligibility tick.
- The public job hides raw error codes behind one literal. Add a safe diagnostic `pov_character_unavailable` with the action `discard_and_reenqueue`, so clients can explain it. The diagnostic carries no character name.
- The turn insert writes the frozen id, or the Starting Character's id when it is null. The statement that fills older null turns takes the Starting Character's id as a separate parameter.
- **The entity catalog for stored turn metadata does not change.** Chronicle rebuilds use one campaign-level catalog in which the Starting Character is the `character:` entry. If the commit followed the viewpoint, the same person would get different ids in different turns. Only the prompt's own catalog follows the viewpoint. In that catalog, the chosen character appears once, or its name becomes ambiguous and is dropped.
- Discovery reads the turn's recorded id already. Add a test, not a change.

- [x] **Step 1: Write the failing tests.** The API refuses cast edits during a generation, so the race tests append the journal event directly, through `applyCastBatchWithClient` or the repository's test seam. Tests: `the untick, remove and merge routes answer cast_generation_active while a job is unfinished`; `writes the chosen id on the new turn and the Starting Character's on older null turns`; `an untick, a removal and a merge event between claim and commit each leave the job recoverable with the specific diagnostic and no new turn`; the same three cases between enqueue and claim; `another cast event still reports a stale campaign`; `a Chronicle rebuild gives a switched turn the same entities as its commit`; `discarding the job and submitting the same direction succeeds`; `a mismatched job is held`; `a V4 job queued before the upgrade commits unchanged`; `discovery resolves "you" to the chosen character`; `a rejected generation leaves turns, facts and cast unchanged`.
- [x] **Step 2: Run and confirm they fail.**
- [x] **Step 3: Implement.**
- [x] **Step 4: Run the file, `tests/integration/generation-execution-repository.integration.test.ts` and `tests/integration/generation-review.integration.test.ts`.**
- [x] **Step 5: Commit.** `feat(generation): run switched turns and record who led them`

**As built:** The new `assertGenerationPointOfViewMarkers` refuses a job that froze only part of a point of view, at claim, in the executor and at commit. Retry is refused for `pov_character_unavailable`, because the cast change behind it also changed the frozen base. Another cast change during a generation still ends as `stale_campaign`. The race tests hide the job while the normal cast route makes the edit.

### Task 7: Illustrations

**Files:**
- Modify: `services/runtime/src/{generation-executor-adapter,illustration-image-job-adapter,illustration-segment-job-adapter}.ts`
- Create: `packages/database/src/turn-visual-reference.ts`
- Test: `tests/integration/illustration-accuracy.integration.test.ts`, `tests/unit/point-of-view-authority.test.ts`

**Interfaces:**
- Produces: `readTurnVisualReference(client, scope, input: { turnId: string } | { characterId: string | null; throughTurn: number }, limit?: number): Promise<string>`. The Starting Character's path calls `characterVisualReference(profile, snapshot, limit)` with today's inputs, so its output does not change.

**Decisions:**
- Accepted turns, backfill, segments and manual requests use the turn's recorded id. Streaming illustrations use the job's frozen id.
- A merged-away character uses its merge target's appearance. A removed character keeps its last appearance, because the picture shows the past.
- A character with no appearance gets an empty reference, and the prompt omits the reference section. Never fall back to the Starting Character.
- A failure to read the reference must not fail the story. Catch it at the existing illustration boundary, and use an empty reference.
- This task changes only the existing single reference. Other recurring characters have their own plan (D-R28).

- [x] **Step 1: Write the failing tests:** `a switched turn uses the chosen character's appearance`; `an older turn keeps the Starting Character after a switch`; `a character without appearance sends no reference`; `an unswitched campaign sends the same prompt as before`; `a failed reference read still accepts the turn`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** Replace all the call sites that `rg "characterVisualReference\(" services` lists.
- [x] **Step 4: Run the files and `tests/integration/illustration-repository.integration.test.ts`.**
- [x] **Step 5: Commit.** `feat(illustrations): show the character who led the turn`

**As built:** A chosen character is shown as they looked in that turn. An appearance first written later is used when the turn has none. The brief sent to prompt refinement also fell back to the Starting Character when a saved reference was empty. It now reads the reference of the character who led the turn. A failed read is logged and gives an empty reference.

### Task 8: What the clients read

**Files:**
- Modify: `packages/contracts/src/{client-api,point-of-view}.ts`, `packages/database/src/{play-loop-read-repository,reader-history-repository,generation-repository}.ts`, `services/api/src/campaign-cast-routes.ts`, `services/runtime/src/campaign-cast-composition.ts`, `packages/client-web/src/api-client.ts`
- Test: `tests/integration/point-of-view-read.integration.test.ts`, `tests/unit/campaign-cast-api.test.ts`

**Interfaces:**
- `turnSummarySchema` gains `pointOfViewCharacterId: z.uuid().nullable().optional()`: the recorded id, resolved through merges.
- `GET /api/v1/campaigns/:campaignId/cast/point-of-view` returns:
  ```ts
  { playMode: "game" | "story_only", available: boolean,
    unavailableReason: null | "story_memory_off" | "tracking_off" | "installation_context_off",
    startingCharacterId: string, selectedCharacterId: string,
    fallback: null | { reason: "merged" | "unavailable" | "not_eligible" | "context_off", previousName: string },
    candidates: { characterId: string; name: string; startingCharacter: boolean; status: string | null; thin: boolean;
      lastKnownLocation: null | { value: string; turnNumber: number } }[] }   // at most 200, Starting Character first, then by name
  ```

**Decisions:**
- The read answers in Game mode and with cast features off, with `available: false` and only the Starting Character. It must not create cast rows.
- **Thin** means the name is all there is: no authored profile guidance, no folded profile value and no appearance (D-R29). Aliases and situation fields do not count as guidance.
- `lastKnownLocation` comes from the same rules as the situation block, so the selector and the prompt agree.
- Turn lists resolve merged ids from the campaign's merge events only. They do not project the whole cast for each read.
- The response has no photo yet. Phase 10 adds it.

- [x] **Step 1: Write the failing tests:** `lists eligible characters with status, location and thinness`; `gives the reason when Story Memory, tracking or the installation stops it`; `Game mode lists only the Starting Character`; `another owner gets 404`; `turn lists resolve a merged id and restore it on Undo merge`; `older clients' turn responses still parse`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run the files and `pnpm check`.**
- [x] **Step 5: Commit.** `feat(api): list point-of-view candidates and each turn's character`

**As built:** The selector's ids are null for a campaign without cast rows, because the read creates none. A submission without an id then uses the Starting Character. Game mode gives no reason, because no setting makes a switch possible there. The client method is `pointOfView` in `campaign-cast-api.ts`, beside the other cast reads. The generation result also carries the turn's character. The situation section in the prompt preview now shows the character the next turn would use.

### Task 9: Server documentation and the 8a gate

**Files:** `docs/runbooks/campaign-cast.md`, `docs/runbooks/deployment.md`, `docs/architecture/0049-point-of-view-candidates-and-selection.md` (status and shipped details), `docs/architecture/story-only-campaign-policy.md`

- [x] **Step 1: Write the rollback boundary.** Which build to roll back to; that held jobs do not run again on any build and must be discarded and sent again; how to count them (`context_options->'pointOfView'->>'characterId' IS NOT NULL` with a non-terminal status); the backup to take first.
- [x] **Step 2: Add the five codes to the API table,** with what the player should do for each.
- [x] **Step 3: Archive and branch check.** Run `tests/integration/campaign-cast-portability.integration.test.ts`, `tests/integration/campaign-archive.integration.test.ts` and `tests/integration/system-archive.integration.test.ts`. Add one case to the first: a switched campaign keeps each turn's character through export, import and branch.
- [x] **Step 4: Full gate.** `pnpm check`, `pnpm test:unit`, `pnpm test:integration`, `pnpm --dir docs build`. Run the existing browser file `failed-turn-prompt-retention`, and `pnpm test:e2e:story-only` if it exists. Add the leader rule to ADR 0028 and to `docs/concepts/chronicle-memory.md`.
- [x] **Step 5: Commit.** `docs: record the point-of-view rollback boundary`. Request a review of the 8a branch against the Review Focus list, then ask the user before pushing.

---

**As built:** The sync payload in `gameplay` is 30 bytes larger for each turn, because turns now name their character. The review against the Review Focus list was done inline and found no open problem.

## Part 8b: selector

### Task 10: Shared selector model

**Files:**
- Create: `packages/client-core/src/characters/point-of-view-selector.ts`
- Modify: `packages/client-web/src/storage/pending-submissions.ts`
- Test: `tests/unit/point-of-view-selector.test.ts`, the existing pending-submission unit file

**Interfaces:**
```ts
export type PointOfViewSelectorState = { read: PointOfViewRead; chosenId: string | null };
export type PointOfViewOption = { id: string; name: string; initials: string; detail: string; current: boolean };
export function pointOfViewSelectorView(state: PointOfViewSelectorState, input: { hasAcceptedTurn: boolean; generating: boolean; latestTurnCharacterId: string | null }): {
  visible: boolean; enabled: boolean; selected: PointOfViewOption; options: PointOfViewOption[];
  notice: null | { kind: "fallback" | "thin" | "unavailable"; text: string; characterLinkId?: string };
  choicesVisible: boolean; placeholder: string };
export function pointOfViewForSubmission(state: PointOfViewSelectorState): string | undefined;
export function reconcilePointOfView(previous: PointOfViewSelectorState, next: PointOfViewRead): PointOfViewSelectorState;
```

**Decisions:**
- `detail` is status, then `Last seen: {location} (turn {n})`. The current character shows `Current`.
- A refresh keeps the player's choice while it is still offered. Otherwise it falls back to the server's `selectedCharacterId` and shows the notice.
- The unavailable text names the setting: `Turn on Story Memory to change the point of view.`, `Set Character tracking to Track and use in story to change the point of view.` or `Character context is turned off for this installation.`
- The fallback notice is `{previousName} is no longer available as point of view. The next turn follows {name}.`
- A pending submission stores the id it was sent with. Retrying a lost response sends the same body, so the idempotency key still matches. A stored submission without the field sends none.
- **Choices (Ruling 10).** The view returns `choicesVisible`. It is false while the selected id differs from the latest turn's `pointOfViewCharacterId`, with a missing id read as the Starting Character.
- After `pov_character_unavailable`, the client offers **Discard and choose again**: it discards the job, restores the typed direction and refreshes the selector.

- [x] **Step 1: Write the failing tests** for each rule above, plus `hides in Game mode and before the first accepted turn` and `two characters with the same name are told apart by detail`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run and `pnpm check`.**
- [x] **Step 5: Commit.** `feat(client): shared point-of-view selector model`

**As built:** a shared session holds the list, the choice, and the name of a character who was lost. Both clients use it. `pending-submissions.ts` needed no change, because it already stores the whole request body.

### Task 11: Nexus Story

**Files:**
- Create: `apps/web/src/point-of-view-selector.ts`
- Modify: `apps/web/src/story.js` (composer markup, request builder, retry, placeholder), the Story HTML and stylesheet
- Test: `tests/unit/story-point-of-view-selector.test.ts`, `tests/e2e/point-of-view-selector.e2e.test.ts`

**Decisions:**
- A native `select` with a visible label, beside the Story Direction input. Initials sit next to it as decoration and are hidden from assistive technology. The status and location of the selected character are text under the control, tied to it with `aria-describedby`.
- Notices use the existing polite live region. The thin notice links to the character's page.
- `runGeneration` adds the id for append. The opening turn and the replacement request omit it.
- The selector refreshes after an accepted turn, after the Characters workspace closes, after rewind and after a refused submission. A failed refresh keeps the last list and the choice.
- The control is disabled while a generation runs.
- `story.js` only mounts the module and reads one value from it.

- [x] **Step 1: Write the failing unit tests** with a DOM: label, options, description, notices, disabled state, escaping of names that contain markup.
- [x] **Step 2: Write the failing browser tests.** One campaign for each test:
  - `switching sends the chosen id and the placeholder names them`
  - `a thin character shows the notice and can still be chosen`
  - `a refused turn keeps the direction and offers to choose again`
  - `without Story Memory the control explains what to turn on`
  - `a Game campaign has no selector`
  - `switching hides the last turn's choices, keeps typed text, and switching back restores them`
  - `the selector and the input fit at 390 pixels`
- [x] **Step 3: Run and confirm they fail.** **Step 4: Implement.**
- [x] **Step 5: Run both files, plus `legacy-ui-action-drafts`, `legacy-ui-action-draft-races` and `failed-turn-prompt-retention`.**
- [x] **Step 6: Commit.** `feat(web): choose the point of view in the Story page`

**As built:** the journeys are in `tests/e2e/helpers/point-of-view-journeys.ts` and run for both clients. A refused submission and a job whose character became unavailable are separate journeys.

### Task 12: web-next Story

**Files:**
- Create: `apps/web-next/src/story-point-of-view.ts`
- Modify: `apps/web-next/src/{story-player-view,story-player-model,story-player-generation,story-player-page}.ts`, its stylesheet
- Test: `tests/unit/web-next-story-point-of-view.test.ts`, `tests/unit/web-next-story-generation.test.ts`, `tests/e2e/web-next-point-of-view-selector.e2e.test.ts`

**Decisions:**
- The behaviour matches Task 11 and comes from Task 10. The look follows web-next's `composerLengthSelect`.
- `story-player-page.ts` has the most bug fixes in the repository. It gains only a mount call, a refresh call and one value in the request. Run `get_risk` on it before editing.
- `buildRetryLatestGenerationRequest` in `campaign-editor-page.ts` sends no id.

- [x] **Step 1: Write the failing tests:** unit tests as in Task 11; in the browser, the first, the third and the last two cases of Task 11 for this client, plus `a page reload during generation keeps the submitted character`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run them, plus `tests/unit/web-next-story-page.test.ts`.**
- [x] **Step 5: Commit.** `feat(web-next): choose the point of view in the Story page`

**As built:** the control comes from `apps/web/src/point-of-view-selector.ts`, and both web-next presentations show it. While a replacement is prepared it shows the character of that turn, also one who is no longer offered for new turns, and is disabled. `story-player-page.ts` gained more than planned, because the choice also decides which choices are shown and what a reload restores. `turnFromGenerationResult` dropped the turn's character and now copies it. `get_risk` was not run.

### Task 13: Characters workspace

**Files:**
- Modify: `apps/web/src/campaign-cast-panel.ts` (`characterContext`), `apps/web-next/src/campaign-characters.ts`, `packages/client-core/src/characters/{character-cards,action-policy,field-policy}.ts` where the tests show a gap
- Test: `tests/unit/character-cards.test.ts`, `tests/unit/character-action-policy.test.ts`, `tests/unit/campaign-cast-panel.test.ts`

**Decisions:**
- "Current" means the selector's value, not the last turn (D-R5). The Story page passes it in. Nexus campaign tools, which have no selector, use the server's `selectedCharacterId`.
- The **Point of view** badge moves with it. Pin is hidden for that character and returns for the Starting Character when someone else is current.
- Unticking *Available as point of view* on the current character asks first: `{name} is the current point of view. The next turn will follow {fallback name} instead.`
- Choosing a character is not an action on the character page (D-R3).

- [x] **Step 1: Write the failing tests.** **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run them, plus the browser files `campaign-characters-page` and `web-next-campaign-characters-page`.**
- [x] **Step 5: Commit.** `feat(web): mark the current point of view in the Characters workspace`

**As built:** Pin stays hidden on the Starting Character when someone else is current, because the server refuses it. The panel asks its host for the current character each time it reads the list or a page.

### Task 14: Final checks and documentation

- [x] **Step 1: User documentation.** The Story and Characters guides: how to switch, what the character carries over, why the control can be unavailable, and that replacing a turn keeps its character.
- [ ] **Step 2: Drive both clients** against a real local server. Make a Storyteller campaign with one seeded character and one name-only character. Play a turn, switch, play, switch back, play, replace the latest turn, rewind one turn. Include a secret: one character learns something alone, then the player switches and the new character is asked about it. Do this in both directions, and record what the model does. Also ask the new character about something the other did as "you", and check that the turn was retrieved (`model_metadata.chronicleRetrieval`). Check the narration's "you", the Characters badge and an illustration prompt after each step. Keep the pictures at 390 and 1366 pixels, and at 200% zoom, outside the repository.
- [x] **Step 3: Full gate.** `pnpm check`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:e2e`, `pnpm test:e2e:story-only` if it exists, `pnpm --dir docs build`, and the web-next bundle budget that the `package` CI job enforces.
- [x] **Step 4: Update** the spec's Phase 8 row, the handoff and the ADR status.
- [ ] **Step 5: Review the 8b branch, then ask the user before pushing.** On the pull request, read all eight shard results. A browser test that passed on its second try is a bug to fix. If the slowest integration shard takes over 25% longer than the fastest, download the `integration-timings-*` artifacts and refresh `tests/integration/timings.json` with `node scripts/merge-integration-timings.mjs`.

**As built:** `tests/e2e/story-only-point-of-view.e2e.test.ts` drives both clients against a real server and database: switch, replace, switch back, undo, reload. It checks who the server recorded for each turn. Its text provider is synthetic. **Not done from Step 2:** everything that needs a real text model, which is the secret in both directions, the narration's "you", and the turn found again for a character who did not lead it. Do this before production.

## Carry forward

- **Phase 9** moves the Starting Character's profile. `characterProfileRevision` in V5 and the Starting Character's evidence id in Task 5 must keep their values.
- **Phase 10** replaces the thin notice's link with **Flesh out**, adds photos to the selector, adds status to the context, and uses v20's behaviour for every cast-context job.
- **Phase 10** also extends `isPointOfViewContextProtocol` to v12 and v13.
- **Known limit: character knowledge.** The context holds the whole campaign's facts, ledger and memories, whoever is "you". Nothing records who learned what, so the contract text is the only protection. Tracking it is later work. It needs reliable `pov_character_id` values, which this phase writes.
- **Cache-friendly story prompt.** That separate plan (`2026-12-07-cache-friendly-story-prompt.md`) is not accepted or committed yet. It also changes `projectHistoryCoverageContext`. `pointOfViewHistory` changes on every turn, so its stable-prefix order must keep the block beside `pointOfViewSituation`, after the facts and the ledger. Whichever lands second adapts.
- **Separate plan (D-R28):** consistent appearance of other recurring characters in illustrations.
- **Not in this phase:** Game mode switching (D14), chapter records (D20), and rewriting old summaries that say "you".
