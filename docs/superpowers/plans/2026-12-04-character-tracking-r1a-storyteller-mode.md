# Character Tracking R1a — Storyteller Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Present campaign play as **Game** or **Storyteller**, lock the Play Mode after the first accepted turn, and stop Game Trackers from reaching, being requested by or being changed by Storyteller turns.

**Architecture:** Game and Storyteller are presentations of the existing turn-control styles; stored enum values do not change (D13). The lock lives in the single campaign-update path (D40). Trackers are turned off by a new frozen protocol `story-only-v2`: its system supplement says trackers are inactive, the context planner drops them, continuity review ignores them, and the commit leaves stored trackers unchanged. Jobs frozen under `story-only-v1` replay exactly as before (D27). The shared story output contract and the provider JSON schema are **not** changed (user decision, 2026-12-04).

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL migrations, Vitest unit and integration suites, Playwright e2e, the legacy Nexus/Story clients (`apps/web`) and web-next (`apps/web-next`).

**Spec:** [docs/superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md](../specs/2026-11-30-character-tracking-and-cast-generation-design.md) — §8 "Game vs Storyteller modes", D13, D16, D27, D30, D31, D40.

## Release sequence

Tracking R1 is split into four plans shipped as two releases (user decision, 2026-12-04). Each release is a rollback boundary (D50).

| Release | Plan | Contents |
| --- | --- | --- |
| **R1 release 1** | **R1a — Storyteller mode (this plan)** | Game/Storyteller presentation, Play Mode lock (D40), Game Trackers off in Storyteller via `story-only-v2` (D27), Storyteller prompts carry no game data (D16) |
| R1 release 2 | R1b — Starting Character tracking | Situation Observations and State Edits for the Starting Character, profile-edit proposals, status and structured appearance writers, cast row at creation and backfill, turn point-of-view id writer, cast archive v6 writer |
| R1 release 2 | R1c — Point-of-view context | Context selection by point-of-view id, dated situation block outside the Supporting Character budget (also with Story Memory off), "you" resolution. Writes no new identifier; see [Ruling 1](2026-12-05-character-tracking-r1c-point-of-view-context.md) |
| R1 release 2 | R1d — Character tracking setting | One *Off / Track characters / Track and use in story* setting, new defaults (D24, D25, D32, D38), campaign creation and settings UI, minimal Characters workspace additions |

R1b–R1d are written after this plan, against the code as it then stands.

## Global Constraints

- Stored turn-control values stay `action_only`, `flexible_action`, `flexible_scene`. Game = `action_only` or `flexible_action`; Storyteller = `flexible_scene` (D13).
- Play Mode copy: **Game** and **Storyteller**. Game's sub-choice: **Action only** and **Flexible**. The turn input keeps the names **Action** and **Story Direction** (D30). Campaign trackers are shown as **Game trackers** (D31).
- Lock rule (D40): once the campaign's active turn number is greater than 0, a change between Game and Storyteller is refused with `play_mode_locked`. A change between `action_only` and `flexible_action` stays allowed. Existing campaigns lock in their current mode; history is unchanged.
- `story-only-v2` is the only Story Direction protocol new jobs freeze. `story-only-v1` jobs still execute, still receive trackers in context and still apply `tracker_updates` at commit.
- Never delete stored stats, triggers or trackers. Storyteller hides them; switching a campaign to Game (only possible before the first turn) shows them again.
- Storyteller prompts carry no stats, triggers, trackers, assessments or mechanics (D16). This plan covers the story turn, choice repair, continuity review, cast discovery and character Organize. The point-of-view block is covered in R1c; Flesh out and photos in R3/R4.
- New migration number: `0143` (latest on main is `0142_campaign_character_matching.sql`). Down migrations refuse when data would be lost.
- Rolling deploys are not supported for this release; replace every API and worker node together ([deployment runbook](../../runbooks/deployment.md)).
- Glossary per [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md): Play Mode, Game, Storyteller, Game Tracker, Starting Character.
- Unit tests: `pnpm vitest run <files>`. Integration tests: `pnpm vitest run --config vitest.integration.config.ts <files>` (needs the local integration Postgres). Plain `pnpm vitest run` also collects integration and e2e files; always name the files or use `tests/unit`.
- Doc links to files outside `docs/` use full GitHub URLs (`https://github.com/cmacnichol/infinite-quest-nexus/blob/main/...`); `pnpm --dir docs build` fails on dead relative links.

## Review Focus

1. **A Story Direction job queued under `story-only-v1` before the deploy and claimed after it** — the person expects the turn to complete exactly as before, trackers included. Pinned in Task 3.
2. **Saving the current-state form, or a character, in a Storyteller campaign** — hidden stats, triggers and trackers must be sent back unchanged, never emptied. Pinned in Task 6.
3. **Switching Action only ↔ Flexible after the first turn** — must still save; only Game ↔ Storyteller is locked. Pinned in Task 1.
4. **A `story-only-v2` provider reply with malformed `tracker_updates`** (strings, missing names) — today `applyCampaignTrackerUpdates` can fail the turn; under v2 the updates are ignored, so the turn must be accepted. Pinned in Task 3.
5. **Regenerating a Storyteller turn after the deploy** — the replacement freezes v2 and keeps the replaced turn's base trackers. Pinned in Task 3.

---

### Task 1: Play Mode rule and the D40 lock

**Files:**
- Modify: `packages/contracts/src/campaign-generation-policy.ts`
- Modify: `packages/client-core/src/characters/field-policy.ts:24-26` (`playModeForTurnControl` delegates to the new contract function)
- Modify: `packages/database/src/world-repository.ts:1355-1420` (`updateCampaign`)
- Modify: `packages/application/src/world-campaign/types.ts:80-98`, `packages/application/src/world-campaign/errors.ts`
- Modify: `services/api/src/world-campaign-application-adapter.ts:55-80`
- Test: `tests/unit/campaign-generation-policy.test.ts`, `tests/integration/world-campaign-repository.integration.test.ts`

**Interfaces:**
- Produces, in `campaign-generation-policy.ts`:

```ts
export type PlayMode = "game" | "storyteller";
export function playModeOfTurnControlStyle(style: CampaignTurnControlStyle): PlayMode; // flexible_scene → "storyteller", else "game"
export function changesPlayMode(from: CampaignTurnControlStyle, to: CampaignTurnControlStyle): boolean;
export function playModeLocked(activeTurnNumber: number): boolean; // activeTurnNumber > 0
```

- Produces failure reason `"play_mode_locked"` with details `{ campaignId, turnControlStyle, activeTurnNumber }`, mapped to the `conflict` kind (HTTP 409). Message: `Play Mode can't change after the first turn. Action only and Flexible can still be switched.`
- client-core's existing `PlayMode` type and `playModeForTurnControl` keep their names and now re-export or call the contract versions.

- [ ] **Step 1: Write the failing tests.**
  - Unit `playModeOfTurnControlStyle maps the three styles`: `action_only` and `flexible_action` → `"game"`, `flexible_scene` → `"storyteller"`.
  - Unit `changesPlayMode is true only across Game and Storyteller`: `(action_only, flexible_action)` false; `(flexible_action, flexible_scene)` true; `(flexible_scene, action_only)` true.
  - Unit `playModeLocked`: `0` → false, `1` → true.
  - Integration, in `world-campaign-repository.integration.test.ts`:
    - `refuses a Game to Storyteller change after the first accepted turn` — campaign with `active_turn_number = 1`, valid fences, request `flexible_scene`; expect failure reason `play_mode_locked` and the stored style unchanged.
    - `refuses a Storyteller to Game change after the first accepted turn` — same with `flexible_scene` → `flexible_action`.
    - `allows Action only to Flexible after the first accepted turn` — `action_only` → `flexible_action` with fences succeeds and records `campaign_turn_control_style_changed`.
    - `allows a Play Mode change before the first turn` — `active_turn_number = 0`, `flexible_action` → `flexible_scene` succeeds.
    - `checks the lock before the fences` — locked campaign, no fences sent; expect `play_mode_locked`, not `turn_control_style_fence_required`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-generation-policy.test.ts` and `pnpm vitest run --config vitest.integration.config.ts tests/integration/world-campaign-repository.integration.test.ts`. Expected: the new cases FAIL (functions missing; the locked changes succeed).
- [ ] **Step 3: Implement.** Add the three functions. In `updateCampaign`, right after `changingTurnControlStyle` is computed: when `changesPlayMode(current, requested) && playModeLocked(current.active_turn_number)`, return `failure("play_mode_locked", …)`. Add the reason to the type union, leave it out of the `STALE`/`INVALID` sets so it maps to `conflict`, and add the message to the adapter switch.
- [ ] **Step 4: Run** the same commands. Expected: PASS.
- [ ] **Step 5: Commit** `feat(campaign): lock Play Mode after the first accepted turn`.

### Task 2: The `story-only-v2` protocol and its writers

**Files:**
- Modify: `packages/contracts/src/campaign-generation-policy.ts:16-25`
- Modify: `packages/story-engine/src/story-only-prompt.ts`
- Create: `database/migrations/0143_story_only_v2.sql`
- Modify: `packages/database/src/generation-repository.ts:385-395`, `packages/database/src/prompt-repository.ts:300-305`, `services/runtime/src/campaign-cast-context-preview.ts:92`, `scripts/benchmark-story-only.ts`
- Modify: `packages/database/src/generation-execution-repository.ts:1996-2010` and `services/runtime/src/generation-executor-adapter.ts` (comments and any literal `story-only-v1` checks)
- Modify the migration lists in `tests/integration/migration-baseline.integration.test.ts`, `tests/integration/migration-baseline-adoption.integration.test.ts`, `tests/integration/campaign-cast-review-decisions-fresh.integration.test.ts`
- Modify: [story-only campaign policy](../../architecture/story-only-campaign-policy.md), [deployment runbook](../../runbooks/deployment.md), [campaign cast runbook](../../runbooks/campaign-cast.md) ("Other readers" paragraph, ~line 183)
- Test: `tests/unit/story-only-prompt.test.ts`, `tests/unit/campaign-generation-policy.test.ts`, `tests/integration/generation-repository.integration.test.ts`, a new `tests/integration/story-only-v2-migration.integration.test.ts`

**Interfaces:**
- Produces, in `campaign-generation-policy.ts`:

```ts
export const CURRENT_STORY_ONLY_PROTOCOL_VERSION = "story-only-v2" as const;
export const EXECUTABLE_STORY_ONLY_PROTOCOL_VERSIONS: readonly StoryOnlyProtocolVersion[] = ["story-only-v1", "story-only-v2"];
/** True when trackers are inactive for this frozen policy: Storyteller frozen under v2 or later. */
export function storytellerTrackersInactive(policy: GenerationPolicySnapshot | null): boolean;
```

  `EXECUTABLE_STORY_ONLY_PROTOCOL_VERSION` is removed; `generationPolicyRequiresProtocolUpgrade` becomes "story_only and protocol not in `EXECUTABLE_STORY_ONLY_PROTOCOL_VERSIONS`" (false for every value this schema parses; it stays as the hook for a later v3).
- Produces, in `story-only-prompt.ts`:

```ts
export function storyOnlyPromptSnapshot(version?: StoryOnlyProtocolVersion): StoryOnlyPromptSnapshot; // default CURRENT (v2)
export function currentStoryOnlyGenerationPolicy(): Extract<GenerationPolicySnapshot, { playMode: "story_only" }>; // version 1, flexible_scene, v2, v2 prompts
```

- The v1 supplement and choice-repair text stay byte-for-byte as today. The v2 supplement is the v1 supplement plus one final line, exactly: `Game trackers are inactive for this turn. Return tracker_updates as an empty array and do not mention trackers.` The v2 choice-repair text equals v1.
- Migration 0143 replaces `generation_jobs_generation_policy_valid` and `turns_generation_policy_valid` so `protocolVersion` may be `story-only-v1` or `story-only-v2` (all other clauses copied unchanged from `0133_baseline.sql`). Its down migration raises `story-only-v2 policies in use` when any job or turn stores v2, then restores the v1-only constraints.

- [ ] **Step 1: Write the failing tests.**
  - Unit `keeps the story-only-v1 prompt text byte-for-byte` — assert `sha256(storyOnlyPromptSnapshot("story-only-v1").systemSupplement)` equals the hash the current code produces (compute it once from today's code and paste it as a literal).
  - Unit `freezes a v2 supplement that marks Game trackers inactive` — the v2 supplement ends with the exact line above and its hash differs from v1's.
  - Unit `currentStoryOnlyGenerationPolicy freezes story-only-v2` and `generationExecutionProtocolIdentity differs between v1 and v2 policies`.
  - Unit `storytellerTrackersInactive` — `null` → false, legacy → false, story_only v1 → false, story_only v2 → true.
  - Unit `both protocol versions are executable` — `generationPolicyRequiresProtocolUpgrade` false for v1 and v2.
  - Integration `enqueues Story Direction jobs under story-only-v2` (generation-repository) — the stored `generation_policy.protocolVersion` is `story-only-v2`.
  - Integration `0143 accepts v2 policies and its down migration refuses while they exist` — insert a v2 job row: accepted after up; down raises `story-only-v2 policies in use`; after deleting the row, down succeeds and a v2 insert then fails the CHECK.
  - Unit (`tests/unit/portable-accepted-policy-metadata.test.ts`) `redacts a v2 runtime policy to story-only-v2 archive provenance`. This gives the Campaign Archive record of the new protocol value.
  - Update the three migration-list tests to end with `"0143_story_only_v2"`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/story-only-prompt.test.ts tests/unit/campaign-generation-policy.test.ts` and the integration files. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the constants and functions; make `storyOnlyPromptSnapshot` keep a frozen snapshot per version; replace the three literal policy constructions and the benchmark script's with `currentStoryOnlyGenerationPolicy()`; write migration 0143.
- [ ] **Step 4: Update the docs.**
  - Story-only policy record: v2 exists, what it changes, and that v1 jobs replay unchanged.
  - Deployment runbook: a new section "Tracking R1a: Storyteller mode", covering:
    - It is the first writer of `story-only-v2`, so it is a rollback boundary.
    - R0-or-later binaries read v2 and park v2 jobs as recoverable `generation_checkpoint_incompatible` rather than running them.
    - Down migration 0143 refuses while v2 data exists.
    - After a binary rollback the Play Mode lock is gone: older binaries allow Game ↔ Storyteller changes again. No data needs repair.
  - Campaign cast runbook: change "writers still emit v1 and the database CHECK constraints stay v1-only until R1" to say R1a writes v2 and 0143 widens the CHECKs.
- [ ] **Step 5: Run** the tests again, then `pnpm --dir docs build`. Expected: PASS, and the docs build reports no dead links.
- [ ] **Step 6: Commit** `feat(generation): freeze Story Direction jobs under story-only-v2`.

### Task 3: Storyteller commits leave trackers unchanged

**Files:**
- Modify: `packages/database/src/generation-execution-repository.ts:1617-1720` (the commit: `trackers`, `acceptedTrackerUpdateEvidence`)
- Test: `tests/integration/story-only-generation.integration.test.ts`, `tests/integration/generation-execution-repository.integration.test.ts`

**Interfaces:**
- Consumes: `storytellerTrackersInactive` (Task 2).
- Produces log event `story_only_tracker_updates_ignored` (`logger.warn`) with `{ jobId, campaignId, updateCount }`, emitted only when a v2 job's story carries one or more `tracker_updates`.

- [ ] **Step 1: Write the failing tests.**
  - Integration `a story-only-v2 turn leaves trackers, stats and triggers unchanged even when the provider returns tracker_updates` — stored trackers `[{ id: "west-door", name: "west door", value: "closed", … }]`, provider story with `tracker_updates: [{ name: "west door", value: "open" }]`. Expect `campaign_state.trackers` and the turn's `private.trackers` still `closed`. Expect no `acceptedTrackerUpdateEvidence` in the turn's private data.
  - Integration `ignores malformed tracker_updates under story-only-v2` — the provider returns `tracker_updates: [{ value: 3 }]`. Expect the turn accepted and trackers unchanged.
  - Integration `still applies tracker_updates for a job frozen under story-only-v1` — insert a queued job whose frozen policy is v1 (build it from `storyOnlyPromptSnapshot("story-only-v1")`). Expect the tracker changed to `open`, exactly as today.
  - Integration `a Game turn still applies tracker_updates` (legacy policy).
  - Integration `a v2 replacement keeps the replaced turn's base trackers` — regenerate a Storyteller turn. Expect the new turn's private trackers equal `base_state_private.trackers`.
  - Change the existing case at `story-only-generation.integration.test.ts:225-230`: new jobs are v2, so it now expects the tracker unchanged. Keep a v1 variant covered by the third case above.
- [ ] **Step 2: Run** `pnpm vitest run --config vitest.integration.config.ts tests/integration/story-only-generation.integration.test.ts tests/integration/generation-execution-repository.integration.test.ts`. Expected: the v2 cases FAIL.
- [ ] **Step 3: Implement.** Parse the job's frozen policy once. When `storytellerTrackersInactive(policy)`, set `trackers = trackerBase` without calling `applyCampaignTrackerUpdates`, omit `acceptedTrackerUpdateEvidence`, and log the event when `story.tracker_updates.length > 0`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(generation): keep Game trackers unchanged on Storyteller turns`.

### Task 4: Storyteller prompts carry no game data

**Files:**
- Modify: `services/runtime/src/generation-context-planner.ts:27-46, 187-205` (new trailing parameter `trackersInactive = false`)
- Modify: `services/runtime/src/generation-executor-adapter.ts` (both `planGenerationPromptContext` calls, ~2843 and ~2890, and the continuity review build)
- Modify: `packages/story-engine/src/continuity-review.ts:14-32` (`buildContinuityReviewInput` gains `trackersInactive?: boolean`)
- Modify: `services/runtime/src/story-continuity-review-adapter.ts`
- Modify: `services/runtime/src/campaign-cast-context-preview.ts:99` (passes the flag for Storyteller campaigns)
- Modify: `services/runtime/src/provider-character-organization-adapter.ts:385-430` (Organize)
- Test: `tests/unit/generation-context-planner.test.ts`, `tests/unit/story-continuity-review.test.ts`, a new `tests/unit/storyteller-game-data-exclusion.test.ts`, `tests/integration/story-only-generation.integration.test.ts`

**Interfaces:**
- Consumes: `storytellerTrackersInactive` (Task 2), `playModeOfTurnControlStyle` (Task 1).
- `fictionSafeAuthority(value, trackersInactive)`: when true, every `trackers` key is dropped, not filtered.
- `buildContinuityReviewInput({ …, trackersInactive: true })` sets the projected `tracker_updates` to `[]` and counts every tracker field as excluded.
- Organize in a campaign whose style is `flexible_scene` sends `rpgStats: []` and `defaultTriggers: []` to the provider. It then merges the organized fiction fields back onto the stored mechanics, so Organize never changes stats, triggers or trackers in a Storyteller campaign.

- [ ] **Step 1: Write the failing tests.** Use one sentinel per game function in the fixtures (`SENTINEL_STAT_STRENGTH_17`, `SENTINEL_TRIGGER_AMBUSH`, `SENTINEL_PENDING_EVENT_FLOOD`, `SENTINEL_TRACKER_WEST_DOOR`), placed in campaign state (stats, event and pending event triggers, trackers), the Starting Character's profile (`rpgStats`, `defaultTriggers`) and world mechanics. The RPG assessment stage is already disabled for `story_only` (`generationStagePolicy`); assert that no assessment request is made.
  - Unit `the planner drops trackers when trackersInactive` — fiction-safe, non-numeric trackers kept when false, absent from `authorityContext.currentContinuity` when true.
  - Unit `continuity review projects no tracker_updates when trackers are inactive`.
  - Unit (`storyteller-game-data-exclusion.test.ts`), one case per prompt. Each builds the provider request through its real builder and asserts that no sentinel appears in the serialized request:
    - `story turn`: legacy and Story Memory routes under the v2 policy;
    - `choice repair`;
    - `continuity review`;
    - `cast discovery`: the discovery request built from a snapshot whose Starting Character profile carries the stat and trigger sentinels;
    - `character Organize`: the Organize provider input for a `flexible_scene` campaign.
  - Integration `a Storyteller turn's recorded provider request contains no game data` — run one v2 turn and scan the persisted request payload (or the captured fake-provider request) for the four sentinels.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/storyteller-game-data-exclusion.test.ts tests/unit/story-continuity-review.test.ts tests/unit/generation-context-planner.test.ts`. Expected: FAIL on trackers (stats and triggers already pass; keep those assertions as regression guards).
- [ ] **Step 3: Implement.** Thread `trackersInactive = storytellerTrackersInactive(generationPolicy)` from the executor into the planner and the continuity review. In Organize, read `turn_control_style` with the other campaign columns and blank the mechanics for `flexible_scene`. If cast discovery or choice repair turn out to leak a sentinel, fix it at its builder and name the fix in the report.
- [ ] **Step 4: Run** the unit files and `pnpm vitest run --config vitest.integration.config.ts tests/integration/story-only-generation.integration.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(generation): keep game data out of every Storyteller prompt`.

### Task 5: Game / Storyteller in settings and campaign creation

**Files:**
- Create: `packages/client-core/src/play-mode.ts` (exported from the package index)
- Modify: `apps/web/public/index.html:232-237, 716-720, 1009-1014`, `apps/web/src/nexus.js:170-185` and the settings save path that sends `turnControlStyle`
- Modify: `apps/web/public/story.html:629-635`, `apps/web/src/story.js` (profile default)
- Modify: `apps/web-next/src/app-shell.ts:85-90`, `apps/web-next/src/preferences/profile-editor.ts:60-75`, `apps/web-next/src/settings/campaign-fields.ts:88-90`, `apps/web-next/src/settings/campaign-editor.ts:195-210`
- Test: a new `tests/unit/play-mode-presentation.test.ts`, `tests/unit/web-next-campaign-editor.test.ts`; update the e2e files that assert the old labels (`tests/e2e/legacy-ui-accessibility.e2e.test.ts`, `tests/e2e/settings-campaign-parity.e2e.test.ts`, `tests/e2e/story-only-new-ui.e2e.test.ts`, `tests/e2e/quiet-leaf-story.e2e.test.ts`)

**Interfaces:**
- Consumes: `playModeOfTurnControlStyle`, `changesPlayMode`, `playModeLocked` (Task 1).
- Produces:

```ts
export type PlayModeOption = { value: CampaignTurnControlStyle; label: string; disabled: boolean };
export const PLAY_MODE_FIELD_LABEL = "Play Mode";
export const PLAY_MODE_NOTE = "Game uses Action turns, stats and Game trackers. Storyteller continues the story from your directions; stats and Game trackers are kept but not used.";
export const PLAY_MODE_LOCKED_NOTE = "Play Mode can't change after the first turn. Action only and Flexible can still be switched.";
export function playModeOptions(input: { current: CampaignTurnControlStyle | null; activeTurnNumber: number; includeActionOnly: boolean }): PlayModeOption[];
```

  - Labels: with `includeActionOnly`, the options are `Game — Action only`, `Game — Flexible` and `Storyteller`; without it, `Game` (`flexible_action`) and `Storyteller`.
  - When locked, options in the other Play Mode are `disabled: true`.
  - `current: null` (new campaign or a user default) is never locked.
- Copy changes: the label "Turn input style" / "Default turn controls" / "Default turn-control style" becomes **Play Mode** (campaign) or **Default Play Mode for new campaigns** (user profile). Composer input-mode buttons keep **Action** / **Story Direction**.
- The Nexus campaign settings select and the web-next campaign settings select render disabled options plus `PLAY_MODE_LOCKED_NOTE` when locked. If the server still returns `play_mode_locked` (stale page), show the message and reload the campaign.

- [ ] **Step 1: Write the failing tests.**
  - Unit `playModeOptions offers Game and Storyteller` (both shapes of the labels above).
  - Unit `locks the other Play Mode after the first turn` — `{ current: "flexible_scene", activeTurnNumber: 2, includeActionOnly: true }`: both Game options disabled and Storyteller enabled. With `current: "action_only"`, Storyteller is disabled and both Game options are enabled.
  - Unit `a new campaign is never locked`.
  - Unit (web-next campaign editor) `renders the Play Mode field with the locked note when the campaign has turns` and `sends action_only → flexible_action after turn 1`.
  - e2e updates: the label assertions follow the new copy; add one Nexus check that a campaign with a turn shows the locked note.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/play-mode-presentation.test.ts tests/unit/web-next-campaign-editor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `play-mode.ts`, then render every listed select from `playModeOptions`.
- [ ] **Step 4: Run** the unit files, then `pnpm exec playwright test tests/e2e/settings-campaign-parity.e2e.test.ts tests/e2e/story-only-new-ui.e2e.test.ts tests/e2e/legacy-ui-accessibility.e2e.test.ts tests/e2e/quiet-leaf-story.e2e.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): present Play Mode as Game or Storyteller and show the lock`.

### Task 6: Hide game data in Storyteller campaigns without deleting it

**Files:**
- Modify: `packages/client-core/src/campaign-state-editor.ts`
- Modify: `apps/web/public/story.html:325-335, 370-410`, `apps/web/src/story-state-editor.js:175-190`, `apps/web/src/story.js` (state editor tabs, the protagonist "RPG Statistics & Trackers" section)
- Modify: `apps/web/src/nexus.js` (campaign-mode character dialog: `#characterStats` / `#characterTrackers` sections, ~2940-3300 and ~8140-8175)
- Modify: `apps/web-next/src/campaign-editor-page.ts:80-90, 175-190`, `apps/web-next/src/campaign-editor-model.ts:95-100`, `apps/web-next/src/story-player-view.ts:855-870`
- Test: a new `tests/unit/campaign-state-editor.test.ts`, `tests/unit/web-next-campaign-editor.test.ts`, `tests/unit/story-player-ui.test.ts`, `tests/unit/management-ui.test.ts` (covers the Nexus `#characterTrackers` section)

**Interfaces:**
- Consumes: `playModeOfTurnControlStyle` (Task 1).
- Every Storyteller save carries stats, triggers and trackers back from the loaded state, unchanged. No client sends an empty list in place of a hidden one.
- Visible copy: tracker lists and tabs are titled **Game trackers**. In Storyteller campaigns, where a hidden section used to be, show: `Stats and Game trackers are kept but not used in Storyteller campaigns.`

- [ ] **Step 1: Write the failing tests.**
  - Unit `the Storyteller state editor hides stats, triggers and Game trackers` and `its save payload repeats the stored values unchanged` (client-core).
  - Unit `a Game campaign still shows Game trackers` with the new title.
  - Unit (web-next) the same pair for the campaign editor's state form and the story player's state inspector.
  - Unit (Nexus) `campaign-mode character dialog hides the stats and Game trackers sections for a Storyteller campaign and saves them unchanged`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-state-editor.test.ts tests/unit/web-next-campaign-editor.test.ts tests/unit/story-player-ui.test.ts tests/unit/management-ui.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** — gate each section on `playModeOfTurnControlStyle(campaign.turnControlStyle) === "storyteller"`; hide with the `hidden` attribute (check any CSS `display` rule does not override `[hidden]`, as happened in Phase 4a); rename the visible "Trackers" labels.
- [ ] **Step 4: Run** the same tests, then `pnpm vitest run tests/unit` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): hide stats and Game trackers in Storyteller campaigns`.
