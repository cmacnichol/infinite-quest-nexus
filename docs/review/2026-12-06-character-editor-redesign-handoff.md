# Character editor redesign: status and handoff (2026-12-06)

This document lets a new agent continue the character editor redesign without the earlier conversation. The [redesign spec](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) is the authority. This page says where the work stands, what to do next and what was learned that the spec does not say.

Baseline: `main` at `1c17a47a`, the merge of [PR 239](https://github.com/cmacnichol/infinite-quest-nexus/pull/239), plus the follow-ups in PRs 240 and 242. This version of the page was merged with PR 242.

## Status

Phases 0 to 7 and character tracking R0 and R1 are merged. **Phase 8 is next and is not planned yet.**

| Work | State | Pull request |
| --- | --- | --- |
| Phases 0 and 1: ADRs, shared character model | Merged | [224](https://github.com/cmacnichol/infinite-quest-nexus/pull/224) |
| Phases 2, 3a, 4a: readers, Starting Character rules, world editor lists | Merged | [229](https://github.com/cmacnichol/infinite-quest-nexus/pull/229) |
| Phase 4b: world *Available as point of view* | Merged | [230](https://github.com/cmacnichol/infinite-quest-nexus/pull/230) |
| Tracking R1a to R1d: Storyteller mode, Starting Character tracking, point-of-view context, tracking setting | Merged | [231](https://github.com/cmacnichol/infinite-quest-nexus/pull/231), [232](https://github.com/cmacnichol/infinite-quest-nexus/pull/232), [233](https://github.com/cmacnichol/infinite-quest-nexus/pull/233), [234](https://github.com/cmacnichol/infinite-quest-nexus/pull/234) |
| Phase 3b: Starting Character writers | Merged | [235](https://github.com/cmacnichol/infinite-quest-nexus/pull/235) |
| Phase 5: Characters workspace in Nexus and the Story page | Merged | [236](https://github.com/cmacnichol/infinite-quest-nexus/pull/236) |
| Phase 6: Characters workspace in web-next | Merged | [237](https://github.com/cmacnichol/infinite-quest-nexus/pull/237) |
| Phase 7a: confident matching, server | Merged | [238](https://github.com/cmacnichol/infinite-quest-nexus/pull/238) |
| Phase 7b: matching and review screens | Merged | [239](https://github.com/cmacnichol/infinite-quest-nexus/pull/239) |
| Player guide for the current character editor | Merged | [240](https://github.com/cmacnichol/infinite-quest-nexus/pull/240) |
| Two misleading messages in the Characters panel | Merged with this page | [242](https://github.com/cmacnichol/infinite-quest-nexus/pull/242) |
| Phase 8: point-of-view selector and generation | **Next, not planned** | |
| Phase 9: Starting Character profile moves into the cast journal | Not started | |
| Phase 10: Flesh out, photos, Auto toggles, status behaviour | Waits for tracking R2 to R4, which have no plans yet | |

**Deployment, as the user last reported it on 2026-12-06:** Phase 3b was deployed outside production. Production ran a build older than the whole redesign. Nothing is recorded about the deployment of Phases 5 to 7. Ask before you rely on it.

**Tests on the final Phase 7b code:**

- `pnpm test` on `f60e0a66`: 9,092 passed, 0 failed, 248 skipped, including 12 whole integration files.
- One small commit followed, `a8a430be`. On that code 200 unit tests, 169 Playwright tests, `pnpm check` and the docs build passed.
- PR 239 was merged before its CI test job had finished. [CI on `main`](https://github.com/cmacnichol/infinite-quest-nexus/actions/runs/47732170193) was still running when this was written. **Check it first.**

## Open right now

1. **CI on `main`** for `1c17a47a`, as above, and for the latest commit.
2. **The fixes in PR 242 have not been tried in the running app.** Integration and browser tests were not run locally for them either. They cover adding a character with a removed character's name, and applying a story draft with nothing ticked.
3. **[PR 214](https://github.com/cmacnichol/infinite-quest-nexus/pull/214), open since November.** It stops the evidence check from treating "as if" as a conditional. Phase 7b met the same check from the other side: the server permanently refuses (422) a review item whose paragraph contains the word "if" (`prospective` in `packages/domain/src/campaign-cast-discovery.ts`). *Accept all suggestions* now skips that item with a note, so it no longer blocks a run, but the item still cannot be attached. PR 214 fixes the "as if" case. It predates Phase 7a, which changed the same file, so it needs a merge with `main` and a fresh review.

## Next steps, in order

1. Confirm that CI on `main` is green. Fix it before anything else if it is not.
2. The user deploys 7a and 7b together outside production and tries the screens on a real campaign. No automated test runs the browser, server and database together, so this is the first end-to-end check. Watch for wrong automatic matches, and try the two cases from PR 242.
3. Decide on PR 214.
4. Plan Phase 8 (below). Split it like Phase 7: 8a server and generation, 8b the selector in Nexus, the Story page and web-next.
5. Then Phase 9, and the tracking R2 to R4 plans that Phase 10 waits for.

## Production rollout

Follow [Deployment and rollback](../runbooks/deployment.md). In short:

- Production is behind several rollback boundaries at once: tracking R1a, R1 release 2, and Phases 3b, 4, 5 and 7a. After the first write of each new shape, an older build is not a safe target.
- Rolling deploys are not supported. Replace every API, worker and import node together.
- Deploy a build that has the readers but not the writers first, then the latest build. The runbook names the reader build each boundary needs. The user has not chosen an exact sequence.
- Upgrading turns features on. `CAST_EDITING_ENABLED`, `CAST_DISCOVERY_ENABLED`, `CAST_CONTEXT_ENABLED`, `CAST_PRESETS_ENABLED` and `CAST_AUTO_MATCH_ENABLED` default to `true` when unset. Discovery makes one provider call per accepted turn. Set them to `false` first to keep them off.
- Take a recovery set before each boundary.

## Phase 8: what to build

Read spec §7.6, §7.7, §8 and the Phase 8 row of §9, then [ADR 0049](../architecture/0049-point-of-view-candidates-and-selection.md) and [ADR 0046](../architecture/0046-point-of-view-character-per-turn.md). In a Storyteller campaign the player chooses which eligible character they control for each turn. The prompt, the cast context and the illustrations follow that character.

**This phase carries the highest risk in the redesign.** It changes whom the model treats as "you". Jobs frozen under older versions must replay unchanged.

### What already exists

- **Eligibility.** World and cast *Available as point of view* values are written and shown (Phases 4 and 5).
- **Readers.** The reserved identifiers are defined, and no code writes them yet: `story-v20-point-of-view`, `current-continuity-v10`, `current-continuity-v11` (`packages/contracts/src/story-prompt.ts`) and `generation-base-v5` (`packages/application/src/memory/generation-context.ts`).
- **Per-turn id.** Every accepted turn stores `turns.pov_character_id`. Archives, branch and transfer carry it.
- **Job marker.** Enqueue freezes `context_options.pointOfView = { characterId: null }` when the campaign uses characters in its story (`packages/database/src/generation-repository.ts`, two places).
- **Situation block.** R1c sends the dated `pointOfViewSituation` block, and cast selection already accepts a point-of-view id.
- **Discovery.** "You" in narration resolves to the turn's recorded id.

### Places that still assume the Starting Character

Found by reading the code on `1c17a47a`. Check them again when you plan.

- **The commit always writes the Starting Character's id** (`packages/database/src/generation-execution-repository.ts`, at the `INSERT INTO turns`). The statement after it fills every earlier null id in the campaign with the same value. Once a player can choose, the new turn takes the chosen id, but **the fill of old turns must keep using the Starting Character's id**. Otherwise one switched turn rewrites history.
- **Newer jobs are parked.** `generationJobNeedsNewerBinary` holds any job with v20, a V5 base or a chosen character id. Phase 8 must run them. A parked job never runs again on any build.
- **`assertGenerationBaseIdentityRecentWindowCompatibility`** accepts only a V4 base for history coverage.
- **v20 requires cast context.** The Story Memory policy schema (`packages/contracts/src/story-memory-policy.ts`) pairs v20 only with `current-continuity-v10` and `v11`, which need cast context. Campaigns without Story Memory or cast context have no reserved identifier. The plan must say how a chosen character works there. R1c met the same gap and used the job marker instead; see ruling 1 of the [R1c plan](../superpowers/plans/2026-12-05-character-tracking-r1c-point-of-view-context.md).
- **Protected character authority** (`selectedCharacterAuthority` in `services/runtime/src/generation-context-planner.ts`) is built from the campaign's profile.
- **Illustrations** call `characterVisualReference` with the campaign's profile and snapshot in `generation-executor-adapter.ts`, `illustration-image-job-adapter.ts` and `illustration-segment-job-adapter.ts` (all in `services/runtime/src`).
- **The Characters panel passes `pointOfViewCharacterId: null`** (`characterContext` in `apps/web/src/campaign-cast-panel.ts`). The **Point of view** badge and the rule that hides Pin both depend on it.
- **The validation codes** `pov_not_in_cast`, `pov_not_eligible`, `pov_character_unavailable` and `pov_game_mode` do not exist in code yet.

### Decide with the user while planning

1. **Illustrations of other characters.** On 2026-10-13 the user deferred one item until character tracking was redone, which is now. Recurring characters other than the player's drift between images, and the appended character reference is a conditional instruction that image models cannot follow. See "Deferred: character appearance for recurring cast" in the [illustration review](2026-10-13-illustration-accuracy-review.md). Phase 8 changes the same code for the Point-of-View Character. Ask whether this goes into Phase 8 or gets its own plan.
2. **Campaigns without Story Memory or cast context**, as described above.
3. **Flesh out.** Spec §7.7 has the selector offer it for a thin profile, but Flesh out belongs to a later tracking release. Decide what the selector shows until then.

## Phase 9 in brief

It moves the Starting Character's profile from `campaign.character_profile` into the cast journal and keeps the old route as a facade for one release. It also owns the stored fallback name "Main character" (`packages/database/src/campaign-cast-repository.ts`), because changing that changes stored profile authority. The exit criteria include a rehearsed rollback.

## Decisions made during Phase 7b

The agent made these while the plan ran and reported them to the user. The user has not objected, and can still change them.

| Decision | Reason |
| --- | --- |
| *Accept all suggestions* skips an item the server refuses with 422 and continues. A 409 or a network error stops the run. | A 422 concerns one item. |
| *Accept all suggestions* takes only cards that still show their suggestion. Changed cards keep the player's choice and wait for **Accept**. | It saved the replaced suggestion before, without an Undo. |
| New campaigns store `confident_v3`. An unset value means an older or imported campaign, and only those show the upgrade notice. | Nothing else needs to remember a dismissal. |
| A campaign that has not chosen shows **Automatic when confident** already selected in settings. **Keep automatic** in the notice accepts it. | Follows from the decision above. |
| Matching and tracking settings save during a generation. Answers, undo and alias removal do not. | The settings apply to later turns only. |
| **Apply selected** in Organize with AI stays enabled during a generation and refuses with the reason when clicked. | The proposal is kept for a second try. |
| A web-next link to Characters is used up once the panel has opened by any route. | A later Undo would otherwise open the panel unasked. |
| The `NEXUS_CAST_BROWSER_PROOF` test was removed. | It drove editors that Phase 5 deleted. |

## Known issues left open

None of these blocks a release. None has a ticket.

**Behaviour**

- While an **Undo** of several review items runs, other buttons on the screen still work. Leaving then stops the Undo partway without a message. The remaining items can be restored under Dismissed.
- A retried **Not a character** whose first response was lost can leave the phrase in the list after Undo. It can be removed in settings.
- If a generation refuses a fact confirmation and ends before the next check, **Confirm** stays disabled until the user cancels and opens it again.
- In the Story page, a second Escape on an open discard question does nothing. In Nexus it means **Keep editing**.
- In web-next, switching from campaign A to B and back while a setting saves can show the old value until a reload.
- After a failed link, a tools reload can open Characters over an open tool dialog.
- Undo of a match that cites two passages returns only the first passage to review.
- Merging characters does not move Learned aliases to the surviving character.

**Appearance**

- **Accept** and **Accept all suggestions** look like secondary buttons. Some web-next fields have the browser's default look. At 200% zoom the dialog can cut off the bottom of a focus ring.

**Tests**

- Two browser tests failed once each during development and passed in every later run: `identity review preselects a server suggestion legacy` and `web-next roster search and world picker at 390px`. The cause of the first is unknown. The second failed while source files were being edited, which reloads the dev server. If either fails in CI, capture the trace.
- The matching journeys use simulated API data. Integration tests cover the routes and the answer code against a real database.
- The [matching metrics](2026-12-06-confident-matching-metrics.md) measure the rules on invented cases. In them `confident_v3` made 5 wrong attachments in 63 turns that over-represent hard cases. There are no figures from real campaigns.

## How this work has been done

- **One plan per phase** in `docs/superpowers/plans/`, written with the writing-plans skill from the spec. It starts from a fresh branch off `main`.
- **Subagent-driven execution**, which the user has chosen for every recent phase. Each task gets a fresh implementer and a separate reviewer, then one review of the whole branch. In Phase 7b six of the nine tasks needed at least one fix round, and the final review found a bug that no task review could see. Keep both levels.
- **The user decides** on each push, each PR and each merge. Approval for one phase does not carry over. The user merges.
- **Rules for this repository:** never rebase or force-push. Never use a bare `git stash`, because worktrees share it. Stage files by explicit path.

### Commands

| Purpose | Command |
| --- | --- |
| Unit tests | `pnpm vitest run <files>` |
| Integration tests, which need Docker | `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>` (Bash) |
| Browser tests, which `pnpm test` does not run | `pnpm exec playwright test <names>` |
| Types | `pnpm check` |
| Everything except the browser tests, about 30 minutes | `pnpm test` |
| Docs | `pnpm --dir docs build` |

Do not edit source files during a Playwright run. The dev server reloads and causes false failures.

### Where things are

| Subject | Place |
| --- | --- |
| Characters panel shared by all three hosts | `apps/web/src/campaign-cast-panel.ts` |
| Its screens | `apps/web/src/character-editor/` |
| web-next host | `apps/web-next/src/campaign-characters.ts`, `apps/web-next/src/story-player-page.ts` |
| Shared character rules and copy | `packages/client-core/src/characters/` |
| Client API, review groups and answers | `packages/client-web/src/` (`campaign-cast-api.ts`, `cast-review-groups.ts`, `cast-review-answers.ts`) |
| Cast storage and matching | `packages/database/src/campaign-cast-*.ts`, `packages/domain/src/campaign-cast-*.ts` |
| Browser journeys | `tests/e2e/helpers/character-matching-journeys.ts` |
| Terms | `CONTEXT.md` |
| Operator notes | [Campaign cast runbook](../runbooks/campaign-cast.md), [Deployment and rollback](../runbooks/deployment.md) |
| web-next parity | [Parity checklist](2026-12-06-web-next-characters-parity.md) |

The panel guards every asynchronous step with state such as `epoch`, `writes`, `leaving`, `openings` and the failed-write count. Read how they work together before you change it. Most Phase 7b review findings were in how they combine.

## Starting prompt for the next agent

> Continue the character editor redesign. Read `docs/review/2026-12-06-character-editor-redesign-handoff.md`, then sections 7.6, 7.7, 8 and 9 of `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`, and ADRs 0046 and 0049. First check that CI on `main` is green and tell me what has changed since the handoff. Then ask me the open questions under "Decide with the user while planning", and write the plan for Phase 8a, the server side. Do not push or open a PR without asking.
