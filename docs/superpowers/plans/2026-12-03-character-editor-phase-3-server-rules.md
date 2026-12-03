# Character Editor Redesign Phase 3: Starting Character Server Rules Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the blanket `cast_protagonist_read_only` refusal with action-level rules for the Starting Character: refuse what it can never do with `cast_starting_character_fixed`, and allow what the brief opens to it.

**Architecture:**
- The phase is split in two, because three of its allows write journal shapes that today's archive validator refuses, and Phase 2 added no readers for them.
- **Part 3a (Tasks 1–3)** needs nothing from tracking R1 and ships with Phase 2:
  - the validator and projection read the new Starting Character shapes;
  - lifecycle actions are refused with the new code;
  - field edits keep the old code for the compatibility window.
- **Part 3b (Tasks 4–7)** writes the new shapes. It starts only when tracking R1 and Part 3a are both deployed (a rollback boundary, D50).
- 3a also fixes a live bug. An Automatic match to the Starting Character already writes an attachment event that archive validation refuses (`campaign-cast-discovery-publication.ts:174-178` → `contracts/campaign-cast.ts:390`), so that campaign's export fails.

**Tech Stack:**
- TypeScript ESM and zod v4 (`packages/contracts`).
- Repositories in `packages/database`.
- Fastify routes in `services/api`.
- Vitest: unit and integration (`vitest.integration.config.ts`, local Postgres).

**Spec:**
- [Character editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md): §7.4, §7.5 (Automatic match undo) and §9 Phase 3.
- [ADR 0047](../../architecture/0047-one-campaign-character-editor.md).

## Global Constraints

- **Gate for Part 3b.** Do not start Task 4 until tracking R1 is deployed and Part 3a has shipped. Record the commit of each in the ledger before dispatching Task 4.
- **Archive version.** 3a ships in the same release as Phase 2: both are on the PR #224 branch, which is not yet merged. The new Starting Character shapes therefore raise the cast archive to the existing `formatVersion: 7` through `castArchiveNeedsV7`. Do not add v8. If Phase 2 has merged without 3a when Task 1 starts, stop and report NEEDS_CONTEXT.
- **Export byte identity.** An export with none of the new shapes keeps today's bytes and version.
- **Exact names:**

  | Item | Value |
  | --- | --- |
  | New refusal code | `cast_starting_character_fixed` (HTTP 422, no `editorDestination`) |
  | Old code, still emitted for the compatibility window | `cast_protagonist_read_only` (HTTP 422, with `editorDestination` to `/api/v1/campaigns/{id}/character-profile`) |
  | Situation fields | `CAST_POV_SITUATION_FIELDS` = `state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status` |

- **Which code a Starting Character refusal returns (ruling for this plan).** No client reads either code today; a grep of `apps` and `packages/client-core` finds none, and no request carries a client-version signal.
  - Actions the Starting Character can never take → `cast_starting_character_fixed`:
    - Remove and Restore;
    - Merge, on either side, including merge preview;
    - Promote and promotion preview;
    - Ignore;
    - a name or alias change through the cast (identity reassignment).
  - Every other refused Starting Character write keeps `cast_protagonist_read_only` with `editorDestination` for one release after 3b ships. Those writes belong to the profile authority until Phase 9.
- **What stays refused after 3b:**
  - Ignore and identity changes are refused at the validator, the repository and the route.
  - The Starting Character has no identity or seed event, so "detach of its identity" has nothing to target. Detach on the Starting Character is allowed only for an Automatic match attachment (Task 6).
- **Hotspot:** `packages/database/src/campaign-cast-repository.ts`. Run `get_risk` on it before Tasks 2, 4, 5 and 6.
- **Tests:**
  - unit tests: `pnpm vitest run <files>`;
  - integration tests: `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`;
  - docs: `pnpm --dir docs build`, which fails on dead links. Link outside `docs` with GitHub URLs.

## Review Focus

1. **Existing campaign that already holds an Automatic match on the Starting Character.** Its export fails today. After 3a, export must succeed as v7 and re-import must give the same projection. Pinned in Task 1.
2. **Each refused action on any other origin.** Remove, Merge, Promote, Ignore and identity edits on Discovered, Added and Starting Cast characters must behave exactly as before. Pinned in Task 2.
3. **A retracted situation fact on the Starting Character.** The projected situation must fall back to the next fact, or to unknown, exactly as for other characters. Restoring the fact brings it back. Pinned in Tasks 1 and 4.
4. **Undoing an Automatic match on the Starting Character.** The match's observations leave the projection, and the identity returns to review. Undoing it never touches the Starting Character's profile. Pinned in Task 6.
5. **Confirming a review item on a stable field of the Starting Character.** It must not write a cast override that the validator refuses. It is refused with `cast_protagonist_read_only` and `editorDestination`. Pinned in Task 5.

---

## Part 3a — readers and refusals (no R1 dependency)

### Task 1: Validator and projection read Starting Character retraction, match attachment, detach and pin

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts`:
  - validator at about :390 (attachment), :424 (retract/restore) and :510-515 (the `protagonistEvidence` rule);
  - `castArchiveNeedsV7` at about :318.
- Modify, only if a test shows it is needed: `packages/database/src/campaign-cast-repository.ts`, the projection at about :300-360.
- Test: `tests/unit/cast-starting-character-readers.test.ts` (new).
- Test: `tests/integration/campaign-cast-starting-character-archive.integration.test.ts` (new).

**Interfaces:**
- Produces:
  - a v7 journal may hold, on the Starting Character:
    - an event `attachment`;
    - `detach` of that attachment;
    - `retract_observation` and `restore_observation` of its turn facts;
    - `pin`.
  - `castArchiveNeedsV7(events)` returns true when any of those appear.
- Still refused on the Starting Character, at every version: `ignore`, `identity`, `remove`, `restore`, `merge` (either side), `create`, `seed_profile`, `edit_authored_profile`, `set_point_of_view_eligible`, and `override`/`clear_override` outside `CAST_POV_SITUATION_FIELDS`.

- [ ] **Step 1: Write the failing tests**

  Unit, `cast-starting-character-readers.test.ts`:
  - `accepts an Automatic match attachment and its detach on the Starting Character at v7`.
  - `refuses those shapes at v6`.
  - `accepts retract and restore of a Starting Character turn fact at v7`; the existing retraction rules still apply (fact mode, turn evidence, single-command event).
  - `accepts pin on the Starting Character at v7`.
  - `still refuses ignore, identity, remove, merge and stable-field override on the Starting Character`, one case each.
  - `castArchiveNeedsV7 is false for a journal whose only Starting Character commands are observe, mention and situation overrides`.

  Integration, `campaign-cast-starting-character-archive.integration.test.ts`:
  - `exports and re-imports a campaign whose Starting Character holds an Automatic match`:
    - set up a fixture discovery publication with `unique_name` to the Starting Character, through the existing publication path;
    - export gives `formatVersion: 7`;
    - re-import gives the same `detail.observations` and character list.
  - `projects a retracted Starting Character situation fact as the earlier fact, and restores it`.
  - `projects a detached Automatic match without its observations`.
  - `exports a campaign without the new shapes byte-identically, with the same version as before`.

- [ ] **Step 2: Run to verify failure**
  - Run: `pnpm vitest run tests/unit/cast-starting-character-readers.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement.** Widen the three validator guards only for the listed shapes, and extend `castArchiveNeedsV7`. The projection must treat these commands on the Starting Character the same way it treats them on any other character, keeping the situation-field filter at about :351.

- [ ] **Step 4: Verify.** Run both new files, `tests/unit/archive-contracts.test.ts`, `tests/unit/story-only-portability-contracts.test.ts` and `tests/integration/campaign-cast-repository.integration.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(contracts): read Starting Character match, retraction and pin events in cast archive v7"`

### Task 2: `cast_starting_character_fixed` for lifecycle and identity actions

**Files:**
- Modify: `packages/application/src/campaign-cast/ports.ts:37`, to add the code to the union.
- Modify: `services/api/src/campaign-cast-routes.ts:70-73`. Add the code to the 422 list. Only `cast_protagonist_read_only` gets `editorDestination`.
- Modify: `packages/database/src/campaign-cast-repository.ts`:
  - `changeRemoval`, about :1289;
  - `promotionContext`, about :1129, which serves preview and promote;
  - `mergePreview` and `merge`, about :1340 and :1376. Either side being the Starting Character now gives the new code; the other `cast_merge_invalid` conditions are unchanged.
  - `write` (PATCH), about :889. For the Starting Character, `ignored`, `name` or `aliases` in the request gives the new code. Any other field keeps `cast_protagonist_read_only`.
- Test: `tests/integration/campaign-cast-starting-character-rules.integration.test.ts` (new).
- Modify tests:
  - `tests/integration/campaign-cast-api.integration.test.ts:45` and `:402`;
  - `tests/integration/campaign-cast-repository.integration.test.ts:80`.

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces: `CampaignCastError("cast_starting_character_fixed")`.

- [ ] **Step 1: Write the failing tests.** The new integration file holds one table-driven test per action: `refuses {action} on the Starting Character with cast_starting_character_fixed and allows it for {origin}`.
  - Actions: remove, restore, merge with the Starting Character as source, merge with it as target, merge preview on both sides, promotion preview, promote, PATCH `ignored: true`, PATCH `name`, PATCH `aliases`.
  - Origins for the allow half: Added (manual), Discovered and Starting Cast (world-seeded). Use the closest existing fixture helper.
  - For each origin, the allowed result must match today's behaviour. Restore runs after a remove.
  - The API check is `returns 422 cast_starting_character_fixed without editorDestination`, for remove and PATCH `ignored`.
  - Also `keeps cast_protagonist_read_only with editorDestination for a PATCH of a stable field on the Starting Character`.
  - Update the existing tests:
    - `campaign-cast-api.integration.test.ts:45`, remove on the Starting Character: change it to the new code.
    - `campaign-cast-api.integration.test.ts:402`: change the `ignored` case to the new code. Keep the `editorDestination` assertion, moved to a stable-field PATCH.
    - `campaign-cast-repository.integration.test.ts:80`: change it to the new code.

- [ ] **Step 2: Run to verify failure.** Run the new file. Expected: FAIL.

- [ ] **Step 3: Implement.** Order matters. Keep the not-found, removed, merged and revision checks where they are. The Starting Character check replaces the existing `cast_protagonist_read_only` throw in the same position.

- [ ] **Step 4: Verify.** Run the new file, the three modified files, and `tests/integration/campaign-cast-discovery.integration.test.ts` plus `tests/integration/campaign-cast-observation-decisions.integration.test.ts`; those two still expect `cast_protagonist_read_only`. Then run `tsc -p . --noEmit`. Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(cast): refuse Starting Character lifecycle and identity actions with cast_starting_character_fixed"`

### Task 3: Runbook and error table for Part 3a

**Files:**
- Modify: `docs/runbooks/campaign-cast.md`:
  - the rows at about :51 and :60 that describe `cast_protagonist_read_only`;
  - the error table;
  - the "Character editor redesign readers" section.

**Interfaces:**
- Consumes: Tasks 1 and 2.

- [ ] **Step 1: Write the runbook text.**
  - The two codes and which actions return which, copied from Global Constraints.
  - The compatibility window: `cast_protagonist_read_only` keeps its `editorDestination` until one release after Part 3b, then retires.
  - The fixed export bug. Campaigns with an Automatic match on the Starting Character could not be exported before this release, and now export as cast archive v7.
  - In the readers section, the Starting Character shapes cast archive v7 now carries.

- [ ] **Step 2: Verify.** Run `pnpm --dir docs build`. Expected: success with no dead links.

- [ ] **Step 3: Commit**
  - `git commit -m "docs: Starting Character refusal codes and archive v7 shapes"`

---

## Part 3b — writers (requires tracking R1 and Part 3a deployed)

### Task 4: Retraction and restore of Starting Character situation facts

**Files:**
- Modify: `packages/database/src/campaign-cast-repository.ts`, `observationDecision` at about :1193.
- Modify test: `tests/integration/campaign-cast-observation-decisions.integration.test.ts:46`.

**Interfaces:**
- Consumes: Task 1, which makes retract and restore on the Starting Character valid at v7.

- [ ] **Step 1: Write the failing tests.**
  - `retracts and restores a Starting Character situation fact`. Preview and apply both succeed. The projected field falls back, then returns after restore.
  - `refuses retraction of a Starting Character fact outside the situation fields with cast_protagonist_read_only`.
  - Replace the existing assertion at :46 with the first case.

- [ ] **Step 2: Run to verify failure.** Expected: FAIL.

- [ ] **Step 3: Implement.** In `observationDecision`, allow the Starting Character when the observation's field is in `CAST_POV_SITUATION_FIELDS`; otherwise keep the old code.

- [ ] **Step 4: Verify.** Run the file. Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(cast): retract and restore Starting Character situation facts"`

### Task 5: Review accept and confirm, and State Edit Undo, on the Starting Character

**Files:**
- Modify: `packages/database/src/campaign-cast-candidate-repository.ts`, `resolveDetail` at about :131.
- Modify, only if a test shows it is needed: `packages/database/src/campaign-cast-repository.ts`, `write` at about :889.
- Modify test: `tests/integration/campaign-cast-discovery.integration.test.ts:688-689`.
- Test: extend `tests/integration/campaign-cast-starting-character-rules.integration.test.ts`.

**Interfaces:**
- Consumes:
  - Task 1;
  - tracking R1's State Edit writer for Starting Character situation fields (PATCH with `setOverrides` or `clearOverrides` on `CAST_POV_SITUATION_FIELDS`).

- [ ] **Step 1: Write the failing tests.**
  - `accepts a Starting Character review item as an observation`, for any field. Accept writes one `observe`, as for other characters.
  - `confirms a Starting Character situation review item as a State Edit`.
  - `refuses confirm of a Starting Character stable-field review item with cast_protagonist_read_only and editorDestination` (Review Focus 5).
  - `undoes a Starting Character State Edit`. Use the client's Undo request:
    - a PATCH with `clearOverrides: [field]` when there was no earlier edit;
    - otherwise `setOverrides` with the prior value;
    - both with the current `expectedCharacterRevision`.
    - Each succeeds, and the field returns to its earlier source.
  - Replace the two assertions at `campaign-cast-discovery.integration.test.ts:688-689` with the accept and situation-confirm cases.

- [ ] **Step 2: Run to verify failure.** Expected: FAIL on the accept and confirm cases. The Undo case passes if R1 already allows both request shapes.

- [ ] **Step 3: Implement.**
  - In `resolveDetail`, allow accept for the Starting Character, and allow confirm when the field is in `CAST_POV_SITUATION_FIELDS`. Otherwise keep the old code.
  - Change `write` only if the Undo test fails. In that case allow exactly those two request shapes on situation fields.

- [ ] **Step 4: Verify.** Run both files. Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(cast): accept and confirm Starting Character review items; undo its State Edits"`

### Task 6: Undo an Automatic match on the Starting Character

**Files:**
- Modify: `packages/database/src/campaign-cast-repository.ts`, `detachAttachment` at about :1446.
- Test: extend `tests/integration/campaign-cast-starting-character-archive.integration.test.ts`.

**Interfaces:**
- Consumes: Task 1, which makes `detach` of a Starting Character attachment valid.

- [ ] **Step 1: Write the failing test.** `detaches an Automatic match from the Starting Character`:
  - fixture: a `unique_name` publication to the Starting Character;
  - detach succeeds;
  - the match's observations leave `detail.observations`;
  - an identity-only review candidate is rebuilt, as for other characters;
  - the Starting Character's `character-profile` and its revision are unchanged (Review Focus 4);
  - export after the detach still succeeds as v7.

- [ ] **Step 2: Run to verify failure.** Expected: FAIL with `cast_protagonist_read_only`.

- [ ] **Step 3: Implement.** Remove the Starting Character refusal in `detachAttachment`. The existing check that the event is that character's attachment still applies, and the Starting Character has no other attachment kind.

- [ ] **Step 4: Verify.** Run the file. Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(cast): undo an Automatic match on the Starting Character"`

### Task 7: Part 3b runbook, rollback entry and brief tick

**Files:**
- Modify: `docs/runbooks/campaign-cast.md`.
- Modify: `docs/runbooks/deployment.md`. Edit it as raw bytes: it holds one pre-existing Windows-1252 byte, which must be kept.
- Modify: `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`, the Phase 3 row.

- [ ] **Step 1: Write the docs.**
  - The newly allowed Starting Character actions.
  - Rollback boundary: after 3b, roll back only to a binary with Part 3a, never earlier.
  - The `cast_protagonist_read_only` retirement release.
  - Mark the Phase 3 row `Done (commit <last 3b code commit>)`.

- [ ] **Step 2: Run full checks.**
  - unit suite;
  - the integration files changed in this phase;
  - `tsc -p . --noEmit`;
  - `pnpm --dir docs build`.
  - Expected: PASS.

- [ ] **Step 3: Commit**
  - `git commit -m "docs: Phase 3 Starting Character rules runbook and completion"`

---

## Carry-forward to later phases

- **Phase 5:** writing *Available as point of view* for the Starting Character. A request to set it false is refused with `cast_starting_character_fixed`; setting it true is a no-op. Nothing is ever stored (D-R13).
- **Phase 8:** the Pin writer for the Starting Character, allowed only when it is not the current Point-of-View Character (D-R5). Task 1 already reads `pin` on it.
- **One release after 3b:** retire `cast_protagonist_read_only`, and replace its remaining uses with `cast_starting_character_fixed` or a field-level code.
- **Phase 9:** the stable-field refusals that point to `editorDestination` end when the profile moves into the cast journal.
