# Character Tracking R1b — Starting Character Tracking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track the Starting Character's current situation like every other Cast member, send lasting story changes to authored characters into review instead of dropping them, let users set status and structured appearance, and record a Point-of-View Character id on every accepted turn.

**Architecture:** This plan adds the first writers for shapes the R0 and Phase 2 reader releases already parse, archive and import. It adds no new persisted shape, so no reader release is needed first:
- **Cast row and turn id.** Every campaign gets its cast state and Starting Character cast row when it is created; migration `0144` backfills the rest. The generation commit writes `turns.pov_character_id`, which is always the Starting Character's cast id until Phase 8 ships switching.
- **Profile Edit Proposals.** Lasting changes the story reports for authored characters become pending review details on a resolved discovery candidate, with reason `profile_edit_proposal`. Applying one saves through that character's authored-profile authority.
- **State Edits.** These reuse the cast `override` command, which already reads every tracked field.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL migrations, Vitest unit and integration suites, Playwright e2e, the legacy Nexus/Story clients (`apps/web`) and web-next (`apps/web-next`).

**Spec:** [docs/superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md](../specs/2026-11-30-character-tracking-and-cast-generation-design.md):
- §7A, with D1, D9, D21, D34, D42, D43, D49 and D50.
- The R1-owned rows of §7.4 in the [character editor redesign](../specs/2026-12-02-character-editor-redesign-design.md).
- [ADR 0046](../../architecture/0046-point-of-view-character-per-turn.md).

## Release sequence

R1b, R1c and R1d ship together as **R1 release 2**, a rollback boundary (D50). R1a shipped as release 1.

User decisions (2026-12-04):
- **Status and structured appearance are written only by user edits in R1b.** Discovery starts reporting them with the next discovery prompt version (Phase 7a or R2), because a new prompt identifier would need a reader release first.
- **Profile Edit Proposals cover both authored origins**, the Starting Character and Starting Cast Characters (D43).

## Global Constraints

- **No new persisted shapes.** Every value this plan writes must already be accepted by the deployed readers. Specifically:
  - cast commands: `observe`, `override`, `clear_override` and `edit_authored_profile`;
  - cast archive format v6;
  - Campaign Archive payload v6;
  - `turns.pov_character_id`;
  - free-text candidate `reason`;
  - review disposition `confirm`;
  - profile edit source `manual`.

  Do not add an enum value, a command kind, a table or a discovery prompt identifier.
- **Starting Character Observations** may target only `CAST_POV_SITUATION_FIELDS` (`state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status`), as in [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md) "Observation". Its stable fields stay owned by the campaign character profile (`campaigns.character_profile`).
- **Profile Edit Proposal** is the review item for a lasting change on a character with an authored profile. Its candidate `reason` and its pending-detail `reason` are both exactly `profile_edit_proposal`. Applying one is the existing review action `confirm`. Dismissing one is the existing `dismiss`.
- **Lasting fields:**
  - For the Starting Character, every `castFieldSchema` field except the four situation fields.
  - For a Starting Cast Character, a field for which `isSeededFixedCandidateHidden(campaignProfile, field)` is true.
  - `appearance.description` maps to the authored path `appearance.otherVisualDetails` (D51). Every other lasting cast field maps to the authored path of the same name.
- **Error codes:**
  - The Starting Character keeps `cast_starting_character_fixed` for name, aliases and ignore.
  - It keeps `cast_protagonist_read_only` for any other non-situation field, so its State Edits accept only the five situation fields.
  - Situation-detail `accept`/`confirm` on the Starting Character stays refused; that belongs to redesign Phase 3. Only Profile Edit Proposals may be confirmed.
- **Status:** values are `alive`, `dead`, `missing` and `departed` (`CAST_STATUS_VALUES`). A user State Edit may set any value, including reverting from `dead`; the user is the reviewer (D49).
- **New migration number: `0144`.** The latest on main is `0143_story_only_v2.sql`. Its down migration leaves backfilled data in place; the R0 readers already read it.
- **Rollout:** rolling deploys are not supported for release 2. Replace every API and worker node together. The first writer is a rollback boundary ([deployment runbook](../../runbooks/deployment.md), [campaign cast runbook](../../runbooks/campaign-cast.md#character-tracking-r0-readers)).
- **Unchanged by this plan:**
  - the story output contract, the provider JSON schema and every discovery prompt;
  - R1a's Storyteller rules, so no game data reaches any prompt this plan touches (D16).
- **Commands:**
  - Unit tests: `pnpm vitest run <files>`.
  - Integration tests: `pnpm vitest run --config vitest.integration.config.ts <files>`. They need the local integration Postgres.
  - Always name the files, or use `tests/unit`.
- **Docs:** links to files outside `docs/` use full GitHub URLs; `pnpm --dir docs build` fails on dead relative links.

## Review Focus

1. **A campaign imported from a pre-R0 archive.** It has no cast rows and only null turn ids, and the player then accepts a turn. The person expects the turn to commit, the Starting Character row to be created, and every earlier turn to get the Starting Character's id. Pinned in Task 2.
2. **A story passage that restates a Starting Cast Character's existing authored value.** The person expects no review item, because nothing changed. Pinned in Task 3.
3. **A Profile Edit Proposal whose source turn is later rewound or corrected.** The person expects the proposal to leave the inbox and an Apply sent from a stale page to fail with `cast_revision_conflict`. Pinned in Task 4.
4. **A State Edit on the Starting Character's `story.background`.** The person expects a refusal with `cast_protagonist_read_only`, not a silently stored override. Pinned in Task 5.
5. **Branching a campaign at turn N after R1b.** The person expects the branch's turns to carry the branch's own Starting Character cast id, and the branch's inbox to keep the proposals from turns up to N. Pinned in Task 7.

---

### Task 1: Starting Character cast row at campaign creation and migration 0144

**Files:**
- Modify: `packages/database/src/campaign-cast-repository.ts:64-70`. Export the row creation as `ensureStartingCharacterCastRow`.
- Modify: `packages/database/src/world-repository.ts:1215-1300` (`createCampaign`).
- Create: `database/migrations/0144_starting_character_cast_rows.sql`. Put the `-- Up Migration` and `-- Down Migration` sections in the one file, as `0143_story_only_v2.sql` does.
- Modify: the migration lists in `tests/integration/migration-baseline.integration.test.ts`, `tests/integration/migration-baseline-adoption.integration.test.ts` and `tests/integration/campaign-cast-review-decisions-fresh.integration.test.ts`.
- Test: `tests/integration/world-campaign-repository.integration.test.ts`; create `tests/integration/starting-character-cast-rows-migration.integration.test.ts`.

**Interfaces:**
- Produces: `ensureStartingCharacterCastRow(client: DatabaseClient, scope: CastScope): Promise<string>`. It creates `campaign_cast_state` and the protagonist row when they are missing (the same SQL `initialize` runs today) and returns the Starting Character's cast id. `initialize` calls it.

- [ ] **Step 1: Write the failing tests.**
  - `world-campaign-repository`: `createCampaign creates the cast state and the Starting Character cast row`. After `createCampaign`, exactly one `campaign_cast_characters` row has `origin->>'kind'='protagonist'`, with `selectedCharacterId` equal to the campaign's `selected_character_id`, and `campaign_cast_state` has one row.
  - The migration test, using the pattern of `story-only-v2-migration.integration.test.ts`:
    - `0144 backfills the cast state and Starting Character row for campaigns without them` (seed a campaign with neither, migrate up, assert both).
    - `0144 fills null turn Point-of-View ids with the Starting Character's cast id and keeps non-null ids`.
    - `0144 is idempotent when the rows already exist`.
    - `0144 down leaves the backfilled rows and ids in place`.
- [ ] **Step 2: Run** `pnpm vitest run --config vitest.integration.config.ts tests/integration/world-campaign-repository.integration.test.ts tests/integration/starting-character-cast-rows-migration.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Function:** add `ensureStartingCharacterCastRow`, and call it from `createCampaign` inside the same transaction, after the campaign insert.
  - **Up migration:** insert the missing `campaign_cast_state` rows. Insert the missing protagonist rows with `first_observed_turn` 0 and `origin = {"kind":"protagonist","selectedCharacterId": campaigns.selected_character_id}`. Then run `UPDATE turns SET pov_character_id = <that row id> WHERE pov_character_id IS NULL`.
  - **Down migration:** a comment-only no-op explaining that R0 reads both shapes.
  - **Migration lists:** add `0144_starting_character_cast_rows` to the three list tests.
- [ ] **Step 4: Run** the same tests and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cast): create the Starting Character cast row with every campaign`.

### Task 2: Every accepted turn records its Point-of-View Character id

**Files:**
- Modify: `packages/database/src/generation-execution-repository.ts:1706-1716` (the turn insert).
- Test: `tests/integration/generation-execution-repository.integration.test.ts`.

**Interfaces:**
- Consumes: `ensureStartingCharacterCastRow` (Task 1).

- [ ] **Step 1: Write the failing tests.**
  - `a committed turn records the Starting Character's cast id as pov_character_id`.
  - `a replacement (regenerated) turn records the same id`.
  - `committing in a campaign without cast rows creates the Starting Character row and fills every earlier null pov_character_id in that campaign` (Review Focus 1). Delete the campaign's cast rows and null the turn ids before claiming.
  - `turns in other campaigns are untouched`.
- [ ] **Step 2: Run** `pnpm vitest run --config vitest.integration.config.ts tests/integration/generation-execution-repository.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Before the insert, `const povCharacterId = await ensureStartingCharacterCastRow(client, scope)`.
  - Add `pov_character_id` to the insert.
  - Then run `UPDATE turns SET pov_character_id=$1 WHERE campaign_id=$2 AND owner_user_id=$3 AND pov_character_id IS NULL`. ADR 0046 requires this: an R0 node may have accepted turns after a binary rollback.
- [ ] **Step 4: Run** the same file, then `tests/integration/campaign-cast-generation.integration.test.ts` and `tests/integration/story-only-generation.integration.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(generation): record the Point-of-View Character on every accepted turn`.

### Task 3: Discovery tracks the Starting Character's situation and proposes lasting changes

**Files:**
- Create: `packages/domain/src/campaign-cast-profile-proposals.ts`.
- Modify: `packages/database/src/campaign-cast-discovery-publication.ts:86-185` (the accepted-candidate loop).
- Test: create `tests/unit/campaign-cast-profile-proposals.test.ts`; `tests/integration/campaign-cast-discovery.integration.test.ts`.

**Interfaces:**
- Produces, in `campaign-cast-profile-proposals.ts`:

  ```ts
  export const PROFILE_EDIT_PROPOSAL_REASON = "profile_edit_proposal";
  export type AuthoredSubject = { origin: CastOrigin; campaignProfile?: CharacterProfile | undefined };
  export function isLastingFieldFor(subject: AuthoredSubject, field: CastField): boolean;
  export function authoredPathForCastField(field: CastField): CastAuthoredPath; // appearance.description → appearance.otherVisualDetails
  export function partitionAuthoredObservations<T extends { field: CastField; value: string }>(subject: AuthoredSubject, observations: readonly T[], currentValue: (field: CastField) => string | undefined): { observe: T[]; propose: T[] };
  ```

  `propose` drops an observation whose trimmed value equals the current authored value, compared case-insensitively.

- [ ] **Step 1: Write the failing tests.**
  - Unit:
    - `the Starting Character observes only situation fields and proposes every other field`;
    - `a Starting Cast Character proposes fixed fields that have an authored value and observes the rest`;
    - `Discovered and Added Characters observe everything`;
    - `a proposal equal to the current authored value is dropped` (Review Focus 2);
    - `appearance.description maps to appearance.otherVisualDetails`.
  - Integration (`campaign-cast-discovery`):
    - `a discovery result for the Starting Character stores state.location as an Observation and story.background as a pending profile_edit_proposal detail`. The candidate row has `reason='profile_edit_proposal'`, `status='pending'`, and a `resolution_receipt` whose `pendingObservations` reasons are all `profile_edit_proposal`.
    - `a Starting Cast lasting change becomes a proposal instead of a hidden Observation`.
    - `the Starting Character's authored profile is unchanged after publication`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-cast-profile-proposals.test.ts` and `pnpm vitest run --config vitest.integration.config.ts tests/integration/campaign-cast-discovery.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In publication, after the character id is known, split `eligibleObservations` with `partitionAuthoredObservations`. The current value comes from the protagonist's `campaigns.character_profile`, or from the seeded character's `campaignProfile` via `authoredPathForCastField`.
  - Only `observe` goes into the `observe` commands.
  - When `propose` is non-empty, insert one `campaign_cast_discovery_candidates` row:
    - `local_key`: the candidate's `localKey`;
    - `reason`: `profile_edit_proposal`;
    - `proposal`: the candidate with `existingCharacterId` set to the character and `observations` set to `propose`;
    - `resolution_receipt`: `{ result: castCandidateResolutionSchema.parse({ character, revision, boundary, candidateId, observationIds: [], pendingObservations: propose.map((_, index) => ({ index, reason: PROFILE_EDIT_PROPOSAL_REASON })) }) }`.

    Use the same conflict rule as the unresolved insert.
  - Dismissed review targets stay filtered, as today.
- [ ] **Step 4: Run** the same tests, then `tests/integration/campaign-cast-review-decisions.integration.test.ts` and `tests/integration/campaign-cast-backfill.integration.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cast): propose lasting story changes to authored characters for review`.

### Task 4: Applying a Profile Edit Proposal saves through the profile authority

**Files:**
- Modify: `packages/database/src/campaign-cast-candidate-repository.ts:74-95` (details and `allowedActions`) and `:107-185` (`resolveDetail`).
- Modify: `packages/database/src/campaign-transfer-character-repository.ts:143-215`. Extract the profile write into `writeStartingCharacterProfile`.
- Modify: `packages/database/src/campaign-cast-repository.ts`. Export the fenced authored-edit workflow it uses at ~940-990 as `applyAuthoredProfileEditWithClient`, if it is not already callable.
- Test: `tests/integration/campaign-cast-review-decisions.integration.test.ts`, `tests/integration/campaign-cast-starting-character-rules.integration.test.ts`.

**Interfaces:**
- Consumes: `PROFILE_EDIT_PROPOSAL_REASON` and `authoredPathForCastField` (Task 3).
- Produces:
  - `writeStartingCharacterProfile(client: DatabaseClient, scope: CampaignScope, next: { name: string; profile: CharacterProfile }, editSource: "manual"): Promise<number>`. It returns the new `character_profile_revision`. `updateCampaignCharacterProfile` keeps its revision and generation checks and then calls it.
  - The review detail `allowedActions` for a `profile_edit_proposal` detail are `["dismiss", "confirm"]`, never `accept`.

- [ ] **Step 1: Write the failing tests.**
  - `confirming a Starting Character profile_edit_proposal writes the value into campaigns.character_profile`:
    - the profile revision increases by 1;
    - a `campaign_character_profile_edits` row has `edit_source='manual'`;
    - the detail disposition is `confirm`;
    - the candidate becomes `resolved`.
  - `confirming with confirmedValue saves the edited value`.
  - `confirming a Starting Cast proposal records edit_authored_profile on the mapped authored path`.
  - `accept on a profile_edit_proposal is refused with cast_invalid_request`.
  - `confirm on a Starting Character situation detail is still refused with cast_protagonist_read_only`.
  - `a proposal whose source turn was rewound no longer lists, and confirming it fails with cast_revision_conflict` (Review Focus 3).
  - `confirm is refused with cast_generation_active while a generation runs`.
- [ ] **Step 2: Run** `pnpm vitest run --config vitest.integration.config.ts tests/integration/campaign-cast-review-decisions.integration.test.ts tests/integration/campaign-cast-starting-character-rules.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `resolveDetail`, branch first on the pending detail's reason `profile_edit_proposal`.
  - **Allowed actions:** `dismiss` follows the existing path. `confirm` writes the value with `confirmedValue ?? observation.value`, after `validateCastFiction`. `accept` is `cast_invalid_request`.
  - **Starting Character:** read the current profile and set the mapped path, then call `writeStartingCharacterProfile`. Then refresh the cast with `initializeCastWithClient`.
  - **Starting Cast Character:** apply `edit_authored_profile` with `set: { [authoredPathForCastField(field)]: value }` through the trusted authored workflow.
  - **Unchanged:** keep the existing refusals for every other reason, including the R0 rule that newer tracked fields can only be dismissed.
- [ ] **Step 4: Run** the same tests and `tests/integration/campaign-cast-repository.integration.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cast): apply Profile Edit Proposals through the character's profile authority`.

### Task 5: State Edits for the Starting Character, status and structured appearance

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts:276-290` (`editCastCharacterSchema`) and `:64-70` (`castOverrideProfileSchema`).
- Modify: `packages/database/src/campaign-cast-repository.ts:880-905` (edit path) and `:940-975` (authored-profile path).
- Test: `tests/integration/campaign-cast-starting-character-rules.integration.test.ts`, `tests/integration/campaign-cast-portability.integration.test.ts`, `tests/unit/campaign-cast-contract.test.ts`.

**Interfaces:**
- Produces: the request schemas below. The HTTP route and the client router (Task 6) send exactly these.
  - `editCastCharacterSchema.setOverrides` accepts `castTrackedFieldSchema` keys.
  - `clearOverrides` accepts up to 21 `castTrackedFieldSchema` values.
  - A `state.status` value must be one of `CAST_STATUS_VALUES`.

- [ ] **Step 1: Write the failing tests.**
  - `the Starting Character accepts State Edits on state.location, state.condition, state.clothing, story.goals and state.status`. Each one projects with source `override`, with B1 precedence: a later story Observation replaces the edit.
  - `a Starting Character State Edit on story.background is refused with cast_protagonist_read_only and stores nothing` (Review Focus 4).
  - `name, aliases and ignored on the Starting Character still answer cast_starting_character_fixed`.
  - `status can be set on every origin and reverted from dead by the user`.
  - `an invalid status value is a 400`.
  - `Discovered and Added Characters accept structured appearance overrides (appearance.hair, appearance.eyes)`.
  - `a Starting Cast Character's structured appearance still saves through the authored-profile path`.
  - Portability: `a campaign with a Starting Character State Edit or a status override exports cast archive v6 and re-imports to the same projection`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Contracts:** widen the schemas.
  - **Starting Character edit path:** replace the blanket protagonist refusal in the edit path. Use the existing `cast_starting_character_fixed` check for name, aliases and ignored. Accept `setOverrides`/`clearOverrides` that are a subset of `CAST_POV_SITUATION_FIELDS`. Refuse anything else, `pinned` included, with `cast_protagonist_read_only`. Write `override`/`clear_override` commands as for other origins.
  - **Seeded characters:** keep their override allow-list and add `state.status` to it.
- [ ] **Step 4: Run** the same tests and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cast): State Edits for the Starting Character, status and structured appearance`.

### Task 6: Minimal UI in both clients

**Files:**
- Modify: `packages/client-core/src/characters/field-policy.ts:21`. Add `state.status` to the Starting Character situation paths.
- Modify: `packages/client-core/src/characters/profile-fields.ts`. Add a `state.status` select descriptor, label "Status", with the options Alive / Dead / Missing / Departed. Add the structured appearance fields for cast origins that have no authored profile.
- Modify: `packages/client-core/src/characters/sheet-changes.ts` (router; it uses `startingCharacterCastWrites`).
- Modify: every place that builds `CharacterPolicyContext` in `apps/web/src` and `apps/web-next/src`. Set `startingCharacterCastWrites: true`.
- Modify: `packages/client-web/src/cast-review-queue.ts` (`buildReviewQueue`) and the Nexus and web-next views that render its details.
- Test: `tests/unit/character-field-policy.test.ts`, `tests/unit/character-write-router.test.ts`, `tests/unit/cast-review-queue.test.ts`, `tests/unit/character-page-model.test.ts`.

**Interfaces:**
- Consumes: the Task 4 action set and the Task 5 request schemas.
- Copy:
  - The review item title is `Proposed profile change`.
  - Its buttons are **Apply to profile**, which sends `confirm`, and **Dismiss**.
  - The detail line reads `From turn N: "<quote>"`.

- [ ] **Step 1: Write the failing tests.**
  - `the Starting Character's situation fields and status are editable State Edits routed to cast-edit`.
  - `its stable fields still route to profile`.
  - `the status field offers exactly Alive, Dead, Missing and Departed`.
  - `an Added Character shows and routes appearance.hair as a cast-edit correction`.
  - `a profile_edit_proposal detail renders as Proposed profile change with Apply to profile and Dismiss and sends confirm`.
- [ ] **Step 2: Run** the four test files. Expected: FAIL.
- [ ] **Step 3: Implement.** The router splits a section save that mixes profile and cast fields into ordered writes, as it already does. Status renders in the Current situation section.
- [ ] **Step 4: Run** `pnpm vitest run tests/unit` and `pnpm check`, then `pnpm exec playwright test` for the character and review e2e files that cover these views. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): edit the Starting Character's situation and review profile proposals`.

### Task 7: Portability, glossary and rollback documentation

**Files:**
- Test: `tests/integration/campaign-cast-starting-character-archive.integration.test.ts`, `tests/integration/campaign-archive.integration.test.ts`, `tests/integration/campaign-cast-lifecycle.integration.test.ts` (branch).
- Modify: `docs/runbooks/campaign-cast.md` (new section "Character tracking R1b writers"), `docs/runbooks/deployment.md` (new section "Tracking R1 release 2"), `docs/architecture/0046-point-of-view-character-per-turn.md` (Status: the writer ships in R1b), `CONTEXT.md` (add **Profile Edit Proposal**).

- [ ] **Step 1: Write the failing tests.**
  - `a Campaign Archive of an R1b campaign carries turn Point-of-View ids as payload v6, and Starting Character State Edits and status overrides as cast v6, and re-imports with remapped ids`.
  - `branching at turn N gives the branch's turns the branch's Starting Character cast id and keeps proposals from turns up to N` (Review Focus 5).
  - `a pending profile_edit_proposal survives export and import`.
- [ ] **Step 2: Run** the three files. Expected: FAIL only where a writer-produced shape is not yet carried. If a test passes at once because the readers already carry it, keep it as a regression test and say so in the report.
- [ ] **Step 3: Fix any carry gap, then write the docs.**
  - **Docs content:**
    - what R1b writes;
    - that the first R1 release 2 writer is a rollback boundary;
    - that migration `0144` down leaves data in place;
    - what an R0 binary does with Profile Edit Proposals after a rollback: it lists them and can dismiss them, but cannot apply them.
  - **Glossary entry** in [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md):

    > **Profile Edit Proposal**: a lasting change the story reported for a character with an authored profile, held for review. Applying it saves through that character's profile; dismissing it leaves the profile unchanged.
  - **File handling:** `docs/` files use LF. `docs/runbooks/deployment.md` contains one cp1252 byte that must be preserved, so edit it with a byte-safe method.
- [ ] **Step 4: Run** the three files and `pnpm --dir docs build`. Expected: PASS.
- [ ] **Step 5: Commit** `docs(cast): document the R1b writers and rollback boundary`.
