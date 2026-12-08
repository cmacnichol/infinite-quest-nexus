# Character Editor Redesign Phase 4: World Editor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** World authors manage characters in three lists (**Can start as**, **Starts in the story**, **Available to the story**) with one-step Add per list, in Nexus and web-next. Campaign creation stays exactly as it is today.

**Architecture:**
- One pure model in `client-core` decides list membership, Add presets, moves between lists, and publish checks.
- Both apps render from that model.
- List placement is stored with the fields that already exist, `campaignUse` and `startingCastDefault`, so **Part 4a** (Tasks 1–7) adds no persisted shape and can ship now.
- **Part 4b** (Task 8) writes `pointOfViewEligible`, the first writer of a new world shape. It waits for Phase 2 to be deployed.

**Tech Stack:**
- `packages/client-core` (pure TypeScript).
- Nexus: `apps/web/src/nexus.js` and `apps/web/src/character-editor/*`, unit-tested with linkedom.
- web-next: `apps/web-next/src`.
- Vitest unit tests and Playwright e2e (`tests/e2e`).

**Spec:**
- [Character editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md): §7.1, §7.2, §7.8 and §9 Phase 4.
- [ADR 0047](../../architecture/0047-one-campaign-character-editor.md).
- [ADR 0049](../../architecture/0049-point-of-view-candidates-and-selection.md).

## Global Constraints

- **Copy (§7.8):**
  - List headings: **Can start as**, **Starts in the story**, **Available to the story**.
  - Checkbox: **Available as point of view**.
  - The badge for a character with Character use *both* is **Both**.
  - The world editor must not say "main character". Keep the client-core strings that the e2e suites assert unless a task changes them deliberately.
- **List membership.** These rules are binding, and every task uses them through the Task 1 model, never re-derived:

  | `campaignUse` | `startingCastDefault` | Lists |
  | --- | --- | --- |
  | `playable` | any | Can start as |
  | `both` | `true` | Can start as, Starts in the story |
  | `both` | `false` | Can start as, Available to the story |
  | `supporting` | `true` | Starts in the story |
  | `supporting` | `false` | Available to the story |

  A *Both* character appears in each of its lists with the **Both** badge. Its card in the second list links to the same editor.
- **Add presets:**
  - Can start as: `{ campaignUse: "playable" }`.
  - Starts in the story: `{ campaignUse: "supporting", startingCastDefault: true }`.
  - Available to the story: `{ campaignUse: "supporting", startingCastDefault: false }`.
- **Add options per list:**
  - Every list offers **Blank character** and **From a concept**, which uses AI generation.
  - Starts in the story also offers **Suggest cast**, in Nexus only.
  - web-next has no Suggest cast today, and porting it is carried forward.
- **Moving a character between lists** changes `campaignUse` and `startingCastDefault` through the Task 1 model, and shows the inline notes it returns. A character must stay in at least one list.
- **Mechanics:**
  - Shown only for `playable` and `both`.
  - Hidden, never deleted, for `supporting`. This keeps today's behaviour: `characterMechanicsFromForm` and `worldCharacterMechanicsRecovery` in Nexus, and `character-workspace-page.ts:331,376,651` in web-next.
- **Publish checks live in the editor, not the server:**
  - Publish is disabled with the reason "Add a character to Can start as before publishing" when Can start as is empty.
  - A thin-profile warning ("Only a name so far") does not block publishing, and offers **Refine with AI**.
  - The server publish route is unchanged.
- **Duplicate names:**
  - Adding or saving a character whose trimmed, case-insensitive name equals another roster character's name is refused in the editor with "Another character is already called {name}".
  - Alias clashes stay the existing non-blocking warning (`updateWorldCharacterDuplicateWarning`, nexus.js:3095).
- **Nexus world mode leaves the shared dialog (§7.2):**
  - World characters edit in their own element, `#worldCharacterEditor`, mounted by `apps/web/src/character-editor/world-character-editor.ts`. It reuses the existing mounts: `mountCharacterWorkspace`, `mountQuickCharacterCreate`, `mountSectionRefine` and `world-form-session.ts`.
  - `#characterDialog` and `openCampaignCharacterDialog` remain for campaign mode only until Phase 5.
  - The `characterModalScope === "world"` branches are removed.
- **Section order** in both world editors follows `subjectFields({ host: "world", … })` from `packages/client-core/src/characters/field-policy.ts`: Identity, Appearance, Story, Mechanics (only for playable or both), Notes.
- **Out of scope:**
  - Photos stay with the tracking R4 slot (Phase 10).
  - Server publish validation.
  - Any change to campaign creation.
- **Part 4b gate:** do not start Task 8 until Phase 2 is deployed. Record the deployed commit in the ledger.
- **Tests:**
  - unit: `pnpm vitest run <files>`;
  - e2e: `pnpm exec playwright test <files>`, or the repo's e2e script if it differs; check `package.json`;
  - type check: `tsc -p . --noEmit`.
- **Hotspot:** `apps/web/src/nexus.js`. Run `get_risk` if available.

## Review Focus

1. **A world that already has characters.** Opening an existing world sorts every roster entry into exactly the lists the table gives, with nothing lost and none duplicated beyond *Both*. Reordering within a list keeps the authored order of the underlying roster. Pinned in Task 1, then in Tasks 2 and 5.
2. **Campaign creation after authoring in the new lists.** The starting-character selector shows the Can start as characters. The starting-cast ticks show the Starts in the story characters, ticked by default, capped at 30 as today. Available to the story characters show unticked. Pinned in Task 7.
3. **Moving a Playable Character with mechanics into a story-only list.** Its mechanics are hidden, not deleted, and they reappear unchanged when it moves back. Pinned in Tasks 1 and 3.
4. **Removing the last character from Can start as.** The move or delete is allowed; Publish then disables with its reason. Pinned in Tasks 1 and 4.
5. **A name that differs only by case or surrounding spaces.** It is treated as a duplicate and refused, with the message naming the other character. Pinned in Tasks 1, 3 and 6.

---

## Part 4a — lists, editors and checks (no new persisted shape)

### Task 1: World roster model in client-core

**Files:**
- Create: `packages/client-core/src/characters/world-roster.ts`, exported from the `characters` index.
- Test: `tests/unit/character-world-roster.test.ts`.

**Interfaces:**
- Produces:
  - `type WorldRosterList = "canStartAs" | "startsInStory" | "availableToStory"`
  - `type RosterPlacement = { canStartAs: boolean; story: "starts" | "available" | "none" }`
  - `rosterPlacement(entry: PlayableCharacter): RosterPlacement`
  - `applyRosterPlacement(entry: PlayableCharacter, placement: RosterPlacement): Pick<PlayableCharacter, "campaignUse" | "startingCastDefault">`. It throws `RangeError("A character must stay in at least one list")` for `{ canStartAs: false, story: "none" }`. With `canStartAs` and `"none"`, it keeps the entry's `startingCastDefault`.
  - `groupWorldRoster(characters: PlayableCharacter[]): Record<WorldRosterList, { entry: PlayableCharacter; index: number; both: boolean }[]>`. `index` is the position in the roster, and authored order is kept.
  - `addPreset(list: WorldRosterList): Pick<PlayableCharacter, "campaignUse" | "startingCastDefault">`
  - `placementNotes(before: RosterPlacement, after: RosterPlacement): string[]`. The copy is exact; each applies only when that property changes:
    - "Can be chosen as the Starting Character when a campaign is created. Mechanics apply."
    - "No longer offered as a Starting Character. Its mechanics are kept but hidden."
    - "Ticked by default in a new campaign's starting cast."
    - "Offered, unticked, in a new campaign's starting cast."
    - "No longer offered in the starting cast."
  - `isThinWorldCharacter(entry: PlayableCharacter): boolean`. True when it has a name, no `characterText`, and no profile guidance. Reuse the existing `profileHasGuidance` test that the "Needs story details" label uses at nexus.js:3465.
  - `duplicateNameOf(characters: PlayableCharacter[], name: string, exceptId?: string): PlayableCharacter | null`. Matching is trimmed and case-insensitive.
  - `worldPublishIssues(characters: PlayableCharacter[]): { blocking: { code: "no-starting-character"; message: string }[]; warnings: { code: "thin-profile"; characterId: string; message: string }[] }`. The messages are the exact Global Constraints copy. Thin-profile warnings cover Can start as characters only.

- [ ] **Step 1: Write the failing tests:**
  - `places each Character use and starting-cast default in the lists of the binding table`, with all five rows;
  - `keeps authored order and roster index in every list`;
  - `marks Both characters in each of their lists`;
  - `round-trips every valid placement through rosterPlacement and applyRosterPlacement`;
  - `refuses a placement in no list`;
  - `gives the Add preset of each list`;
  - `returns the inline notes for each changed property and none for an unchanged one`;
  - `blocks publish without a Can start as character and warns on a name-only one`;
  - `finds a duplicate name ignoring case and surrounding spaces, but not the character itself`.
- [ ] **Step 2: Run to verify failure.** Run `pnpm vitest run tests/unit/character-world-roster.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** in `world-roster.ts`.
- [ ] **Step 4: Verify.** Run the file. Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(client-core): world roster lists, placement and publish checks"`

### Task 2: Nexus roster in three lists with one-step Add

**Files:**
- Modify:
  - `apps/web/src/nexus.js`: `renderPlayableCharacterRoster` (about :3423), the `#addPlayableCharacter` and `#suggestCast` handlers (about :8082-8090), and `openCastSuggestions`.
  - `apps/web/public/index.html` (about :853-854).
- Test: `tests/unit/nexus-world-roster-lists.test.ts` (new, linkedom, following `tests/unit/legacy-campaign-creation-ui.test.ts`).
- Modify e2e: `tests/e2e/character-authoring-simplification.e2e.test.ts` and any e2e that clicks `#addPlayableCharacter` or uses the Use filter. Find them with grep.

**Interfaces:**
- Consumes: Task 1's `groupWorldRoster`, `addPreset` and `isThinWorldCharacter`.
- Produces: `openWorldCharacterEditor(characterId: string | null, options?: { preset?: Pick<PlayableCharacter, "campaignUse" | "startingCastDefault">; concept?: boolean; suggestion?: PlayableCharacter; apply?: (character: PlayableCharacter) => void })`. Until Task 3 it delegates to today's world `openCharacterDialog`, passing the preset into the new form.

Behaviour:
- Three list sections render in the copy order, each with its count.
- Available to the story renders collapsed (`<details>`) and opens when it holds a search match.
- Each section has its own **Add** menu with the Global Constraints options:
  - From a concept opens the editor with the generator focused.
  - Suggest cast keeps today's flow, and its rows keep `campaignUse: "supporting", startingCastDefault: true`.
- The Use filter is removed; search stays.
- Reordering works within a list, moves the underlying roster entries, and stays disabled while searching.
- Cards keep today's text, plus the **Both** badge and a "Only a name so far" flag for thin Can start as characters.

- [ ] **Step 1: Write the failing tests:**
  - `renders the three lists with Both characters in each of their lists`;
  - `opens the editor with the list's preset from each Add`;
  - `offers Suggest cast only in Starts in the story`;
  - `collapses Available to the story until it holds a search match`;
  - `reorders within a list by moving the underlying roster entries`.
- [ ] **Step 2: Run to verify failure.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.** Run the new file, `tests/unit/character-authoring-presentation.test.ts` and the updated e2e files. Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(nexus): world roster in Can start as, Starts in the story and Available to the story lists"`

### Task 3: Nexus world character editor off the shared dialog

**Files:**
- Create: `apps/web/src/character-editor/world-character-editor.ts`.
- Modify:
  - `apps/web/src/nexus.js`: `openCharacterDialog` (about :3120), `characterModalScope` (about :239, :3132, :4599, :8146-8148), `updateCharacterUseControls` (about :3325), `characterFromForm` (about :3411) and `saveCharacterFromModal` (about :4706).
  - `apps/web/public/index.html`: add the `#worldCharacterEditor` element.
- Test: `tests/unit/nexus-world-character-editor.test.ts` (new, linkedom).
- Modify e2e:
  - `tests/e2e/nexus-roster-mechanics.e2e.test.ts`
  - `tests/e2e/character-duplicate-warning.e2e.test.ts`
  - `tests/e2e/legacy-ui-world-readiness.e2e.test.ts`
  - `tests/e2e/nexus-character-workspace.e2e.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `rosterPlacement`, `applyRosterPlacement`, `placementNotes`, `duplicateNameOf`, `isThinWorldCharacter`.
  - Task 2: `openWorldCharacterEditor`, which this task re-points at the new editor.
  - Phase 1: `subjectFields`, for the section order.
- Produces: `mountWorldCharacterEditor(root: HTMLElement, session: WorldFormSession, options: { characters: PlayableCharacter[]; preset?; concept?; onSave; onCancel }): { destroy(): void }`.

Behaviour:
- Sections in the Global Constraints order. Refine with AI and Organize per section keep today's availability rules (about :3275-3290 and :4454).
- **Placement controls** replace the "Use in campaigns" select and the "Select by default in starting cast" checkbox:
  - a **Can start as** checkbox;
  - a story choice of **Starts in the story**, **Available to the story** or **Not in the story**.
  - Each change shows `placementNotes` inline, and a placement in no list is not offered.
- `alwaysInContext` keeps its checkbox for story placements.
- Mechanics show only for playable or both. Hidden mechanics are kept, and the invalid-mechanics recovery is unchanged.
- **Save:** refuses a duplicate name with the Global Constraints message. A thin Can start as character shows the warning with a Refine with AI shortcut, and saves.
- `#characterDialog` is reachable only from campaign mode.

- [ ] **Step 1: Write the failing tests:**
  - `edits a world character in #worldCharacterEditor, never #characterDialog`;
  - `orders sections Identity, Appearance, Story, Mechanics, Notes and hides Mechanics for a story-only character`;
  - `shows the placement notes when moving a character between lists`;
  - `keeps hidden mechanics unchanged across a move out of and back into Can start as`;
  - `refuses a duplicate name ignoring case and surrounding spaces`;
  - `warns on a name-only Can start as character, offers Refine with AI, and saves`;
  - `opens campaign mode in #characterDialog unchanged`.
- [ ] **Step 2: Run to verify failure.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.** Run the new file, `tests/unit/character-world-form-session.test.ts`, `tests/unit/campaign-main-editor.test.ts`, `tests/unit/character-section-refine-panel.test.ts` and the e2e files listed above. Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(nexus): world character editor with list placement, separate from the campaign dialog"`

### Task 4: Nexus publish checks

**Files:**
- Modify: `apps/web/src/nexus.js`, `renderWorldAuthorChecklist` (about :3780) and `publishSelectedWorld` (about :4800).
- Test: extend `tests/unit/nexus-world-roster-lists.test.ts`.
- Modify e2e: `tests/e2e/legacy-ui-world-readiness.e2e.test.ts`.

**Interfaces:**
- Consumes: Task 1's `worldPublishIssues`.

Behaviour:
- Publish is disabled with the blocking message while Can start as is empty, and publishing makes no API call.
- Thin-profile warnings list each character with a Refine with AI shortcut that opens its editor. They do not disable Publish.
- The existing checklist items stay.

- [ ] **Step 1: Write the failing tests:**
  - `disables Publish with its reason when Can start as is empty`;
  - `lists thin Can start as characters with a Refine shortcut without blocking Publish`;
  - `re-enables Publish when a character is added to Can start as`.
- [ ] **Step 2: Run to verify failure.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.** Run the test and e2e files. Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(nexus): publish needs a Can start as character; thin-profile warnings"`

### Task 5: web-next roster in three lists with one-step Add

**Files:**
- Modify:
  - `apps/web-next/src/world-editor-page.ts`: the `playableCharacters` collection (about :128, :254, :948) and `beginCharacterHandoff` (about :1331, :1639).
  - `apps/web-next/src/world-editor-character-workspace.ts`: `beginWorldEditorCharacterSession` (about :95), to accept a preset.
- Test: extend `tests/unit/web-next-world-editor-page.test.ts`.

**Interfaces:**
- Consumes: Task 1's `groupWorldRoster`, `addPreset` and `isThinWorldCharacter`.
- Produces: `beginWorldEditorCharacterSession(…, options: { preset?: Pick<PlayableCharacter, "campaignUse" | "startingCastDefault">; method?: "manual" | "ai" })`. The workspace opens on the method stage, with `ai` preselected for From a concept.

Behaviour:
- The Characters section renders the three lists, with the Both badge, thin flags and counts. Available to the story is collapsed.
- Each list's **Add** offers Blank character and From a concept, and hands off with that list's preset.
- The per-character detail keeps "Edit in character workspace" and "Remove character".

- [ ] **Step 1: Write the failing tests:**
  - `renders the three character lists from the roster`;
  - `hands off each Add with its list preset and method`;
  - `keeps edit and remove on every listed character`.
- [ ] **Step 2: Run to verify failure.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.** Run the file, `tests/unit/web-next-world-editor-model.test.ts` and `tests/e2e/web-next-character-edit-entry.e2e.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(web-next): world characters in three lists with per-list Add"`

### Task 6: web-next workspace placement, duplicate names and publish checks

**Files:**
- Modify:
  - `apps/web-next/src/character-workspace-page.ts`: the Identity stage "Character use" (about :455-490).
  - `apps/web-next/src/character-workspace-model.ts`.
  - `apps/web-next/src/world-editor-character-workspace.ts`: `applyWorldEditorCharacterResult` (about :126).
  - `apps/web-next/src/world-editor-page.ts`: the publish control.
- Tests: extend `tests/unit/web-next-character-workspace-page.test.ts` and `tests/unit/web-next-world-editor-page.test.ts`.

**Interfaces:**
- Consumes: Task 1's `rosterPlacement`, `applyRosterPlacement`, `placementNotes`, `duplicateNameOf`, `isThinWorldCharacter` and `worldPublishIssues`.

Behaviour:
- **Placement:** the same placement controls and notes as Task 3 replace "Character use" and the starting-cast checkbox.
- **Mechanics:** hidden for story-only placements, as today.
- **Duplicate names:** `applyWorldEditorCharacterResult` refuses a duplicate name with the Global Constraints message.
- **Publish:** disabled with the blocking reason, with thin warnings and a Refine shortcut into the workspace.

- [ ] **Step 1: Write the failing tests:**
  - `replaces Character use with Can start as and story placement, showing the notes`. This replaces "edits character use and supporting context flags on Identity" (test :129); keep its supporting-flag assertions.
  - `refuses applying a character whose name duplicates another, ignoring case and surrounding spaces`.
  - `disables Publish without a Can start as character and warns on thin ones`.
- [ ] **Step 2: Run to verify failure.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.** Run both files, `tests/unit/web-next-character-workspace-model.test.ts` and `tests/e2e/web-next-character-workspace.e2e.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(web-next): list placement, duplicate-name refusal and publish checks"`

### Task 7: Campaign creation regression and Part 4a docs

**Files:**
- Test: `tests/unit/world-roster-campaign-creation-regression.test.ts` (new).
- Modify: the user guide page that describes world characters, if one exists under `docs/` (grep "Use in campaigns" and "starting cast"), and `docs/runbooks/deployment.md` only if it lists UI changes per release. Edit `deployment.md` as raw bytes; it holds one Windows-1252 byte that must be kept.

**Interfaces:**
- Consumes: Task 1's `addPreset` and `applyRosterPlacement`, and `buildCampaignCreateRequest` (`packages/client-core/src/campaign-creation-draft.ts`).

- [ ] **Step 1: Write the regression tests:**
  - `offers Can start as characters, and only them, in the starting-character selector`.
  - `ticks Starts in the story characters by default and leaves Available to the story characters unticked`.
  - `caps default ticks at 30 as before`.
  - Build the rosters only through Task 1's presets and placements, and assert through the existing campaign-creation logic: the Nexus candidates at about nexus.js:5253 and 5313, and `buildCampaignCreateRequest`.
- [ ] **Step 2: Run them.** Expected: PASS. They pin today's behaviour, so a failure means Part 4a changed campaign creation: stop and report.
- [ ] **Step 3: Run the regression suites:**
  - `tests/unit/legacy-campaign-creation-ui.test.ts`
  - `tests/unit/campaign-creation-draft.test.ts`
  - `tests/e2e/legacy-ui-campaign-creation.e2e.test.ts`
  - the full unit suite
  - `tsc -p . --noEmit`
  - `pnpm --dir docs build`, if docs changed
  - Expected: PASS.
- [ ] **Step 4: Update the user-facing docs** to describe the three lists and their copy, if such a page exists.
- [ ] **Step 5: Commit**
  - `git commit -m "test: campaign creation unchanged by world roster lists; docs"`

---

## Part 4b — Available as point of view writer (requires Phase 2 deployed; rollback boundary)

### Task 8: Write `pointOfViewEligible` from both world editors

**Files:**
- Modify:
  - `packages/database/src/world-repository.ts`, the create and draft-update handling Phase 2 added at about :132-181. Replace the strip with: store the client's value when the request carries the key, and otherwise keep the stored value by roster id. Archive import paths are unchanged.
  - The authoring-apply strip from Phase 2 Ruling 5, `mergeCharacter` in the world authoring path. Keep the stored value unless the request carries the key.
  - `apps/web/src/character-editor/world-character-editor.ts` and `apps/web-next/src/character-workspace-page.ts`: add the checkbox.
  - `docs/runbooks/campaign-cast.md` and `docs/runbooks/deployment.md`: the rollback boundary.
  - The Phase 4 row of `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`.
- Tests:
  - modify `tests/integration/world-repository*.integration.test.ts`, specifically the Phase 2 I-1 tests;
  - `tests/unit/nexus-world-character-editor.test.ts`;
  - `tests/unit/web-next-character-workspace-page.test.ts`.

**Interfaces:**
- Consumes: `worldPointOfViewEligible(entry)` (`packages/contracts/src/world-library.ts:105`), for the shown default.

Behaviour:
- The **Available as point of view** checkbox sits in Identity in both editors and is always shown in the world host (D-R26).
- It shows `worldPointOfViewEligible(entry)`.
- The editor writes the key only when the author changes the checkbox. An unchanged entry saves without the key, so old worlds keep their bytes.

- [ ] **Step 1: Write the failing tests:**
  - `stores pointOfViewEligible sent on create and on draft update`. This replaces the Phase 2 tests that expected stripping.
  - `keeps the stored value when a draft update omits the key`.
  - `shows the defaulted checkbox and sends the key only after the author changes it`, in both apps.
  - `saves an unchanged world character without pointOfViewEligible`.
- [ ] **Step 2: Run to verify failure.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.**
  - the integration file, both unit files, the System Archive round-trip test and `tests/unit/archive-contracts.test.ts`;
  - `tsc -p . --noEmit`;
  - `pnpm --dir docs build`.
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(world): write Available as point of view from the world editors"`

---

## Carry-forward

- **web-next Suggest cast**, Starts in the story only. It is not ported in Phase 4.
- **World character photos** in the world editor arrive with the tracking R4 slot (Phase 10, D52).
- **Server publish validation** of "at least one Can start as character", if wanted later. The API is unchanged in this phase.
