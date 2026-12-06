# Character Editor Redesign Phase 6: Web-Next Campaign Characters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Web-next reaches the same Characters workspace and read-first character page as Nexus (Phase 5), opened from a visible **Characters** control in the story view, with every older web-next door to the Starting Character closed.

**Architecture:**
- Web-next **hosts the Phase 5 panel itself.** It does not rebuild the panel. `createLegacyCastPanel` (`apps/web/src/campaign-cast-panel.ts`) already runs on two hosts (Nexus and the Story page). Every dependency it has is injected: the API, the lock, the play mode, the profile, organize and navigation.
  - Web-next already imports `apps/web/src/character-editor/*` modules and `apps/web/public/cast-roster.css`.
  - Hosting the same panel gives parity by construction. It also lets web-next delete its older parallel workspace (`characters-workspace*.ts`, ~440 lines).
- "In the web-next design system" means web-next's **semantic tokens** (`apps/web-next/src/theme/tokens.css`), mapped onto the variables the shared stylesheets read. The planned Ember re-skin re-points those same tokens, so this page follows it without further work.
- Task 1 finishes two shared gaps that web-next needs:
  - the panel can be disposed and opened straight onto the Starting Character;
  - the page header shows the current situation (Phase 5 carry-forward, §7.3).
- **No persisted shape and no server change.** This phase is not a rollback boundary and has no deploy gate (D-R7: web-next follows Nexus in the same release train).

**Tech Stack:**
- `packages/client-core` (pure TypeScript).
- `apps/web/src` (the shared panel and page).
- `apps/web-next/src` (Vite, TypeScript).
- Vitest with linkedom.
- Playwright (`tests/e2e`).

**Spec:**
- [Character editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md): §4.2 (web-next doors), §7.3, §7.6, §7.8 and §9 Phase 6.
- [Phase 5 plan](./2026-12-05-character-editor-phase-5-nexus-campaign-characters.md): its Global Constraints are the parity target. See also its "Carry-forward to later phases".

## Global Constraints

- **Parity target.** Every Phase 5 Global Constraint applies unchanged in web-next. That covers:
  - copy;
  - point of view (`pointOfViewCharacterId: null`, `startingCharacterCastWrites: true`);
  - page order;
  - section Edit;
  - mixed-authority saves;
  - the generation lock;
  - cards, filter chips, More actions and the tracking banner;
  - cast-editing-off mode;
  - the *Available as point of view* rules.

  The panel provides all of these. This phase must not fork or re-implement any of them in `apps/web-next`.
- **Copy (§7.8).** The story-view control is labelled **Characters**. No web-next campaign surface says "main character" or "Main Character", in either case. Suites assert this with a negative `/main character/iu` check.
- **Doors to close (§4.2, §7.3):**
  - Campaign Tools' **Characters** and **Edit Character Profile** items (`story-player-tools.ts:125-126`), with the story player's profile dialog and its state (`story-player-page.ts` `characterProfile*`, `story-player-view.ts` "character-profile" dialog, and the CSS at `story-player.css:580-609`);
  - the older workspace `apps/web-next/src/characters-workspace.ts`, `characters-workspace-editor.ts` and `characters-workspace-tools.ts`, including "Edit main character" and "Edit character";
  - the folio **Character** form (`campaign-editor-page.ts` `route.section === "character"`, `character-profile-form.ts`);
  - `apps/web-next/src/campaign-cast-scan-panel.ts`, once nothing imports it.
- **Entry points after this phase:**
  - A visible **Characters** button in the story header, outside Campaign Tools.
  - `#characters` opens the workspace.
  - `#characters/starting` opens the Starting Character's page.
  - The folio **Character** tab shows a link, **Open the Starting Character's page**, to `/app/story/{campaignId}#characters/starting`.
  - The settings link `/app/story/{id}#characters` (`settings/campaign-editor.ts:98`) stays.
- **Token mapping.** Scoped to `.cast-dialog`, in `apps/web-next/src/campaign-characters.css`. This is the full mapping:

  | Shared variable | Web-next value |
  | --- | --- |
  | `--panel` | `var(--surface-entry)` |
  | `--panel-2` | `var(--surface-muted)` |
  | `--line`, `--border` | `var(--rule)` |
  | `--text` | `var(--text-primary)` |
  | `--muted`, `--dim` | `var(--text-secondary)` |
  | `--purple`, `--gold` | `var(--accent)` |
  | `--danger` | `var(--status-error)` |
  | `--success` | `#2e7d4f` (light), `#7fd19b` under `:root[data-theme="dark"]` |
  | `--shadow` | `0 12px 32px rgba(16, 20, 24, .18)` |

  The dialog itself takes `background: var(--surface-page); color: var(--text-primary)`. Do not edit `apps/web/public/*.css` for web-next's sake.
- **Hotspots.** `apps/web-next/src/story-player-page.ts` and `tests/unit/web-next-story-page.test.ts` are the repo's top bug magnets. Run `get_risk` before Task 4, and keep their diffs to the entry, door and dispose changes.

## Review Focus

1. **The story draft survives the workspace.** Text typed in the story composer is unchanged after opening Characters, saving a section and closing. The old dialog promised "Your story draft is preserved". (Task 4 test.)
2. **Leaving the story route while the workspace is open.** Web-next is a single-page app, and disposing the story page must:
   - remove the panel's dialog from the DOM;
   - remove its `beforeunload` listener;
   - stop its lock poll.

   No dialog may outlive the route. (Task 1 and Task 4 tests.)
3. **A generation starts while a section is open.** The page locks with the generation lock reason, and Save stays disabled until **Check again**. This works through the `checkLock` poll. (Task 2 test.)
4. **The deep link `#characters/starting`** opens the Starting Character's page:
   - from a cold load, before the campaign has finished loading;
   - also when the installation has cast editing off, where it opens the Starting-only mode. (Task 1 and Task 4 tests.)
5. **Dark theme.** The page, cards, badges, chips, menu and lock notice stay legible in web-next's dark theme. (Task 5 screenshots in both themes.)

---

### Task 1: Shared panel and page gaps

**Files:**
- Modify:
  - `packages/client-core/src/characters/character-page.ts` (add `situationLine`)
  - `apps/web/src/character-editor/character-page-view.ts` (header)
  - `apps/web/src/campaign-cast-panel.ts` (return value)
- Test:
  - `tests/unit/character-page-model.test.ts`
  - `tests/unit/character-page-view.test.ts`
  - `tests/unit/campaign-cast-panel.test.ts`

**Interfaces:**
- Produces:
  - `situationLine(subject: CampaignSubject): string | null` exported from `@infinite-quest/client-core`.
  - The panel's return value becomes `{ requestClose, open(target?: string | "starting" | HTMLElement | null, opener?: HTMLElement | null): Promise<void>, dispose(): void }`.

- [ ] **Step 1: Write the failing tests.**
  - `situationLine joins location and condition with the turn`:
    - With `state.location` "The docks", `state.condition` "Wounded" and `lastObservedTurn` 7, the result is `"The docks · Wounded, as of turn 7"`.
    - With only the condition, the result is `"Wounded, as of turn 7"`.
    - With neither but a turn, the result is `"Last seen turn 7"`.
    - With no detail (a Starting Character before its cast record loads), the result is `null`.
  - `the page header shows the situation line`. It replaces the bare "As of turn N" assertion in `renders the summary and sections in §7.3 order`.
  - `open("starting") opens the Starting Character's page`. This covers both the cast list and cast-editing-off mode, and an id that is not in the list still lands on the Starting page.
  - `dispose removes the dialog, the beforeunload listener and the lock poll`. Use fake timers. After `dispose()`:
    - `document.querySelector("#campaignCastDialog")` is null;
    - advancing 4 s triggers no `checkLock` call;
    - dispatching `beforeunload` while a section was dirty is not prevented.
- [ ] **Step 2: Run them.** Run `pnpm vitest run tests/unit/character-page-model.test.ts tests/unit/character-page-view.test.ts tests/unit/campaign-cast-panel.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The situation reads the cast detail's flat `profile["state.location"]` and `profile["state.condition"]`, trimmed and with empty values skipped, and the turn from `character.lastObservedTurn`.
  - `"starting"` resolves to the roster entry whose `origin.kind === "protagonist"`. When cast editing is off, it goes through `openStartingOnly()`.
  - `dispose()` closes the dialog without asking, clears `lockPoll`, calls `workspace.dispose()`, disposes `page` and `rosterView`, removes the `beforeunload` listener and removes the dialog element. Hold the listener in a named constant.
- [ ] **Step 4: Verify.** Run the three files, plus `tests/unit/character-doors.test.ts` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web): character page shows the current situation; the panel opens on the Starting Character and can be disposed`.

### Task 2: The web-next host and its styles

**Files:**
- Create:
  - `apps/web-next/src/campaign-characters.ts`
  - `apps/web-next/src/campaign-characters.css`
- Modify: `apps/web-next/src/bootstrap.ts`. Import `../../web/public/campaign-cast.css`, `../../web/public/character-page.css` and `./campaign-characters.css` after the existing `cast-roster.css` import.
- Test: create `tests/unit/web-next-campaign-characters.test.ts`.

**Interfaces:**
- Consumes: the Task 1 panel API, `characterPageProfile` from `apps/web/src/campaign-cast-panel.ts`, and `playModeForTurnControl` from client-core.
- Produces:

  ```ts
  createCampaignCharacters(options: {
    api: ReturnType<typeof createNexusApiClient>; // story-player-composition's `composition.api`
    cast?: CampaignCastApi;
    campaignId(): string | null;
    turnControlStyle(): unknown;
    generationActive(): boolean;
    navigateToTurn(turn: number): Promise<void>;
  }): {
    open(target?: "starting" | string | null, opener?: HTMLElement | null): Promise<void>;
    dispose(): void;
  }
  ```

- [ ] **Step 1: Write the failing tests:**
  - `wires the panel to web-next's API`. Opening the workspace and saving a Starting Character section calls `api.campaigns.updateCharacterProfile`. Organize calls `api.campaigns.organizeCharacter`. The lock reads `api.generation.syncStatus`, which is locked when `pendingGeneration` is set or `generationRecovery.status === "recoverable"`.
  - `play mode follows the campaign's turn control`. `"action_only"` hides *Available as point of view*, and `"flexible_scene"` shows it. Any other value is treated as `"flexible_action"`, matching `story.js` `campaignTurnControlStyle()`.
  - `cast editing follows the list capability`. When the list reports `capabilities.castEditing: false`, the Starting-only mode opens with its note. The host passes `castEditing: () => true`; the panel decides from the list.
  - `a generation that starts while a section is open locks the page` (Review Focus 3):
    - `generationActive()` flips to true after Edit;
    - within one poll the page shows the lock reason and Save is disabled;
    - after the lock clears, **Check again** re-enables Save.
- [ ] **Step 2: Run them.** Run `pnpm vitest run tests/unit/web-next-campaign-characters.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `campaign-characters.ts` as a thin adapter over `createLegacyCastPanel`, with `api: options.cast ?? createCampaignCastApi()`. Then write the token mapping CSS from Global Constraints.
- [ ] **Step 4: Verify.** Run the new file and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web-next): host the Characters workspace with web-next tokens`.

### Task 3: The folio Character tab becomes a link

**Files:**
- Modify: `apps/web-next/src/campaign-editor-page.ts`, at the `route.section === "character"` branch (~:271) and the `character-form` submit branch (~:336).
- Delete: `apps/web-next/src/character-profile-form.ts`, if `characters-workspace.ts` is its only other importer. Otherwise delete it in Task 4.
- Test: `tests/unit/web-next-campaign-editor.test.ts`.

- [ ] **Step 1: Write the failing test** `the Character tab links to the Starting Character's page`:
  - the section contains one link with the text **Open the Starting Character's page** and `href` `/app/story/{campaignId}#characters/starting`;
  - it contains no `form`, `input` or `textarea`;
  - no request goes to `/character-profile`.

  Remove the tests that saved through the folio form.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement.** Render the link with a one-line explanation: "Characters are edited in the story's Characters workspace." Drop the profile read, the save branch and the form import.
- [ ] **Step 4: Verify.** Run `pnpm vitest run tests/unit/web-next-campaign-editor.test.ts` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(web-next): folio Character links to the Starting Character's page`.

### Task 4: Story view entry; close the story player's doors

**Files:**
- Modify:
  - `apps/web-next/src/story-player-tools.ts` (remove the two items; add the header button markup)
  - `apps/web-next/src/story-player-page.ts` (wire `createCampaignCharacters`; hash; dispose; remove `characterProfile*` and `edit-character-profile`/`save-character-profile` handling)
  - `apps/web-next/src/story-player-view.ts` (remove the `"character-profile"` dialog)
  - `apps/web-next/src/story-player.css` (remove the profile-field and `.characters-workspace` rules)
  - `apps/web-next/src/story-route.ts` (hash parser)
- Delete:
  - `apps/web-next/src/characters-workspace.ts`, `characters-workspace-editor.ts`, `characters-workspace-tools.ts`;
  - `apps/web-next/src/campaign-cast-scan-panel.ts` and `character-profile-form.ts`, if they have no importers left;
  - `tests/unit/web-next-characters-workspace.test.ts`, after moving any behaviour the panel suites do not already cover into `tests/unit/web-next-campaign-characters.test.ts`. List each moved or dropped test in the commit body.
- Test: `tests/unit/web-next-story-tools.test.ts`, `tests/unit/web-next-story-page.test.ts`, and a new `tests/unit/web-next-story-route.test.ts`.

**Interfaces:**
- Consumes: Task 2's `createCampaignCharacters`.
- Produces: `charactersHashTarget(hash: string): "workspace" | "starting" | null` in `story-route.ts`. `#characters` gives `"workspace"`, `#characters/starting` gives `"starting"`, and anything else gives `null`.

- [ ] **Step 1: Write the failing tests:**
  - `Campaign Tools no longer lists Characters or Edit Character Profile`.
  - `the story header has a visible Characters button that opens the workspace`. Focus returns to it on close.
  - `charactersHashTarget` covers the three cases above.
  - `#characters/starting opens the Starting Character's page after the campaign loads` (Review Focus 4).
  - `the story draft is unchanged after opening Characters, saving and closing` (Review Focus 1).
  - `disposing the story page removes the Characters dialog` (Review Focus 2).
  - `no "main character" text and no Edit Character Profile control anywhere in the story page`.
- [ ] **Step 2: Run them.** Run `pnpm vitest run tests/unit/web-next-story-tools.test.ts tests/unit/web-next-story-page.test.ts tests/unit/web-next-story-route.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The header button uses `data-story-characters` and sits beside the Campaign Tools disclosure. It is disabled until a campaign loads.
  - Pass `generationActive: () => projection.generation !== null`, `turnControlStyle: () => composerCampaign()?.turnControlStyle`, and `navigateToTurn: turn => history.loadTurn(turn)`.
  - Call `dispose()` in the page's `dispose`.
- [ ] **Step 4: Verify.** Run the full web-next unit set (`pnpm vitest run tests/unit/web-next-*.test.ts tests/unit/story-player-ui.test.ts`) and `pnpm check`. Expected: PASS. Then run `rg -n "characters-workspace|character-profile-form|Edit Character Profile|Edit main character" apps/web-next/src`. Expected: no matches.
- [ ] **Step 5: Commit.** Message: `feat(web-next): Characters in the story view; close the older character doors`.

### Task 5: Journeys, screenshots and suite updates

**Files:**
- Create: `tests/e2e/web-next-campaign-characters-page.e2e.test.ts`. Model it on `tests/e2e/campaign-characters-page.e2e.test.ts`, its stateful fixture and `tests/e2e/helpers/native-zoom.ts`.
- Modify or delete the suites that reach the removed doors: `web-next-cast-editor`, `web-next-characters-sheet`, `web-next-characters-lifecycle`, `web-next-character-native-zoom` and `web-next-character-edit-entry`. Rewrite each test onto the page, or delete it and name its replacement in the commit body.

- [ ] **Step 1: Write the journeys.** They are the same as Phase 5's four origins, run on `/app/story/{id}`:
  - The **Characters** button opens the workspace, with the Starting Character listed first.
  - **Starting Character:**
    - a mixed Story save writes `PUT /character-profile` then `PATCH /cast/<starting>`, and shows "Saved Personality and Goals.";
    - Undo restores both;
    - Organize → Apply makes one PUT with `editSource: "ai_organized"`.
  - **Starting Cast, Discovered and Added:**
    - an Identity edit saves through the right endpoint, and Undo works;
    - More actions holds exactly Merge, Remove, Add to world draft and Ignore;
    - ticking *Available as point of view* in Identity, saving and reloading leaves it ticked.
  - The folio link opens the Starting page. `#characters/starting` works from a cold load.
  - Every journey asserts that no second editor is reachable: no Edit Character Profile, Edit main character or Edit character button, and no `/main character/iu` text.
- [ ] **Step 2: Screenshots** go under `CAST_SCREENSHOT_ROOT`, defaulting to `test-results/web-next-campaign-characters-page/`:
  - cards and each origin's page at 390 and 1366, in light and dark theme (Review Focus 5);
  - native 200% zoom for each origin through the shared helper, with its full checks.
  - Open at least the cards-390-dark, starting-1366-light and one zoom shot, and record what each shows in the report.
- [ ] **Step 3: Run** `pnpm exec playwright test web-next-campaign-characters-page web-next-cast-editor web-next-characters-sheet web-next-characters-lifecycle web-next-character-native-zoom web-next-character-edit-entry campaign-characters-page`. Expected: PASS.
- [ ] **Step 4: Commit.** Message: `test(e2e): web-next Characters workspace journeys for every origin`.

### Task 6: Parity checklist and docs

**Files:**
- Create: `docs/review/2026-12-06-web-next-characters-parity.md`.
- Modify:
  - `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`: §7.6 and the Phase 6 row.
  - `docs/superpowers/plans/2026-12-05-character-editor-phase-5-nexus-campaign-characters.md`: mark the header-situation carry-forward as delivered in Phase 6.

- [ ] **Step 1: Write the parity checklist.** It has one row per Phase 5 Global Constraint bullet, with columns Constraint | Nexus | Story page | Web-next | Evidence. Evidence is the test name or screenshot that shows it. Any row without web-next evidence is a gap: fix it before Step 3, or record it in the checklist with a reason.
- [ ] **Step 2: Correct spec §7.6** to match Ruling 13. "When a Starting Cast Character is seeded" becomes: "When a Starting Cast Character is seeded at campaign creation, or added from the world by the user". Keep "Discovered Characters start unchecked", and say that Added characters created by name start unchecked.
- [ ] **Step 3: Mark the Phase 6 row** `Done (commit <the Task 5 commit>)`, in a separate commit after the checklist commit, as Phase 5 did.
- [ ] **Step 4: Run** `pnpm --dir docs build`. Expected: PASS.
- [ ] **Step 5: Commit.**
  - First: `docs: web-next Characters parity checklist and spec §7.6 seeding rule`.
  - Then: `docs(spec): mark Phase 6 done`.

---

## Carry-forward to later phases

- **Phase 7:** the Matched automatically feed and grouped Needs attention go into the shared panel, so both apps get them at once.
- **Phase 8:**
  - the Point-of-View id API;
  - the **Point of view** badge and the Pin rule follow it;
  - the untick warning (D-R23);
  - the selector in both apps.
- **Phase 10:** photos replace the initials avatar.
- **Phase 7b:** the follow-ups from Phases 5 and 6, listed under the phase table in §9 of the spec. They include the Add from world untick and the Add form's unsaved name.
- **Phase 9:** the persisted "Main character" fallback name.
