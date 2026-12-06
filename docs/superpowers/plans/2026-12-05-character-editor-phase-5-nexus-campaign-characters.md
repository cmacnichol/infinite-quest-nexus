# Character Editor Redesign Phase 5: Nexus Campaign Characters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In Nexus, every Cast member, the Starting Character included, is read and edited on one read-first page inside one Characters workspace, reached from a visible control in the story view. All three older doors to the Starting Character close.

**Architecture:**
- The page renders from the Phase 1 `client-core` model, which no app uses yet: `buildCharacterPage`, `fieldPolicy`, `actionPolicy` and the `sectionRequest` write router.
- Task 1 finishes the router work carried forward from Phase 1. Tasks 2–4 build the cards, the page and the workspace. Task 5 moves Organize. Task 6 closes the doors. Task 7 runs the journeys.
- **Part 5a** (Tasks 1–7) adds no persisted shape.
- **Part 5b** (Tasks 8–9) writes the cast *Available as point of view* value, the first writer of that journal command. It is a **rollback boundary**.

**Tech Stack:**
- `packages/client-core` (pure TypeScript).
- Nexus and the Story page: `apps/web/src`, unit-tested with linkedom.
- Contracts and repositories: `packages/contracts`, `packages/database`, `services/api`.
- Vitest unit and integration tests, and Playwright e2e (`tests/e2e`).

**Spec:**
- [Character editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md): §7.1, §7.3, §7.4, §7.6, §7.8, §10 and §9 Phase 5.
- [ADR 0047](../../architecture/0047-one-campaign-character-editor.md) and [ADR 0049](../../architecture/0049-point-of-view-candidates-and-selection.md).
- Carry-forward items from the [Phase 1 plan](./2026-12-02-character-editor-phase-1-shared-model.md#carry-forward-from-execution-2026-12-02) and the [Phase 3 plan](./2026-12-03-character-editor-phase-3-server-rules.md#carry-forward-to-later-phases).

## Global Constraints

- **Gate.** Phase 5 requires Phase 3 to be deployed. Record the deployed commit in the ledger before Task 1.
- **Copy (§7.8):**
  - Badges: **Started as**, **Point of view**.
  - Checkbox: **Available as point of view**.
  - The overflow menu button is labelled **More actions**.
  - The story-view control is labelled **Characters**.
  - No campaign surface says "main character" or "Main Character", in either case. That includes client-core messages and `cast-review-queue.ts:262`. Rewrite the tests that assert the old strings deliberately, and add a negative `/main character/iu` assertion for the workspace, matching the world-editor suites.
- **Point of view in Phase 5.** No API exposes the current Point-of-View id until Phase 8, and every recorded id so far is the Starting Character or null.
  - Every `CharacterPolicyContext` built in this phase passes `pointOfViewCharacterId: null`, which means the Starting Character (ADR 0046).
  - The **Point of view** badge is therefore shown on the Starting Character only.
  - Pin is hidden for the Starting Character (D-R5).
  - Do not add an API field for the current Point-of-View id; Phase 8 adds it.
- **Starting Character situation writes.** Phase 3 is deployed, so every campaign context passes `startingCharacterCastWrites: true`.
- **Page order (§7.3):** summary header, then Appearance, Story, Identity, Mechanics (Game mode, Starting Character only, titled **Campaign stats**, read-only), Notes.
- **Section Edit (D-R4).** Each section has one **Edit** button. Editing opens every editable field of that section, and **Save** and **Cancel** close it. Per-field Edit buttons are not shown on the page. Undo (B8), fences, *Compare latest* on 409, dirty tracking and the navigation guard work per section.
- **Mixed-authority saves.** A section save whose changes route to both `profile` and a cast target (`cast-edit` or `authored-profile`) is split into ordered writes: profile first, then cast.
  - If the second write fails, show "Saved {saved fields}. {failed fields} were not saved: {reason}", keep the unsaved values in the form, and leave the section open.
  - A section never silently drops a change.
- **Generation lock.** While a generation is queued, active or recoverable:
  - every Edit and Save on the page is disabled, with `generationLockReason` ("Finish or resolve the current generation before editing characters.");
  - a **Check again** button re-reads the lock. In Nexus this replaces `#recheckCampaignCharacterGeneration`; on the Story page it uses `characterProfileGenerationLocked`.
  - A save that the server refuses for an active generation keeps the edits and shows the same reason.
- **Cards (§7.3):**
  - Initials avatar: the first letter of the first two words of the name, upper-cased; "?" for an empty name. Photos stay with the tracking R4 slot (Phase 10).
  - Name, then the role line (`profile.story.role`, or "No role").
  - Badges in this order: Started as, Point of view, status (only when `state.status` is set and is not `alive`), Pinned, Needs review (n), Conflict (n).
  - "Last seen turn N" from `castRosterRow`.
  - The Starting Character is listed first.
- **Filter chips** replace the Filter select. In order: All, {recent label from `recentFilterLabel`}, Pinned, Needs review, Conflicts, Ignored, and Removed (only when `capabilities.castLifecycle !== undefined`). There is no **Main** chip (D-R2).
- **Overflow menu (More actions):** Merge, Remove or Restore, Add to world draft, Undo merge, Ignore, each shown only where `actionPolicy` makes it visible. Pin is a toggle on the page header, also from `actionPolicy`.
- **Tracking banner.** Nexus and the Story page both show `trackingSummary`'s headline. When there is a tracking gap, the banner names the untracked turn range ("Turns {from}–{through} are not tracked", or "Turn {n} is not tracked") and offers **Retry character tracking**, using the existing request and its 409/503 copy (`campaign-cast-panel.ts:317-323`).
- **Doors to close (Task 6):**
  - the Story `#btnOpenEditCharacterProfile` and `#editCharacterProfileDialog`, with `apps/web/src/character-editor/campaign-main-form.ts`;
  - `openCampaignCharacterDialog` with `apps/web/src/character-editor/main-workspace.ts` and every campaign-mode branch of `#characterDialog`;
  - `openProtagonist` and "Edit main character";
  - the panel's older form editor, `renderEditor` and `renderPresetEditor` (the "Edit character" button). Section Edit replaces it.
- **Entry points after Task 6:**
  - The Story page has a visible **Characters** button in the story view, outside the Setup menu. `?character=<id>` still opens that character.
  - Nexus's Overview button opens the same workspace, whether or not cast editing is on, relabelled **Characters**.
  - Reaching the workspace from another place is not a second editor.
- **Cast editing off.** When `capabilities.castEditing` is false, the workspace still opens.
  - It shows the Starting Character page from `startingSubject(profile, null)`, with its profile fields editable through the profile authority.
  - Cast-only fields and every lifecycle action are hidden.
  - Show the note "Character editing for other Cast members is turned off for this installation."
- **Part 5b, *Available as point of view* (§7.6, D-R13, D-R26):**
  - PATCH `/campaigns/:id/cast/:characterId` accepts `pointOfViewEligible: boolean` and writes `{ kind: "set_point_of_view_eligible", characterId, value }`.
  - For the Starting Character, `false` is refused with `cast_starting_character_fixed`. `true` alone is a no-op that returns the current detail and stores nothing.
  - When a Starting Cast Character is seeded, its world entry's value is copied: the stored value, or the §7.2 default (true for `playable` or `both`, false for `supporting`). Write the command only when the value is true; absent reads as false.
  - In the UI the checkbox sits in Identity. It is checked and locked for the Starting Character, and hidden in Game campaigns while stored values are kept.
- **Tests:**
  - unit: `pnpm vitest run <files>`;
  - integration: `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`;
  - e2e: `pnpm exec playwright test <name patterns>`;
  - type check: `pnpm check`;
  - docs: `pnpm --dir docs build`.
- **Hotspots:** `apps/web/src/nexus.js`, `apps/web/src/story.js` and `packages/database/src/campaign-cast-repository.ts`. Run `get_risk` if it is available.

## Review Focus

1. **A Story section save that mixes authorities.** For example, the Starting Character's personality (profile) together with its goals (cast State Edit). Both are saved, in order. If the cast write fails, the profile change stays saved, the goals value stays in the form, and the message names both. Pinned in Tasks 1 and 3.
2. **A generation that starts while a section is open.** Save is refused with the lock reason, the edits stay, and **Check again** re-enables Save once the generation ends. Pinned in Task 3.
3. **An installation with cast editing off.** The Starting Character's page opens and saves its profile fields. No lifecycle action or cast field is offered. Pinned in Tasks 4 and 6.
4. **Leaving a section with unsaved edits.** Switching character, going back to the list or closing the workspace asks first. Choosing to stay keeps the edits. Pinned in Tasks 3 and 4.
5. **Cast rows that predate *Available as point of view*, and Game campaigns.** Older non-starting rows show the checkbox unchecked. The Starting Character shows it checked and locked. In Game mode it is hidden and nothing stored changes. A Starting Cast Character seeded from a playable world entry starts checked. Pinned in Tasks 8 and 9.

---

## Part 5a: the page, the workspace and the doors (no persisted shape)

### Task 1: Finish the write router (Phase 1 carry-forward)

**Files:**
- Modify: `packages/client-core/src/characters/sheet-changes.ts`, `field-policy.ts`, `character-page.ts`, `action-policy.ts`.
- Test: `tests/unit/character-write-router.test.ts`, `tests/unit/character-field-policy.test.ts`, `tests/unit/character-page-model.test.ts`.

**Interfaces:**
- Produces:
  - `sectionRequests(subject: CampaignSubject, changes: SheetChange[], context: CharacterPolicyContext, idempotencyKey: string): { ok: true; requests: SheetRequest[] } | { ok: false; reason: string }`. Requests are ordered with profile first and cast second. Each request carries its own derived key: `${idempotencyKey}:profile` or `${idempotencyKey}:cast`.
  - `sectionUndoOperations(subject, changes, context)`, which now takes the policy context.
  - `sectionRequest` stays as a thin wrapper that refuses when more than one request results, for callers that need exactly one.

- [ ] **Step 1: Write the failing tests:**
  - `sectionRequests splits a Starting Character Story save into profile then cast`, with personality and `story.goals`. Two requests in that order. The second is `endpoint: "edit"` with `setOverrides["story.goals"]`.
  - `sectionRequests never throws on malformed values`, covering null on a profile field, an unknown path and a wrong shape. Each returns `{ ok: false }` with a reason that does not match `/main character/iu`.
  - `Starting Character without cast detail routes story.goals to profile`, and Pin is not visible.
  - `a page section spanning two targets is editable`. A section is `editable: true` when at least one field is, with no `lockedReason`.
  - `sectionUndoOperations respects the policy context`: no Undo for a field that the context locks.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Replace `subjectTarget` with per-change routing through `fieldPolicy(...).writeTarget`.
  - Map every thrown validation error to `{ ok: false, reason }`. Replace "Invalid Main Character change." (sheet-changes.ts :23, :44, :46, :137) with "This change is not valid for this field."
  - Remove the dead `name === "Mechanics"` branch in `character-page.ts`.
- [ ] **Step 4: Verify.** Run the three files and `tests/unit/character-sheet-changes.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(client-core): route each section change and split mixed saves`.

### Task 2: Character cards and filter chips in client-core

**Files:**
- Create: `packages/client-core/src/characters/character-cards.ts` (export it from `src/index.ts`).
- Test: `tests/unit/character-cards.test.ts`.

**Interfaces:**
- Consumes: `castRosterRow`, `recentFilterLabel` and `castOrigin` helpers, and `CastCharacter`.
- Produces:
  - `characterCard(character: CastCharacter, attention: { reviewCount?: number; conflictCount?: number; review?: boolean; conflict?: boolean } | undefined, context: CharacterPolicyContext): CharacterCard`, where `CharacterCard = { id, name, initials, role, badges: CardBadge[], lastSeen }`.
  - `CardBadge = { kind: "started" | "pointOfView" | "status" | "pinned" | "needsReview" | "conflict"; label: string }`.
  - `characterFilterChips(recentWindow: number | undefined, lifecycle: boolean): { value: CharacterFilter; label: string }[]`.

- [ ] **Step 1: Write the failing tests:**
  - `initials`: "Mara Vey" gives "MV", "Mara" gives "M", "" gives "?", and "  the old  guard " gives "TO".
  - `Starting Character badges`: Started as, then Point of view, in that order.
  - `status badge only when not alive`: `missing` gives the label "Missing"; `alive` and absent give no badge.
  - `counts`: `reviewCount: 3` gives "Needs review (3)". `review: true` with no count gives "Needs review". The conflict badge follows the same rule.
  - `filter chips`: there is no "Main" chip. Removed appears only when `lifecycle` is true. The order follows the Global Constraints.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** in `character-cards.ts`.
- [ ] **Step 4: Verify.** Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(client-core): character cards and filter chips`.

### Task 3: The read-first character page view (Nexus and Story)

**Files:**
- Create: `apps/web/src/character-editor/character-page-view.ts`.
- Test: `tests/unit/character-page-view.test.ts` (linkedom).

**Interfaces:**
- Consumes: Task 1's `sectionRequests` and `sectionUndoOperations`; `buildCharacterPage`; Task 2's `characterCard`, used for the header badges.
- Produces: `mountCharacterPage(root: HTMLElement, options: CharacterPageOptions): CharacterPageHandle`.
  - `CharacterPageOptions = { subject: CampaignSubject; context: CharacterPolicyContext; playMode: PlayMode; stats: { name: string; value: number }[]; write(request: SheetRequest): Promise<{ subject: CampaignSubject }>; checkLock(): Promise<boolean>; onAction(action: (typeof CHARACTER_ACTIONS)[number]): void; extraIdentity?: HTMLElement; headerActions?: HTMLElement[] }`.
  - `CharacterPageHandle = { dirty(): boolean; confirmLeave(): Promise<boolean>; update(subject: CampaignSubject, context: CharacterPolicyContext): void; dispose(): void }`.
  - `write` rejects with `{ statusCode, domainCode?, message }` the way the API client does today.

- [ ] **Step 1: Write the failing tests** (Review Focus 1, 2 and 4):
  - `renders the summary and sections in §7.3 order`. The section headings are Appearance, Story, Identity, then Campaign stats (only in game mode, for the Starting Character), then Notes. The header shows initials, name, badges and "As of turn N" when `lastObservedTurn` is set.
  - `one Edit per section; per-field Edit buttons are absent`.
  - `saves a mixed Story section in order and reports a partial failure`. Make `write` resolve for the profile request and reject for the cast one. The message matches "Saved Personality. Goals were not saved", the goals input keeps its value, and the section stays open.
  - `locks Edit while a generation is active and re-enables after Check again`. `checkLock` returns true, then false.
  - `a 409 offers Compare latest and keeps the edits`.
  - `confirmLeave asks when a section is dirty`, and returns false when the user stays.
  - `Campaign stats are read-only and appear only in game mode on the Starting Character`.
  - `no text matches /main character/iu`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Reuse `renderCharacterSheetView`'s field inputs, conflict choices, provenance labels and *This is wrong* retraction preview inside each section's read and edit modes, but drop its per-field Edit buttons on this page.
  - Show Undo feedback after a save, using `sectionUndoOperations`.
- [ ] **Step 4: Verify.** Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web): read-first character page with section Edit`.

### Task 4: The Characters workspace on the new page

**Files:**
- Modify: `apps/web/src/campaign-cast-panel.ts`, `apps/web/src/character-editor/cast-roster-view.ts`, `apps/web/src/cast-review-queue.ts` (copy at :262).
- Test: `tests/unit/campaign-cast-panel.test.ts`.

**Interfaces:**
- Consumes: Task 2 (cards and chips) and Task 3 (`mountCharacterPage`).
- Produces: `createLegacyCastPanel` options gain `playMode(): PlayMode`, `loadProfile(campaignId): Promise<{ profile; revision; stats }>` and `castEditing(): boolean`. They lose `openProtagonist`. `saveProfile` stays and backs the `profile` request endpoint.

- [ ] **Step 1: Write the failing tests:**
  - `cards show initials, role, badges and last seen; the Starting Character is first`.
  - `instant search still narrows the cards as the user types`.
  - `filter chips filter the roster; there is no Main chip`.
  - `opening a character mounts the page; the Starting Character page has no Pin, Ignore, Merge or Remove`.
  - `More actions lists only the actions actionPolicy allows`, for a Discovered character and a removed one.
  - `tracking banner names the untracked range and retries`, on both the Nexus (`campaignPage: true`) and Story panels.
  - `cast editing off shows only the Starting Character page with profile fields editable` (Review Focus 3).
  - `back and switch ask before leaving a dirty section` (Review Focus 4).
  - `no "Edit main character" or "Edit character" form editor, and no text matching /main character/iu`.
  - Rewrite the existing tests at :199, :226 and :385, which use main-character titles and the button.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Replace the roster rows with cards and the Filter select with chips.
  - Replace `renderSheet`, `renderEditor` and `renderPresetEditor` with `mountCharacterPage`, wiring `write` to `api.edit`, `api.editAuthoredProfile` and `saveProfile`.
  - Move the lifecycle buttons into More actions (`showLifecycle` stays the implementation).
  - Move the tracking-gap banner and Retry out of the Story-only `renderStoryTools`, so both hosts render them.
  - Change the review-queue copy to "Change this field on the character's page, or dismiss the suggestion."
- [ ] **Step 4: Verify.** Run the panel tests and `tests/unit/cast-review-queue*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web): Characters workspace with cards, chips and the shared page`.

### Task 5: Organize the Starting Character's profile from its page

**Files:**
- Create: `apps/web/src/character-editor/profile-organize.ts`, extracted from `nexus.js` (`organizeCharacterProfile` :4499, `renderCharacterProfileReview` ~:4470, `applyCharacterProfileReview` :4551, campaign branch only).
- Modify: `apps/web/src/campaign-cast-panel.ts` (header action) and `apps/web/src/nexus.js` (remove the campaign branch).
- Test: `tests/unit/profile-organize.test.ts`.

**Interfaces:**
- Produces: `organizeProfileAction(options: { organize(): Promise<OrganizeResult>; apply(profile, revision): Promise<void>; checkLock(): Promise<boolean>; host: HTMLElement }): HTMLButtonElement`, labelled **Organize with AI**.
- Consumes: `apiClient.campaigns.organizeCharacter` and `updateCharacterProfile`.

- [ ] **Step 1: Write the failing tests:**
  - `Organize shows the proposed changes and applies them through the profile authority`.
  - `Organize is refused while a generation is active`.
  - `Organize is offered only on the Starting Character page`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the extraction. In Task 4's page, put the action in `headerActions` for the Starting Character only.
- [ ] **Step 4: Verify.** Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web): organize the Starting Character profile from its page`.

### Task 6: Close the doors and add the story-view entry

**Files:**
- Modify: `apps/web/public/story.html`, `apps/web/src/story.js`, `apps/web/public/index.html` (:223), `apps/web/src/nexus.js`.
- Delete: `apps/web/src/character-editor/campaign-main-form.ts` and `apps/web/src/character-editor/main-workspace.ts`.
- Tests:
  - Modify `tests/unit/story-player-ui.test.ts` (:4118-4122), `tests/unit/management-ui.test.ts` (:69, :1015, :1568) and `tests/unit/nexus-world-character-editor.test.ts` (:376-384).
  - Delete `tests/unit/campaign-main-editor.test.ts`.
  - Create `tests/unit/character-doors.test.ts`.

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces: no new exports.

- [ ] **Step 1: Write the failing tests** in `character-doors.test.ts`:
  - `story.html has a visible Characters button outside the Setup menu, and no Edit Character Profile dialog`.
  - `story.js no longer references openEditCharacterProfile, createCampaignMainController or createCharacterProfileForm`.
  - `nexus.js no longer references openCampaignCharacterDialog or mountMainCharacterWorkspace, and #characterDialog has no campaign-mode branch`.
  - `the Nexus Overview Characters button opens the workspace with cast editing on and off`.
  - `?character=<id> still opens that character`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Remove the doors listed in the Global Constraints.
  - Keep `recheckCampaignReviewGeneration`. Task 3's **Check again** replaces `#recheckCampaignCharacterGeneration`, so remove it from `renderer.ts:170`.
  - Pass `playMode` from `turnControlStyle` (`playModeForTurnControl`) and `loadProfile` from `getCharacterProfile` in both hosts.
- [ ] **Step 4: Verify.** Run the changed unit files and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web): one Characters workspace; close the other doors to the Starting Character`.

### Task 7: Journeys and screenshots

**Files:**
- Create: `tests/e2e/campaign-characters-page.e2e.test.ts`.
- Modify the e2e suites that open the closed doors:
  - `campaign-cast.e2e.test.ts` (:467, :634, :699-707, :739-793, :1081, :1528-1544);
  - `nexus-protagonist-workspace`, `editor-draft-recovery` (:44-46), `generation-integrity-diagnostics` (:567, :627), `legacy-ui-accessibility` (:22, :91), `legacy-ui-authoring-disclosures`, `legacy-ui-dialog-dismissal` (:205), `unified-character-editor` and `character-extra-native-zoom` (:44).
  - Delete a test only when its door is gone and the new suite covers the same behaviour, and say which in the commit body.

**Interfaces:**
- Consumes: Tasks 1–6.

- [ ] **Step 1: Write the journeys,** one per origin: Starting Character, Starting Cast, Discovered and Added. Each:
  - opens Characters from the story view;
  - opens the character's card;
  - edits one section and saves;
  - uses Undo;
  - opens More actions and checks it holds exactly the allowed actions.
  - For the Starting Character, also save a mixed Story section and run Organize.
  - `no second editor is reachable`: no element with the old dialog ids exists, and no button reads "Edit main character", "Edit Character Profile" or "Edit character".
  - Screenshots at widths 390 and 1366, plus native 200% zoom through the `zoomContext`/`setZoom` pattern in `character-extra-native-zoom.e2e.test.ts:7-31`, written under `CAST_SCREENSHOT_ROOT`.
- [ ] **Step 2: Run** `pnpm exec playwright test campaign-characters-page campaign-cast` and the other modified suites. Expected: PASS.
- [ ] **Step 3: Commit.** Message: `test(e2e): Characters workspace journeys for every origin`.

## Part 5b: *Available as point of view* writer (rollback boundary)

### Task 8: Server writer and seeding

**Files:**
- Modify:
  - `packages/contracts/src/campaign-cast.ts`: add `pointOfViewEligible: z.boolean().optional()` to `editCastCharacterSchema` (:284-293) and count it in its "must change at least one field" refine.
  - `packages/database/src/campaign-cast-repository.ts`: in `edit` (~:1000-1060), push `set_point_of_view_eligible` after the pin and ignore commands. Apply the Starting Character rule before the Phase 3 PATCH refusals at :1020-1023. In `seedCampaignCastWithClient` (:854-887), copy the world value.
- Test: create `tests/integration/campaign-cast-point-of-view-eligible.integration.test.ts`.

**Interfaces:**
- Produces: the PATCH body field `pointOfViewEligible`, and a detail whose `pointOfViewEligible` reflects the write.
- Consumes: the Phase 2 reader `set_point_of_view_eligible` and `castPointOfViewEligible`.

- [ ] **Step 1: Write the failing tests:**
  - `sets and clears Available as point of view on a Discovered character`. The revision increments and the detail reflects each value.
  - `refuses false on the Starting Character with cast_starting_character_fixed`.
  - `true on the Starting Character is a no-op`. Nothing is stored and the revision is unchanged.
  - `a Starting Cast Character seeded from a playable or both entry starts eligible; from a supporting entry it does not; a stored world value wins`.
  - `export after a write is cast archive v7 and re-imports to the same projection`, and an export with no new shape keeps its old bytes and version.
  - `refused while a generation is active, like other edits`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Keep `applyCastBatchWithClient`'s refusal at :833: the PATCH and seed paths go through `persistBatch`.
- [ ] **Step 4: Verify.** Run the new file, `campaign-cast-api`, `campaign-cast-starting-character-rules` and `world-library`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(cast): write Available as point of view and copy it when seeding`.

### Task 9: The checkbox, runbook and rollback entry

**Files:**
- Modify:
  - `apps/web/src/character-editor/character-page-view.ts`: Identity gets the checkbox through `extraIdentity`, or built in.
  - `apps/web/src/campaign-cast-panel.ts`.
  - `docs/runbooks/campaign-cast.md`.
  - `docs/runbooks/deployment.md`: edit it as raw bytes, since it holds one Windows-1252 byte.
  - `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`: the Phase 5 row.
- Test: `tests/unit/character-page-view.test.ts` and `tests/e2e/campaign-characters-page.e2e.test.ts`.

**Interfaces:**
- Consumes: Task 8's PATCH field.

- [ ] **Step 1: Write the failing tests** (Review Focus 5):
  - `Identity shows Available as point of view: checked and locked on the Starting Character, unchecked on an older Discovered row, hidden in game mode`.
  - `ticking it PATCHes pointOfViewEligible with the current expectedCharacterRevision, and a 409 restores the saved value with Compare latest`.
  - Add an e2e step: tick on a Discovered character, reload, and it is still ticked.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Then write the docs:
  - the runbook: the new PATCH field and the Starting Character rule;
  - the deployment note: a rollback-boundary entry. After the first write, roll back only to a binary that has the Phase 2 readers;
  - the brief: mark the Phase 5 row `Done (commit <last Phase 5 code commit>)`.
- [ ] **Step 4: Run the full checks:** the unit suite, the integration files changed in this phase, `pnpm check`, `pnpm --dir docs build`, and `pnpm exec playwright test campaign-characters-page campaign-cast`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web): Available as point of view on the character page; Phase 5 docs`.

---

## Carry-forward to later phases

- **Phase 6 (web-next):** the same page and workspace in the web-next design system, reusing Tasks 1–2. The folio *Character* page becomes a link.
- **Phase 7:** the Matched automatically feed and grouped Needs attention replace today's review screens inside this workspace.
- **Phase 8:**
  - an API field for the current Point-of-View id;
  - the **Point of view** badge and the Pin rule follow it;
  - the untick warning for the current Point-of-View Character (D-R23), which cannot be reached while only the Starting Character can be it.
- **Phase 10:** photos replace the initials avatar when present.
- **Delivered in Phase 6:** the page header's current-situation text (§7.3, "current situation as of turn N"). Phase 5's header showed the name, role, badges and "As of turn N", but no situation summary. Phase 6 added it to the shared page (commit `99808312`), so Nexus, the Story page and web-next all show it.
