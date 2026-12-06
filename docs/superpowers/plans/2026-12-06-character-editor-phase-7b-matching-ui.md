# Character Editor Redesign Phase 7b: Matching and Review UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Users can see and undo every automatic match, settle uncertain names in groups or all at once, and choose how a campaign matches characters, in Nexus, the Story page and web-next.

**Architecture:**
- The three hosts already share one panel, `createLegacyCastPanel` (`apps/web/src/campaign-cast-panel.ts`). The feed and the grouped review are built once in that panel, so web-next gets them without a second implementation. The order is still Nexus first: each screen task is tested in the panel before the web-next tasks.
- Grouping and saving answers are plain functions in `packages/client-web`, with no DOM. Each new screen is its own file in `apps/web/src/character-editor/`. The panel (784 lines) only wires them.
- The settings section is one shared component that Nexus and web-next settings both mount.
- The 7a server does nearly everything needed. Task 1 makes three small server changes and adds no migration.

**Tech Stack:** TypeScript ESM, zod v4, PostgreSQL, Vitest with linkedom, Playwright, VitePress.

**Spec:**
- [Character editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md): §7.1, §7.5, §7.8, §9 (row 7 and the follow-up list), D-R7, D-R9, D-R10, D-R16 to D-R18 and D-R24.
- [ADR 0048](../../architecture/0048-confident-character-matching.md) and [ADR 0044](../../architecture/0044-source-scoped-cast-review-decisions.md).
- [Phase 7a plan](./2026-12-06-character-editor-phase-7a-matching-server.md), "Carry-forward to Phase 7b".

## Global Constraints

- **Answer labels, exactly:** **Same as {name}**, **New character**, **Not a character**. Other labels: **Matched automatically**, **Needs attention**, **Not this person**, **Accept all suggestions**, **Automatic when confident**, **Always ask**, section title **Character tracking and matching**. No surface says "main character" in either case.
- **Ambiguity is never settled in bulk.** *Accept all suggestions* skips every group whose `suggestion.answer` is null, and never touches withheld details, Profile Edit Proposals or conflicts.
- **Every automatic match and Learned alias can be undone** from the feed or the character's page. Removing a Learned alias affects future turns only.
- **Not a character** adds a Non-character rule and also dismisses the item. A rule alone does not hide an item with a model-proposed character id.
- **Dismiss** hides the item for its source only and adds no rule (ADR 0044). The Dismissed view and its Undo keep working.
- **Fences.** Every cast write sends the revision, boundary and review revision from the last read or the last write's result. A 409 stops the action and offers **Reload**. The client never retries a 409 by itself.
- **Generation lock.** Check `syncLock()` before every write in the new screens, on every host. Copy while locked: the panel's `GENERATION_LOCK`.
- **Cast editing off.** The panel keeps its Starting-only mode. The settings section shows the rules read-only.
- **Story text and names are untrusted:** use `textContent`, never HTML. web-next may use its `escapeCampaignText` helper only where the surrounding code builds markup.
- **No change to persisted shapes and no migration.**
- Accessibility: results of a write go to a `role="status"` element, focus moves to the next group or the list heading after an answer, and controls are at least 44px high (the dialog's CSS already does this).

## Rulings made while planning

1. **How the upgrade notice knows an old campaign.** `characterMatching: null` means "existed before the upgrade, or imported from an older archive". To make that true, creating a campaign now stores `confident_v3` when the request has no value, the same way it stores `track_and_use`. The notice shows while the setting is null and automatic matching is in effect. Choosing either option stores a value and ends the notice, so nothing else needs to remember a dismissal.
2. **Create from review.** *New character* opens a short form with the name filled in and the story's details listed. Creating then opens the new character's page, which is the shared editor already filled from the evidence. This follows Phase 5's *Add character*. There is no unsaved whole-page editor.
3. **Accept all** creates *New character* groups under the proposed name, without opening the form.
4. **Rule-hidden items cost a world read on every review read.** This needs no server work. *Not a character* dismisses the items it hides, and the server drops dismissed items before it checks rules.
5. **The opt-in browser proof** (`NEXUS_CAST_BROWSER_PROOF=1`) is removed, not repaired. It drives editors that Phase 5 deleted, and the Playwright journeys cover the same paths. Task 2 adds a real-database test for the new answer code.
6. **Settings save at once** in both apps, as Nexus already does for Character tracking. In web-next the tracking control moves out of the *Story behavior* form into the new section.

## Review Focus

1. **Accept all stops partway.** A turn starts or the cast changes after the third of seven groups. The three stay saved, the rest stay in review, and the message says so. (Tasks 2 and 3.)
2. **The panel closes, or the user leaves the story, during Accept all.** No write starts after the one in flight, and nothing is drawn into a closed dialog. (Task 3.)
3. **Undo removes a character.** When the undone match was the only evidence for a character, the result has `removed: true`. The feed says the character left the cast and offers no *Restore*. (Task 4.)
4. **Not a character on a known name.** The server refuses the rule with `cast_non_character_known_name`. The item is still dismissed, and the user is told that no rule was saved. (Task 2.)
5. **Matching settings under limits.** With the installation ceiling off, *Automatic when confident* is disabled with its reason and no upgrade notice shows. With the status unavailable, the section still loads and shows no notice. (Task 5.)

---

### Task 1: Server changes the screens need

**Files:**
- Modify:
  - `packages/database/src/campaign-cast-matching-repository.ts` (`readCastMatchPage`)
  - `packages/database/src/campaign-cast-repository.ts` (`fromWorld`, ~:1209)
  - `packages/database/src/world-repository.ts` (campaign insert, ~:1273)
- Test:
  - `tests/integration/campaign-cast-api.integration.test.ts` (the feed's query test, ~:625)
  - `tests/integration/campaign-cast-point-of-view-eligible.integration.test.ts`
  - `tests/integration/campaign-character-matching-settings.integration.test.ts` (~:87)

**Interfaces:**
- Produces: no signature changes. `POST /campaigns` without `characterMatching` stores `confident_v3`.

- [ ] **Step 1: Write the failing tests.**
  - `the feed reads only the turns its page needs`: with 120 matches on 120 turns and `limit: 20`, spy on the client. The turn ids sent to `effective_turn_narrations` number at most 50, and the page's `matches` equal the unbatched result.
  - `a page fills past corrected turns`: the newest 60 matches cite corrected turns. `limit: 20` still returns the next 20 valid matches, newest first, with the right `nextCursor`.
  - `Add from world keeps a stored untick`: apply a playable entry to an existing character whose `pointOfViewEligible` is `false`. It stays `false`. A character with no stored value still becomes `true`, and so does a new character.
  - `a new campaign stores Automatic when confident`: create without the field and expect the column to be `confident_v3`. Creating with `"strict"` still stores `strict`. Replace the old default-null expectation.
- [ ] **Step 2: Run them** with `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <the three files>`. Expected: the new cases FAIL.
- [ ] **Step 3: Implement.**
  - Feed: call `readCastMatchSources` on slices of 50 eligible matches and stop as soon as the page and its `nextCursor` are known.
  - `fromWorld`: skip `set_point_of_view_eligible` when `target?.pointOfViewEligible === false`.
  - Create: `request.characterMatching ?? "confident_v3"`. Branches still copy the source's value, and imports still keep null.
- [ ] **Step 4: Verify.** Run the three files, `tests/integration/world-campaign-repository.integration.test.ts`, `tests/integration/campaign-archive.integration.test.ts` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(database): batch the match feed, keep a point-of-view untick and store matching on new campaigns`

### Task 2: Client methods, review groups and saving answers

**Files:**
- Modify: `packages/client-web/src/campaign-cast-api.ts`, `packages/client-web/src/index.ts`
- Create: `packages/client-web/src/cast-review-groups.ts`, `packages/client-web/src/cast-review-answers.ts`
- Test:
  - `tests/unit/campaign-cast-api.test.ts`
  - Create `tests/unit/cast-review-groups.test.ts` and `tests/unit/cast-review-answers.test.ts`
  - Create `tests/integration/cast-review-answers.integration.test.ts`. Adapt the real cast application to `ReviewAnswerApi`, and reuse the fixtures of `campaign-cast-discovery.integration.test.ts`.

**Interfaces:**
- Consumes: `castMatchPageSchema`, `forgetCastAliasSchema`, `nonCharacterRuleListSchema`, `normalizeNonCharacterPhrase`, `normalizeCastAlias` from `@infinite-quest/contracts`.
- Produces, on `CampaignCastApi`:

  ```ts
  matches(campaignId: string, input?: { cursor?: string; limit?: number }): Promise<CastMatchPage>;
  forgetAlias(campaignId: string, characterId: string, input: ForgetCastAlias): Promise<CastWriteResult>;
  nonCharacterRules: {
    list(campaignId: string): Promise<NonCharacterRuleList>;
    add(campaignId: string, phrase: string): Promise<NonCharacterRuleList>;
    remove(campaignId: string, phrase: string): Promise<NonCharacterRuleList>;
  };
  /** PATCH /campaigns/:id with only `characterMatching`. */
  setCharacterMatching(campaignId: string, value: CharacterMatchingSetting): Promise<void>;
  ```

- Produces, exported from `@infinite-quest/client-web`:

  ```ts
  type ReviewCandidate = CastCandidateList["candidates"][number];
  type ReviewAnswer = { kind: "same_as"; characterId: string } | { kind: "new_character" } | { kind: "not_a_character" } | { kind: "dismiss" };
  type ReviewGroup = { key: string; names: string[]; suggested: ReviewAnswer | null; targetIds: string[]; items: ReviewCandidate[] };
  function groupReviewIdentities(candidates: readonly ReviewCandidate[], peopleIds: ReadonlySet<string>): ReviewGroup[];

  type ReviewFence = Pick<CastCandidateList, "revision" | "boundary"> & { reviewRevision: number };
  type ReviewUndo = { restore: { candidateId: string; decisionId: string; sourceHash: string }[]; rules: string[] };
  type ReviewAnswerApi = Pick<CampaignCastApi, "resolveCandidate" | "reviewDecision" | "nonCharacterRules">;
  type ReviewAnswerContext = { api: ReviewAnswerApi; campaign: string; key(operation: string, payload: unknown): string;
    /** Asked before every write; false stops without writing. */ canWrite(): Promise<boolean> };
  type ReviewAnswerResult = { fence: ReviewFence; character: CastCharacter | null; undo: ReviewUndo | null; note: string | null; stopped: boolean };
  function answerReviewGroup(context: ReviewAnswerContext, group: ReviewGroup, answer: ReviewAnswer, fence: ReviewFence): Promise<ReviewAnswerResult>;
  function acceptAllSuggestions(context: ReviewAnswerContext, groups: readonly ReviewGroup[], fence: ReviewFence, onProgress: (done: number, total: number) => void):
    Promise<{ accepted: number; total: number; fence: ReviewFence; notes: string[]; stopped: boolean; error: unknown }>;
  function undoReviewAnswer(context: ReviewAnswerContext, undo: ReviewUndo, fence: ReviewFence): Promise<ReviewFence>;
  ```

- [ ] **Step 1: Write the failing grouping tests:**
  - `same_as` items group by their first target, whatever their names. "Dana" and "Dana Reyes" for one character are one group with both names.
  - `new_character` items group by `normalizeCastAlias(name)`. `not_a_character` items group by `normalizeNonCharacterPhrase(name)`, so "The manager" and "a manager" are one group.
  - Items with a null answer group by `normalizeCastAlias(name)` and never join a group that has an answer. `suggested` is null, and `targetIds` is the distinct union of their targets.
  - A `same_as` item whose target is not in `peopleIds`, and an item with no `suggestion` (an older server), both get `suggested: null`.
  - Items with a `resolvedCharacterId` are left out. Groups with a suggestion come first; otherwise the order is by first appearance.
- [ ] **Step 2: Write the failing answer tests,** with a fake API that returns a new revision per write:
  - `each write uses the previous result's revisions`: three `same_as` items send `resolveCandidate` with `action: "attach"` and revisions 5, 6 and 7.
  - `new_character creates once and attaches the rest` to the created character's id, and returns that character. Renaming is the panel's job (Task 3).
  - `not_a_character adds one rule per distinct phrase, then dismisses each item`. `undo.rules` holds only the phrases that were not in the list before.
  - `a refused rule still dismisses` (Review Focus 4). With domain code `cast_non_character_known_name`, `note` is `“{phrase}” is a known name, so no rule was saved. The item was dismissed.` With any other 422, or a phrase over 120 characters, `note` is `No rule was saved for “{phrase}”. The item was dismissed.`
  - `dismiss adds no rule` and returns an undo.
  - `acceptAllSuggestions skips groups without a suggestion` and counts groups, not items.
  - `acceptAllSuggestions stops at the first error` (Review Focus 1): a 409 in group four gives `accepted: 3` and the error, and no later call is made.
  - `canWrite false stops before the next write` with `stopped: true` and no error.
  - `undoReviewAnswer removes the rules first, then restores each dismissal`, following the returned review revisions.
- [ ] **Step 3: Write the failing integration test.** On the real repository, review holds two "Dana" items for an existing character, two new "Brannoc" items and one "the manager" item. `acceptAllSuggestions` leaves the review list empty, creates exactly one "Brannoc", and stores the rule "the manager". `undoReviewAnswer` on a separately answered *Not a character* item brings it back to the list.
- [ ] **Step 4: Run them.** Expected: FAIL.
- [ ] **Step 5: Implement.** The API methods use the routes `/cast/matches`, `/cast/:characterId/forget-alias`, `/cast/non-character-rules` and `/cast/non-character-rules/remove`. Follow the file's `validatedRequest` pattern. `key` payloads include the fence, so a retried request after a lost response reuses its idempotency key.
- [ ] **Step 6: Verify.** Run the four test files and `pnpm check`. Expected: PASS.
- [ ] **Step 7: Commit.** `feat(client): review groups, bulk answers and the matching routes`

### Task 3: Needs attention in groups

**Files:**
- Create:
  - `apps/web/src/character-editor/review-groups-view.ts`
  - `apps/web/src/character-editor/review-create-form.ts`
- Modify:
  - `apps/web/src/campaign-cast-panel.ts` (`loadAttention`, `loadReview`, `openDetail`)
  - `apps/web/src/cast-review-queue.ts` (labels and the old matching copy at :126)
  - `apps/web/public/campaign-cast.css`
- Test: create `tests/unit/review-groups-view.test.ts`; modify `tests/unit/campaign-cast-panel.test.ts`, `tests/unit/character-review-decisions.test.ts` and the affected cases in `tests/e2e/campaign-cast.e2e.test.ts`.

**Interfaces:**
- Consumes: Task 2's groups and answer functions.
- Produces:

  ```ts
  renderReviewGroups(host: HTMLElement, options: {
    groups: ReviewGroup[]; people: CastCharacter[]; editing: boolean; context: ReviewAnswerContext; fence: ReviewFence;
    source(candidate: ReviewCandidate, quote: string): HTMLElement;      // createReviewSource
    onCreate(group: ReviewGroup): void;                                  // opens the create form
    onOneAtATime(group: ReviewGroup): void;
    onChanged(outcome: { message: string; undo: ReviewUndo | null; fence: ReviewFence }): void; // the panel reloads the screen and shows the message
  }): { dispose(): void };
  renderReviewCreateForm(host: HTMLElement, options: { group: ReviewGroup; fieldLabel(path: string): string; submit(name: string): Promise<void>; cancel(): void }): { dirty(): boolean };
  ```

  `openDetail(id, back?: { label: string; action(): void })`: the page's back button uses it instead of **Back to characters**.

- [ ] **Step 1: Write the failing view tests:**
  - A group shows its names, the number of passages, and up to three quotes with their turns. Further quotes sit in a closed `<details>` titled `{n} more`.
  - The three answers are radios. The suggested one is checked. A group without a suggestion has none checked, and its **Accept** is disabled until one is chosen.
  - *Same as* holds a select with `targetIds` first and every other character after them. Its label reads **Same as {name}** for the selected character. Two characters with the same label are told apart the way `cast-review-queue.ts` does today.
  - A character preview (role and last observed turn) shows for the selected target.
  - **Accept all suggestions (N)** counts the groups with a suggestion and is absent when N is 0. Beside it: `3 same as · 1 new · 1 not a character`.
  - Progress reads `Saving 2 of 5…`, and every control is disabled while it runs.
  - Stopping partway calls `onChanged` with `Saved 3 of 7 groups. The story or characters changed, so the rest are still here.` For domain code `cast_generation_active`, the second sentence is the panel's generation lock copy. For any other error it is `The rest could not be saved and are still here.` (Review Focus 1).
  - After `dispose()`, no further write starts and nothing is drawn (Review Focus 2).
- [ ] **Step 2: Write the failing panel tests:**
  - Needs attention shows, in this order: the groups, withheld details, conflicts. Its heading counts come from the `counts` of the same list read.
  - One note under the heading: `Names you confirm can be matched automatically next time. You can remove them on the character's page.`
  - *New character* → **Accept** opens the form with the proposed name and the story's details with their quotes. **Create character** saves, and the new page opens with **Back to review**.
  - A changed name is saved after the create, through `sectionRequest` on the new character, so a world-seeded character uses its own endpoint. If the rename fails, the page still opens and says `The character was created as “{old}”. The new name was not saved.`
  - Leaving the form with a changed name (**Back**, **Close**, Escape) asks first, with **Keep editing** and **Discard**. Put this in one panel-level "unsaved" check beside the page's own; Task 6 adds the Add form to it.
  - After *Not a character* or *Dismiss*, the message offers **Undo**, and Undo brings the group back.
  - Closing the dialog during Accept all starts no further write.
  - One at a time: the buttons read **Same as {name}**, **New character**, **Not a character** and **Dismiss**. **Skip for now**, detail review and the Dismissed view are unchanged.
  - The line under the one-at-a-time heading comes from `characterMatching.effective`. `confident_v3`: `Clear matches are made automatically. These need your answer.` `strict`: `This campaign always asks before matching a character.` The "Unique-name matching" copy is gone.
  - Pending details whose character is no longer in the loaded cast offer only **Dismiss detail**, sent through `review-decisions`.
- [ ] **Step 3: Run them.** Run `pnpm vitest run tests/unit/review-groups-view.test.ts tests/unit/campaign-cast-panel.test.ts tests/unit/character-review-decisions.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Load the list and all characters with the paging and revision checks already in `cast-review-queue.ts`. Move that loader into one shared function instead of writing a third copy; `loadAttention` already has the second. `answerReviewGroup`'s `canWrite` is `syncLock()` plus "this view is still current".
- [ ] **Step 5: Verify.** Run the unit files, `pnpm exec playwright test campaign-cast` and `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit.** `feat(web): settle Needs attention in groups, all at once or one at a time`

### Task 4: Matched automatically, and Learned aliases on the page

**Files:**
- Create: `apps/web/src/character-editor/match-feed-view.ts`
- Modify:
  - `apps/web/src/campaign-cast-panel.ts` (roster action, feed screen, the page's `autoMatches` rows)
  - `apps/web/src/character-editor/character-page-view.ts` (Identity)
  - `apps/web/public/campaign-cast.css`, `apps/web/public/character-page.css`
- Test: create `tests/unit/match-feed-view.test.ts`; modify `tests/unit/campaign-cast-panel.test.ts` and `tests/unit/character-page-view.test.ts`.

**Interfaces:**
- Consumes: `CampaignCastApi.matches`, `forgetAlias`, `detachAttachment`.
- Produces:
  - `renderMatchFeed(host, { api: Pick<CampaignCastApi, "matches" | "detachAttachment">, campaign, editing: boolean, canWrite(): Promise<boolean>, key, current(): boolean, openCharacter(id: string): void, openTurn(turn: number): void, openReview(): void }): void`
  - `CharacterPageOptions.learnedAliases?: { forget(alias: string): Promise<{ subject: CampaignSubject }> }`

- [ ] **Step 1: Write the failing feed tests:**
  - **Matched automatically** is a roster action beside **Needs attention**.
  - An automatic row reads `“{matchedName}” is {characterName}` with the quote and the turn. A confirmed row adds `You confirmed this. “{learnedAlias}” is now a name for {characterName}.`
  - Each row has **Not this person** and links that open the character and the turn. **Load more** uses `nextCursor`.
  - If a later page's revision or boundary differs from the first page's, the feed reloads from the top and says `The list changed and was reloaded.`
  - **Not this person** sends the row's `characterRevision` and the page's revision and boundary, then reloads the feed and says `Undone. The passage is back in Needs attention.` with a button that opens Needs attention. For a confirmed row it also says `“{alias}” is no longer a name for {name}.`
  - When the result has `removed: true`, the message is `Undone. {name} had no other evidence and left the cast.` There is no *Restore* control anywhere in the feed (Review Focus 3).
  - A 409 says `The story or characters changed. Reload the list and try again.` with **Reload**. While locked or with editing off, **Not this person** is disabled and the reason is shown.
  - Empty feed: `No automatic matches yet.`
- [ ] **Step 2: Write the failing page tests:**
  - Identity lists each Learned alias with `Learned from turn {n}` and **Remove**, on every origin that has a cast record, including the Starting Character. With no Learned aliases, nothing is shown.
  - **Remove** calls `forget` and updates the page: `“{alias}” was removed. It affects future turns only.` It is disabled while the page is locked, editing is off, or a section has unsaved edits.
  - The page's match rows use **Not this person**, matching the feed. If the undo removes the character, the panel returns to the list with the feed's message instead of opening a page that no longer exists.
- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement.** Undo goes through `detachAttachment` in both places; share the result-to-message function from `match-feed-view.ts`.
- [ ] **Step 5: Verify.** Run the three unit files, `pnpm exec playwright test campaign-cast campaign-characters-page` and `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit.** `feat(web): Matched automatically feed and removable Learned aliases`

### Task 5: Character tracking and matching settings, and the upgrade notice

**Files:**
- Create:
  - `packages/client-core/src/characters/matching-setting.ts` (exported from the package index)
  - `apps/web/src/character-editor/character-settings-view.ts`
- Modify:
  - `apps/web/public/index.html` (~:275-280) and `apps/web/src/nexus.js` (~:195-250 and the `campaignCastPanel` options, ~:7998)
  - `apps/web-next/src/settings/campaign-editor.ts` and `apps/web-next/src/settings/campaign-fields.ts`
  - `apps/web/src/campaign-cast-panel.ts` (notice on the roster)
- Test:
  - Create `tests/unit/character-matching-setting.test.ts` and `tests/unit/character-settings-view.test.ts`
  - Modify `tests/unit/campaign-cast-panel.test.ts`, `tests/e2e/campaign-cast.e2e.test.ts` (:617, :639), `tests/e2e/settings-campaign-parity.e2e.test.ts`, and every unit suite that asserts the old tracking field (`rg -l "characterTracking" tests/unit`).

**Interfaces:**
- Consumes: workspace status `characterTracking` and `characterMatching`, `trackingSettingView`, `CHARACTER_MATCHING_LIMIT_COPY`, Task 2's `nonCharacterRules`.
- Produces:

  ```ts
  // client-core
  matchingSettingView(status: CharactersWorkspaceStatus["characterMatching"], current: CharacterMatchingSetting | null): {
    value: CharacterMatchingSetting;  // current ?? status?.effective ?? "confident_v3"; a limited campaign shows its stored choice
    options: { value: CharacterMatchingSetting; label: string; help: string; disabledReason: string | null }[];
    statusLine: string; upgradeNotice: boolean;
  };
  // apps/web
  mountCharacterSettings(host: HTMLElement, options: {
    campaignId: string; current: { characterTracking: CharacterTrackingSetting | null; characterMatching: CharacterMatchingSetting | null };
    api: Pick<CampaignCastApi, "workspaceStatus" | "nonCharacterRules">;
    save(patch: { characterTracking?: CharacterTrackingSetting; characterMatching?: CharacterMatchingSetting }): Promise<void>;
    isCurrent(): boolean;
  }): { refresh(): Promise<void>; dispose(): void };
  // the panel gains an option: onMatchingChanged?(campaign: string, value: CharacterMatchingSetting): void
  ```

- **Copy:**

  | Place | Text |
  | --- | --- |
  | *Automatic when confident* help | Clear matches are made for you and can be undone. Unclear names still wait for your answer. |
  | *Always ask* help | Every new name waits for your answer. |
  | Under the options | Applies to turns from now on. Items already waiting stay in Needs attention. |
  | Upgrade notice | Characters are now matched automatically when the match is clear. This applies to new turns only. |
  | Notice buttons | **Keep automatic**, **Always ask** |
  | Rules heading | Not characters |
  | Rules help | These exact phrases are never suggested as new characters. Longer phrases and known names are not affected. |
  | No rules | No phrases yet. Answer “Not a character” in Needs attention to add one. |

- [ ] **Step 1: Write the failing tests:**
  - `matchingSettingView`: both options with labels and help. With `limitedBy: "auto_match_disabled"`, only *Automatic when confident* is disabled, with the contract's copy. `upgradeNotice` is true only for `setting: null` with `effective: "confident_v3"`. It is false when limited, when a value is stored and when the status is missing (Review Focus 5).
  - The section shows the tracking select, the matching radios and the rules, each rule with **Remove**. A removed rule disappears and the status reads `“{phrase}” can be suggested again.` Rules cannot be typed in here; they come from review.
  - A choice saves at once. A failed save shows the saved value again with the error, as tracking does today.
  - Two quick changes save in order, and the control shows the last one.
  - If the status read fails, the controls still work and no notice shows. If the rules read fails, only the rule list shows an error with **Retry**.
  - With `limitedBy: "editing_disabled"` on tracking, the rules have no **Remove**.
  - The roster shows the notice with its two buttons. Either button saves and removes the notice. The panel saves with `api.setCharacterMatching` and then calls `onMatchingChanged`. A failed save keeps the notice and shows the error.
  - web-next: the *Story behavior* form has no tracking select, and its payload never contains `characterTracking`. The new section has the id `characters` and loads from the settings link.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Both apps save with `writeCampaignSettings(…, "behavior", patch)` or its web-next equivalent, then update their cached campaign.
  - Nexus: mount into one `<section>` titled **Character tracking and matching** in place of the old controls. Pass `onMatchingChanged` to the panel: it updates the cached campaign and calls `refresh()`.
  - Story and web-next's story page need no new wiring, because the panel saves through its own API.
  - The component has no form or Save button, so in web-next append it beside `section(…)`, not through it.
- [ ] **Step 4: Verify.** Run the unit files, `pnpm exec playwright test campaign-cast settings-campaign-parity legacy-ui-campaign-creation` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(web): Character tracking and matching settings with the upgrade notice`

### Task 6: Follow-ups in the shared panel

**Files:**
- Modify: `apps/web/src/campaign-cast-panel.ts`, `apps/web/src/character-editor/profile-organize.ts`, `apps/web/src/character-editor/cast-roster-view.ts`
- Test: `tests/unit/campaign-cast-panel.test.ts`, `tests/unit/profile-organize.test.ts`, `tests/unit/cast-roster-view.test.ts`

**Interfaces:**
- Produces: `organizeProfileAction(…)` returns `{ action: HTMLButtonElement; setLocked(locked: boolean): void }`. `CastRosterViewOptions.onInput(query: string)`.

- [ ] **Step 1: Write the failing tests** (the numbers are the spec's follow-up list):
  - **1.** *Organize with AI* is disabled, with the lock reason beside it, when the page opens during a generation and when one starts while the page is open. It is enabled again after the lock clears. An open proposal is kept.
  - **2.** With cast editing off, in both ways of reaching that mode (`castEditing()` false, and the list's capability false), a generation that starts shows the lock on the open page within one poll. `dispose()` and closing stop the poll.
  - **4.** The Add form with a typed name asks before **Back to characters**, **Close** and Escape. **Keep editing** returns to the name. An empty or saved form does not ask.
  - **5.** Type "dan" and open **Add from world** before the search delay ends. On **Back to characters** the search box holds "dan" and the list is filtered by it.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The poll runs while any character page is open, not only a dirty one, on the hosts that poll today. It never runs on the roster. Nexus keeps reading the lock when a page opens and on **Check again**.
  - Add the Add form to Task 3's "unsaved" check.
  - `onInput` stores the typed query at once.
- [ ] **Step 4: Verify.** Run the three files, `tests/unit/web-next-campaign-characters.test.ts` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit.** `fix(web): generation lock, unsaved name and search text in the Characters panel`

### Task 7: web-next follow-ups

**Files:**
- Modify: `apps/web-next/src/story-player-page.ts` (~:325, :367-379, :1326), `apps/web-next/src/campaign-characters.ts`, `apps/web-next/src/campaign-characters.css`, `apps/web/src/campaign-cast-panel.ts` (`open`'s return value)
- Remove: the `NEXUS_CAST_BROWSER_PROOF` case in `tests/integration/world-library.integration.test.ts` with helpers only it uses, and its paragraph in `docs/workflows/testing.md`
- Test: `tests/unit/web-next-story-page.test.ts`, `tests/unit/web-next-campaign-characters.test.ts`, `tests/unit/campaign-cast-panel.test.ts`, `tests/e2e/web-next-campaign-characters-page.e2e.test.ts`

**Interfaces:**
- Produces: the panel's and `createCampaignCharacters`'s `open(…)` resolve to `boolean`. It is true once the list or a character page is shown, and false when loading failed or nothing opened.

`story-player-page.ts` and its test are the repo's top bug magnets. Run `get_risk` first, and keep the diff to the deep link.

- [ ] **Step 1: Write the failing tests:**
  - **6.** When the panel's first load fails, the `#characters` hash stays in the URL. After the panel closes, the tools reload opens the panel again. On success the hash is removed once, and a later reload does not reopen it. The same holds for `#characters/starting`.
  - **7.** In the dark theme, `.cast-dialog` uses `--shadow: 0 12px 32px rgba(0, 0, 0, .5)`.
  - **8.** Playwright at widths 1081, 1200 and 1300: the story header does not overflow sideways, and **Characters** and Campaign Tools are visible, do not overlap and can be clicked.
- [ ] **Step 2: Run them.** Expected: FAIL, except the header test, which may already pass. If it fails, fix the header CSS.
- [ ] **Step 3: Implement.** `openPendingCharacters` clears the pending target and the hash only when `open` resolves true. `reload` runs `load().then(openPendingCharacters)`.
- [ ] **Step 4: Verify.** Run `pnpm vitest run tests/unit/web-next-*.test.ts tests/unit/campaign-cast-panel.test.ts`, the Playwright file and `pnpm check`. `rg -n NEXUS_CAST_BROWSER_PROOF tests docs/workflows` gives no matches. Expected: PASS.
- [ ] **Step 5: Commit.** `fix(web-next): the Characters link survives a failed open; darker dialog shadow; remove the stale browser proof`

### Task 8: Journeys and screenshots in both apps

**Files:**
- Create: `tests/e2e/character-matching.e2e.test.ts` (Nexus and Story) and `tests/e2e/web-next-character-matching.e2e.test.ts`
- Modify: `tests/e2e/helpers/campaign-characters-fixture.ts`. Add stateful handlers for matches, detach, forget-alias, rules, review groups with `suggestion` and `counts`, and the campaign PATCH. Responses are parsed with the contract schemas, so a fixture cannot drift from the server.

- [ ] **Step 1: Write the journeys,** each run on Nexus and web-next:
  - The notice → **Always ask** → the settings section shows *Always ask* → back to *Automatic when confident*.
  - The feed → **Not this person** → the passage is in Needs attention with no answer selected → **Same as** another character → it is gone, and the counts agree on the badge and the list.
  - Accept all with three suggested groups and one ambiguous group: only the ambiguous one remains.
  - **New character** with a changed name → the new page → **Back to review**.
  - **Not a character** → the rule is in settings → **Remove** it.
  - A character's page → **Remove** a Learned alias.
  - A generation that starts during review disables the answers with the lock copy.
  - Keyboard only: answer a group and accept all. Focus lands on the next group, then on the heading.
- [ ] **Step 2: Screenshots** under `CAST_SCREENSHOT_ROOT` (default `test-results/character-matching/`): groups, feed, create form and settings at 390 and 1366. Take web-next in light and dark. Check groups and feed at native 200% zoom with `tests/e2e/helpers/native-zoom.ts`. Open the 390 groups, the dark feed and one zoom shot, and record what each shows.
- [ ] **Step 3: Run** `pnpm exec playwright test character-matching web-next-character-matching campaign-cast campaign-characters-page web-next-campaign-characters-page settings-campaign-parity`. Expected: PASS.
- [ ] **Step 4: Commit.** `test(e2e): matching and review journeys in Nexus and web-next`

### Task 9: Docs and the full test run

**Files:**
- Modify:
  - `docs/player-guide/characters-and-stats.md` (:29-41): the feed, grouped review, the three answers, Accept all, Learned aliases, rules and settings. Remove "Review character changes", "main character" and other labels that no longer exist from the paragraphs you touch.
  - `docs/runbooks/campaign-cast.md` (:297-330): new campaigns store `confident_v3`; null means an older or imported campaign and shows the notice; where each action is in the UI.
  - `docs/review/2026-12-06-web-next-characters-parity.md`: rows for the feed, groups, create from review, Learned aliases, settings and notice, with evidence.
  - `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`: mark the eight follow-ups and row 7 as done. §7.5 says how a new character is created from review (Ruling 2).

- [ ] **Step 1: Write the docs.** Use the UI labels from Global Constraints.
- [ ] **Step 2: Run** `pnpm --dir docs build`, `pnpm check` and `pnpm test` (about 30 minutes; run it in the background). Expected: PASS. Report skipped files separately.
- [ ] **Step 3: Commit.** `docs: matching and review in both apps`, then `docs(spec): mark Phase 7 done` with the commit of Task 8.

---

## Not in this phase

- The persisted "Main character" fallback name (Phase 9).
- Moving Learned aliases to the surviving character on merge.
- Undo of a match that cites two passages still returns only the first passage to review. The feed copy says "the passage".
- Accepting withheld details or Profile Edit Proposals in bulk.

## Release

7a and 7b should reach production together. 7a is the rollback boundary; 7b adds none. After 7b, new campaigns hold an explicit matching value, so their exported archives always carry it. Builds with the Phase 2 readers accept it.
