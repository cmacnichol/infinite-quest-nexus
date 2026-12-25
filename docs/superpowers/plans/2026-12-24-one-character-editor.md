# One Character Editor for Worlds and Stories

**Goal:** A character is edited on the same page, with the same buttons and the same words, whether it belongs to a world or to a story.

**Status:** Proposal. Nothing here is started. The saving faults in the world character workspace are fixed separately on `fix/world-character-saving` and do not depend on this plan.

**Scope:** The web interface at `/app/` (Web-Next). Nexus gets no new editor, because it is due to be removed when the two interfaces are merged.

**Note of 2026-12-25:** The user wants to edit several characters and save them as one draft revision. `fix/character-workspace-clarity` does that for the workspace. Step 2 as written saves each character by itself, so it needs a new decision before it starts: keep the edits in the draft on the page, or have the server collect them.

## Why

| | World character | Story character |
| --- | --- | --- |
| Where | A page of its own, away from the world | A page inside **Characters** |
| Shape | Six steps: Method, Identity, Story, Appearance, Mechanics, Review | One page of sections, each with **Edit** |
| Saving | One button at the end; the result travels back through browser storage | Each section saves at once, with Undo |
| AI for one section | **Refine with AI** | None |
| AI for blank fields | None. **Generate** replaces the whole character | **Flesh out**: one suggestion for each blank field, each with its own checkbox |
| Two edits at the same time | The world page compares copies of the draft | The server refuses, and the page offers **Compare latest** |
| Photo | On the world page, not in the workspace | On the page |

Most of the saving faults fixed on that branch came from the same place. The world workspace holds a copy of the character and of the whole draft, and must bring its result back to a page that may have changed. The story page has no such trip. It sends one change to the server and shows the answer.

## What exists already

- `CharacterSubject` in `packages/client-core/src/characters/subject.ts` has a `world` host.
- `fieldPolicy` already answers for it: every field is editable and its write target is `world-draft`.
- `editorFieldsFor` gives both editors their fields, labels and hints from one list.
- `createPhotoControl` serves both. For a world it already saves one character's photo on the server and returns the new draft revision. That is the pattern for step 2.
- `isThinWorldCharacter`, `characterExpansionNote` and the placement rules are shared.

Only the page is missing: `buildCharacterPage` and `mountCharacterPage` accept a `CampaignSubject`, not a `CharacterSubject`.

## The page

The story's character page becomes the only editor. What differs comes from the host:

| Part | World | Story |
| --- | --- | --- |
| Appearance, Story, Identity, Notes | Same | Same |
| Lists (Can start as, Starts in the story, Available to the story) | Shown | Not shown |
| Statistics and trackers | Editable | Shown for the Starting Character in Game campaigns |
| Current situation, evidence, conflicts, Learned aliases | Not shown | Shown |
| Pin, Ignore, Merge, Add to world draft | Not shown | Shown |
| Taking a character out | **Remove** with Undo | **Remove** and **Restore** |
| Photo, Flesh out, Refine, Organize with AI | Same | Same |

## Decisions to confirm

1. **Layout.** Use the story page, not the six steps. The six steps suit a first character, but every later edit must pass through them.
2. **Saving.** A section of a world character saves at once, as in a story. **Save draft** stays for the rest of the world. This needs a server command that saves one character (step 2), so that unsaved world edits are neither sent nor blocked.
3. **AI.** Offer three actions in both places: **Flesh out** for the blank fields, **Refine** for one section, and **Write from a description** for the whole character. All three show suggestions with checkboxes. None replaces text without a choice.
4. **New worlds.** Before a world exists there is no draft on the server. The same page then writes to the draft in the browser until **Create world**. The alternative is to create the draft at the first character, which is simpler but leaves unfinished worlds in the library.

## Steps

Each step is one pull request and leaves the app usable.

### 1. The page accepts a world character

- Widen `buildCharacterPage`, `buildSubjectSheet` and `mountCharacterPage` from `CampaignSubject` to `CharacterSubject`.
- Move what only a story has (evidence, conflicts, situation, story actions) behind optional host functions. Several are optional today: `reload`, `retraction`, `learnedAliases`.
- **Files:** `packages/client-core/src/characters/{character-page,sheet,action-policy}.ts`, `apps/web-next/src/characters/character-page-view.ts`.
- **Done when:** the existing story page tests pass unchanged, and a world character renders the right sections in a unit test. Nothing changes for users.

### 2. The server saves one character of a draft

- `PATCH /api/v1/worlds/:worldId/characters/:characterId`, beside the photo routes, with the changed fields, the character as it was loaded, and an idempotency key.
- It applies the change to the current draft. It refuses with 409 only when **the same fields of the same character** changed since they were loaded. Another edit in the draft does not block it.
- It checks duplicate names and the list rules with the shared functions, and returns the character and the new draft revision.
- The durable proposal apply (`mergeCharacter` in `authoring-world-apply-adapter.ts`) uses the same command, so there is one way to write a character.
- **Tests:** integration tests for a draft that moved on, for the same character changed twice, for a repeated request, and for another owner.

### 3. The World Editor opens the page

- Selecting a character in **Characters** opens the shared page beside the lists, in place of the summary, the inline fields and **Edit in character workspace**.
- Placement, statistics and trackers become sections. **Advanced JSON** stays.
- The advice "Only a name so far" and "Needs expansion" links to **Flesh out**.
- **Keep:** unsaved world edits while a character is saved. The page takes the new revision and only that character from the answer.
- **Done when:** a character can be added, edited, moved, given a photo and saved without leaving the world, at 1,440 and 390 pixels.

### 4. The same AI actions in both

- **Flesh out** for world characters. The server writes a complete character, as today, and the page offers only the blank fields as suggestions.
- **Refine** for story characters, with the story's fences on evidence and revision.
- **Write from a description** replaces **Generate character**, with one suggestion for each field.
- A saved proposal shows as a line on the character: *Writing…*, then *9 suggestions are ready*. The story page does this today for automatic runs (`FleshOutJobProposals`). It replaces the list of saved proposals and the panel with proposal numbers.
- **Done when:** a proposal that finishes after the page was closed waits on its character, and its suggestions still apply after the draft moved on.

### 5. New worlds and retirement

- The new-world pages, **From a concept**, **Suggest a cast** and the entity conversion open the same page.
- Remove `character-workspace-page.ts`, `character-workspace-session.ts`, `character-workspace-model.ts`, `character-workspace-sanitizer.ts`, `world-editor-character-workspace.ts`, `authoring-character-parent.ts` and `character-proposal-list.ts`, about 2,400 lines.
- `/app/characters/…` and `?authoringCharacter=…` lead to the character in its world, so that old links and proposals still work.
- Update the guide, the player guide and `apps/web-next/DESIGN.md`.

## Faults that this plan removes

Found while the saving faults were fixed, and left alone because the step that removes them is above:

| Fault | Removed by |
| --- | --- |
| The way back needs the whole draft twice in browser storage, at most 512 KiB. A large world cannot open the workspace. | 3 |
| **Refine with AI** is off while any proposal is open. | 4 |
| Choosing **Review available results** replaces typed text without a question. | 4 |
| A reopened proposal keeps the lists of the original character, not those chosen in the saved review. | 4 |
| The Review step says "AI-assisted draft" when AI-assisted is only selected and nothing was generated. | 5 |
| The page shows internal text, such as "Proposal 6ff9692e-…: awaiting review" and "Retry character:hero". | 4 |

## Risks

- `campaign-cast-panel.ts` and `character-page-view.ts` change often. Step 1 touches both. Merge other open work on the cast panel first.
- Step 2 is the first writer that changes part of a draft without sending all of it, apart from the photo. Older servers do not know it, so the page must fall back to **Save draft** when the command is missing.
- Until step 5, both the workspace and the page can write a world character. They use the same command from step 2, so neither can undo the other.
