# Character Editor and automatic matching redesign

Status: **Decisions recorded 2026-12-02 (§8) — awaiting final approval.** Date: 2026-12-02. Baseline: `main` at `2fb32003`.

This brief starts a complete redesign of character editing, automatic character matching and Point-of-View switching, with one aim: make them easier to use. It gathers every character change since the unified editor work (2026-11-08) and the R0 reader release (#221–#223), reverses one earlier decision, and proposes a phased plan. Task-level implementation plans follow per phase once this brief is approved.

Terms follow `CONTEXT.md` → *Characters and cast*.

## 1. Scope

| Surface | In scope | What it is for |
| --- | --- | --- |
| **World editor — character roster** | Yes, redesigned | Author the world's characters: the **eligible Starting Characters** a new campaign can begin as, and the **Starting Cast** NPCs a campaign begins with. |
| **Campaign Characters workspace** | Yes, redesigned | One editor for every Cast member of a running campaign, the Starting Character included. |
| **Automatic matching and review** | Yes, redesigned | How story-found characters are matched to known ones, and how the user handles what could not be matched. |
| **Point-of-View selector** | Yes, new | A selector in the story viewer (Storyteller mode) listing the characters marked *Available as point of view*; the chosen character is sent to the provider as the POV without the player writing it. |
| **Campaign creation character selector** | **No — stays as it is** | Only picks the Starting Character (and ticks Starting Cast) from what the world authored. It is a picker, not an editor, and is not merged into anything. |

## 2. The reversed decision

The [character tracking design](2026-11-30-character-tracking-and-cast-generation-design.md) §4 listed as a non-goal:

> Merging the Starting Character's profile editor into the Supporting Character editor.

**That non-goal is withdrawn. In a campaign, the Starting Character and Supporting Characters are edited in one editor.**

- The Starting Character is only the character the campaign *began* with (D7, D28), not "the player" for the whole campaign.
- In Storyteller mode any Cast member who is not removed or ignored can be the Point-of-View Character (D19), and every turn already records its POV id (ADR 0046). After switching ships, a separate main-character editor would edit the wrong person.
- The Starting Character already has a cast row, receives state Observations (R0, D41) and will get review proposals for lasting changes (D43), like a Starting Cast Character with an authored profile.
- The 2026-12-01 [UI review](../../review/2026-12-01-character-tracking-ui-review.md) found "two doors to one person" in both apps.

Unchanged: the Starting Character is fixed per campaign (ADR 0046), cannot be removed or merged, and its authored profile outranks story Observations for lasting fields (D1, D21, D43).

This brief also supersedes two further tracking-design decisions:

- **D8** (POV switching UI postponed): the story-viewer POV selector is now built in this redesign (§7.6).
- **D19** (any Cast member not removed or ignored is a valid POV): eligibility is now an explicit per-character **Available as point of view** setting (§7.6).

## 3. Changes this redesign must incorporate

Nothing below may regress.

| Source | What it gave |
| --- | --- |
| [Unified editor and starting cast](2026-11-08-unified-character-editor-and-starting-cast-design.md), ADR 0042 | One field registry; Character use `campaignUse` (playable / supporting / both); `startingCastDefault`, `alwaysInContext`; Starting Cast with authored origin + campaign edits; editor contexts `world-draft`, `campaign-main`, `campaign-preset`, `campaign-supporting`. |
| [Nexus authoring workspace](2026-11-14-nexus-character-authoring-workspace-design.md) | Registry-grouped sections, Organize, retained guidance, duplicate-name protection. |
| [Review dismissal and retraction](2026-11-14-character-review-dismissal-and-retraction-design.md), ADR 0044 | Source-scoped dismissals and restore; Retraction with preview. |
| [Editor usability](2026-11-15-character-editor-usability-design.md) (#213), ADR 0045 | Roster badges (B4), tracking status (B5), live search (B6), edit on the sheet with per-path write routing (B7), fenced Undo (B8), provenance (B9), *This is wrong* (B10), conflict picker (B11), State Edit precedence (B1). Follow-ups: dirty tracking, inline sheet disposal, navigation guard, save-completion guard. |
| AI help | *Refine one section with AI* (both world editors); world *Suggest cast*; Draft from story (to be replaced by Flesh out, D36). |
| Web-next world workspace | Mechanics table editor, registry field guidance, Use and context flags on Identity, open existing characters on Review. |
| Matching: ADR 0041, auto-match plan, #208, #212 | `unique_name` identity policy; detach (undo an automatic attachment); deterministic mentions; merge/promote with preview; installation Settings for matching and merging; review decisions. D38: new campaigns default to `unique_name`. |
| R0 readers (#221, ADR 0046) | POV id per turn; Starting Character state Observations; structured appearance and `state.status`; campaign and world photo links; campaign character settings; cast archive v6. |
| #222, #223 | Readable unique field labels, current last-seen for the Starting Character, review counts that agree, web-next tab titles; tracking continues after a permanently failed turn. |
| Tracking design R1–R4 | Slots for status, POV situation, Flesh out (From the story / Suggested), reference photo, Auto toggles, Character tracking setting; Storyteller hides mechanics (§8). |

## 4. Current state and problems

### 4.1 World editor roster

- Nexus authors world characters in the legacy `nexus.js` character dialog (`characterCampaignUse`, `characterStartingCastDefault`, `characterAlwaysInContext` at [nexus.js:3145](../../../apps/web/src/nexus.js)), wrapped by `character-editor/workspace.ts`. Web-next uses `character-workspace-page.ts` / `world-editor-character-workspace.ts`.
- The roster is one flat list. Whether a character is a possible Starting Character, a Starting Cast NPC or both is a select inside each character's form, so an author cannot see at a glance who a new campaign can start as and who it starts with.
- Adding an NPC and adding a playable character use the same "add character" path; the author must remember to change Character use afterwards. Suggest cast creates supporting entries, AI character generation creates playable ones by default.
- Mechanics are shown for supporting entries although they are never applied unless that character is chosen as the Starting Character.

### 4.2 Campaign editor split

| Concern | Starting Character | Supporting Characters |
| --- | --- | --- |
| Storage | `campaign.character_profile` (own revision), mirrored into its cast row ([campaign-cast-repository.ts:128](../../../packages/database/src/campaign-cast-repository.ts)) | Cast journal |
| Write endpoint | `PUT /api/v1/campaigns/:id/character-profile` (+ `/organize`) ([server.ts:1505](../../../services/api/src/server.ts)) | Cast routes |
| Server guard | Every cast mutation throws `cast_protagonist_read_only` | — |
| Editor context | `campaign-main` ([editor-model.ts:5](../../../packages/client-core/src/characters/editor-model.ts)) | `campaign-preset`, `campaign-supporting` |
| Nexus | *Edit Character Profile* dialog ([story.js:5922](../../../apps/web/src/story.js)) via `mountMainCharacterWorkspace`, plus an "Edit main character" button in Characters | Characters panel ([campaign-cast-panel.ts](../../../apps/web/src/campaign-cast-panel.ts)) |
| web-next | Folio *Character* page and a `kind: "main"` branch in [characters-workspace.ts](../../../apps/web-next/src/characters-workspace.ts) | Characters dialog under Campaign Tools |
| Provenance / lifecycle | None | Badges; Pin, Ignore, Remove, Restore, Merge, Undo merge, Add to world draft |

Plus the UI review's findings: Characters is hidden in Setup / Campaign Tools; bare-button lists; up to 15 per-field Edit buttons and a separate "Edit character"; actions before information; no status, photo or POV indicator.

### 4.3 Automatic matching and review

- **Defaults are strict.** Existing campaigns use `strict` identity matching, which needs lexical corroboration almost no prose provides, so most returning characters land in review. `unique_name` exists (ADR 0041) but is opt-in per installation and only new campaigns default to it (D38).
- **Review is a wall.** 25 items as chip buttons; obvious duplicates (a first name next to the full name, the same person twice) and non-characters ("your father", "manager") are listed like real people.
- **One at a time, no suggestion.** Each item has a free-text box plus a separate dropdown to find a match; no likely match is pre-selected.
- **Automatic attachments are invisible.** Detach exists, but there is no place that lists what was matched automatically, so the user cannot check or undo it without hunting.
- **Settings are scattered.** Matching and merging live in installation Settings; tracking options per campaign; the operator flags act as a ceiling.

## 5. Goals

1. **World editor shows the campaign's starting line-up.** Two clear groups — *Can start as* (playable / both) and *Starts in the story* (supporting / both, with Starting Cast default on) — each with its own Add action, so authors add an eligible Starting Character or a Starting Cast NPC directly.
2. **One campaign editor.** Every Cast member opens the same page in one Characters workspace, reached from a visible control in the story view of both apps.
3. **Differences are field policy, not editor type.** Visibility, ownership and save target are decided per field from the character's origin, the Play Mode and capabilities — never from "is this the main character".
4. **POV-ready.** "Started as" and "Point of view" are independent badges; no client code treats the Starting Character as the controlled character.
5. **Read-first pages** with one editing model and rare actions in an overflow menu.
6. **Matching needs less of the user.** Confident matches happen automatically and are visible and undoable; uncertain ones arrive grouped, with a suggested answer pre-selected, and can be settled in bulk; non-characters do not reach review.
7. **Switch point of view without writing it.** In Storyteller mode the player picks the POV character from a selector in the story viewer; the provider is told who the POV is.
8. **Shared everywhere.** World editor and campaign editor render from the same `client-core` model and components; Nexus and web-next reach parity, web-next in its own design system.

## 6. Non-goals

- Changing the campaign creation selector (§1).
- POV switching in Game mode (needs per-character stats, D14).
- Chapter records (D20); runs of the same POV id remain the only chapter data.
- Per-character stats (D14, D15). Mechanics stay campaign-owned this round.
- Making the Starting Character removable, mergeable or replaceable in a campaign.
- Changing world-version immutability or the world roster storage name (`playableCharacters`, ADR 0042).
- In-band cast updates from the story turn (tracking design §12) — a separate project, though §7.4 is designed to accept it later.
- Relaxed fact validation itself (workstream B); matching here concerns *identity*, not field facts.

## 7. Proposed design

### 7.1 One shared editor, three hosts

One `client-core` editor model and one set of components serve three hosts:

| Host | Characters | Context |
| --- | --- | --- |
| World editor | Roster entries of a world draft | `world` |
| Campaign Characters workspace | Cast members | `campaign` |
| Review | A candidate being matched or created | `campaign` (create / attach preview) |

`campaign-main`, `campaign-preset` and `campaign-supporting` collapse into `campaign`. A pure function decides each field:

```
fieldPolicy(host, character, path, { playMode, capabilities, castVersion })
  → { visible, editable, kind: "authored" | "correction" | "state", writeTarget, provenance, lockedReason }
```

- **Authored origin** (Starting Character, Starting Cast): stable fields are authored-profile edits with *Reset to world* where an origin value exists; story disagreements become review proposals (D43).
- **No authored origin** (Discovered, Added): stable fields are Corrections with "Story differs · Use story value" (B9).
- **State fields** (`state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status`): State Edits with B1 precedence for every origin. Status follows D49.
- **Mechanics**: in the world editor, shown only when Character use is playable or both; in a campaign, only in Game mode on the character whose stats are active (today the Starting Character). Hidden, never deleted, otherwise.

### 7.2 World editor roster

- Two grouped lists — **Can start as** and **Starts in the story** — with "both" characters appearing in each, marked once as *Both*. Each group has its own **Add** (blank, from AI concept, or *Suggest cast* for the second group), which presets Character use and `startingCastDefault`.
- A third, collapsed group, **Available to the story**, holds supporting entries with Starting Cast default off (world canon that can be seeded on first appearance).
- Moving a character between groups is a Character use change with an inline explanation of what it affects (selectable at campaign creation, ticked by default, mechanics applied).
- Same page and section layout as the campaign editor: Identity, Appearance, Story, Mechanics (playable only), Notes, photo (D23). Refine with AI and Organize per section. Duplicate-name protection across both groups.
- **Available as point of view** checkbox on every world character (D-R12, D-R14). It is the campaign default when the character is seeded; the campaign may change it. Characters in *Can start as* show it checked, because whichever one a campaign starts with is always eligible.
- Validation: at least one character in *Can start as* before a world version can be published (already required by campaign creation; surface it in the editor). A *Can start as* character with only a name is allowed with a "thin profile" warning and a Refine with AI shortcut (D-R11).
- Nexus moves off the legacy `nexus.js` dialog onto the shared components; web-next's workspace adopts the grouped roster.

### 7.3 Campaign Characters workspace

- **Entry:** a visible *Characters* control in the story view. Nexus retires *Setup → Edit Character Profile*; web-next's folio *Character* page becomes a link to the Starting Character's page; Characters leaves Campaign Tools.
- **List:** cards with photo or initials, name, role line (≤120 code points), badges — *Started as*, *Point of view*, status, Pinned, Needs review (n), Conflict (n) — and "Last seen turn N". Instant search; filter chips.
- **Page:** summary header (photo, name, status, badges, current situation as of turn N) → Appearance → Story → Identity → Mechanics (Game only, "Campaign stats" on the Starting Character) → Notes. Section-level Edit (D-R4). Identity holds the **Available as point of view** checkbox (locked on for the Starting Character).
- The Starting Character is listed first; there is no "Main" filter (D-R2). Pin is hidden while a character is the POV and shown otherwise; the Starting Character never offers Ignore (D-R5). Overflow menu: Merge, Remove/Restore, Add to world draft, Undo merge, Ignore — each hidden for the Starting Character where §7.5 forbids it. Tracking failures as a banner with the untracked turn range and Retry.
- **One write router** in `client-core` maps `(character, path)` to a request. Until Phase 8 it hides the two storage authorities; Undo (B8), fences, 409 *Compare latest*, dirty tracking and the navigation guard live in the router/controller so every character behaves the same.

### 7.4 Automatic matching and review

**Matching rules (server, versioned and frozen per admission like ADR 0041):**

- **Confident → attach automatically:** exact unique name or alias match (`unique_name`), *plus* new rules for a **unique partial name** (a first or last name token that matches exactly one known character and no other candidate in the passage) and a **unique alias learned from an earlier accepted attachment**. Partial-name matching is on by default from its first release (D-R8); the labelled fixture set is used to measure it, not to gate it. Each attachment keeps its evidence and is undoable (detach).
- **Uncertain → review with a suggestion:** ambiguous names, model-declined matches, and partial names with more than one candidate. The server returns a ranked suggested target and the reason.
- **Not a character → filtered:** role nouns and kinship or relational phrases ("your father", "the manager", "a guard") are not admitted as new identities. They may still record a mention when they resolve to a known character by alias. A user's *Not a character* answer becomes a per-campaign rule, listed and removable in that campaign's matching settings (D-R10).
- Policy changes ship as a new identity policy and prompt identifier; old admissions replay unchanged. Ambiguity is still never auto-merged (ADR 0041).

**Review experience (both apps):**

- **Matched automatically** feed in the Characters workspace: recent automatic attachments with the quote, the target and one-click *Not this person* (detach → back to review).
- **Needs attention** grouped by likely person: duplicates of one name are one group; each group shows its quotes and a pre-selected answer (*Same as {name}* / *New character* / *Not a character*). *Accept all suggestions* and per-group accept/dismiss; one item at a time remains available.
- Creating a new character from review opens the shared editor in create mode, pre-filled from evidence.
- Counts come from one server read so list, badge and pass progress always agree (#222).
- Dismissals and restores keep ADR 0044 semantics.

**Settings:** one *Character tracking and matching* section per campaign (tracking level D24, matching: *Automatic when confident* / *Always ask*), with installation flags as a ceiling and the reason shown when an option is unavailable (D32). Default for new campaigns: *Automatic when confident*. Existing campaigns are switched to it on upgrade (D-R9); the switch affects admissions after the upgrade only, because frozen admissions keep their captured policy (ADR 0041). The upgrade notice and the campaign setting say so, and *Always ask* remains one click away.

### 7.5 Server rules for the Starting Character

Replace the blanket `cast_protagonist_read_only` with field- and action-level rules:

- Allowed: state Observations, State Edits and their Undo, Retraction of its Observations, decisions on its profile edit proposals, status, photo, Flesh out acceptance, and being the *target* of an automatic or reviewed match (a passage that names it records a mention or a state Observation).
- Refused with `cast_starting_character_fixed`: Remove, Merge (either side), Ignore, Promote, identity reassignment, detach of its identity.
- Stable fields route to the profile authority (facade) until Phase 8.

Readers for any new journal shape ship before writers (D50 rollback boundaries).

### 7.6 Point-of-View eligibility and selector

**Eligibility (D-R12 to D-R15).**

- Every character has **Available as point of view**. It is a world roster field authored in the world editor, copied into the campaign when the character is seeded, and editable on the character's campaign page. Discovered and Added Characters start unchecked.
- The Starting Character is always eligible: its checkbox is shown checked and locked, so the player can always switch back.
- A character marked eligible can be chosen unless it is removed or merged away. Dead, missing or departed characters stay selectable with their status shown (D49: a dead POV still gets its POV block; ending the story is the player's call).

**Selector (D-R3).**

- In Storyteller campaigns, the story viewer shows a **Point of view** selector beside the Story Direction input in both apps. It lists the eligible characters (photo or initials, name, status) and shows who is POV now.
- The list updates as the cast changes: characters appear when checked, and disappear when removed or merged.
- Its value defaults to the latest accepted turn's POV id (null means the Starting Character, ADR 0046). The player may change it before any turn. The choice is sent with the turn submission, frozen into the generation job, and written to `turns.pov_character_id` at commit. No mutable campaign pointer is added, as ADR 0046 requires.
- The provider is told who the POV is without the player writing it: the POV block (D10) names the chosen character and carries its current situation, and "you"/"your" resolve to it (D41). A switch also adds a one-line note to the turn's context ("Point of view changes to {name}.") so the narrator handles the transition.
- Game mode hides the selector; POV stays the Starting Character until per-character stats exist (D14).
- Rewind and branch keep each turn's recorded id; after a rewind the selector defaults to the new latest turn's id.

**Persistence.** *Available as point of view* is a new additive field on world roster entries (world content schema stays v6, as ADR 0042 did for `campaignUse`) and on cast characters (new cast journal value). The submitted POV id is new job input. Each follows D50: readers ship before any writer, and the first writer is a rollback boundary.

### 7.7 Copy

Badges **Started as** and **Point of view**; checkbox **Available as point of view**; world groups **Can start as**, **Starts in the story**, **Available to the story**; review answers **Same as {name}**, **New character**, **Not a character**. Editor copy stops saying "main character". ADR 0042 adapters wording and D28's "UI may keep 'Main character'" are amended in Phase 0.

## 8. Decisions (2026-12-02)

| # | Decision | Source |
| --- | --- | --- |
| D-R1 | Move the Starting Character's stable profile from `campaign.character_profile` into the cast journal, as the **last** phase, behind a write facade until then. | User |
| D-R2 | Drop the "Main" filter; list the Starting Character first. | User |
| D-R3 | Build POV switching in this redesign as a **selector of eligible characters in the story viewer**, Storyteller mode only, changeable as the story progresses. Supersedes D8. No *Make point of view* action on the character page. | User |
| D-R4 | **Per-section Edit** on the character page, keeping per-path save routing, Undo and fences inside each section. | User |
| D-R5 | Pin hidden while a character is the POV, shown otherwise; the Starting Character never offers Ignore. | User |
| D-R6 | Campaign stats show on the Starting Character's page in Game mode, labelled "Campaign stats". | User |
| D-R7 | Nexus first in each phase; web-next follows in the same release train. | User |
| D-R8 | Unique partial-name matching attaches **automatically from its first release**, undoably. The fixture set measures it; it does not gate it. | User |
| D-R9 | Existing campaigns are **switched** to *Automatic when confident* on upgrade, for admissions after the upgrade only. | User |
| D-R10 | *Not a character* answers become a per-campaign rule, visible and removable in matching settings. | User |
| D-R11 | A *Can start as* world character with only a name may be published, with a warning. | User |
| D-R12 | POV eligibility is an explicit **Available as point of view** checkbox in the character editor. Supersedes D19. The chosen POV is identified to the provider without the player writing it. | User |
| D-R13 | The Starting Character is always eligible (checkbox locked on). | User |
| D-R14 | World authors set the checkbox in the world editor; it is the campaign default when the character is seeded and can be changed in the campaign. | User |
| D-R15 | Eligible characters are selectable unless removed or merged away; dead, missing and departed stay selectable with status shown. | User |

## 9. Phased plan

Each phase gets its own implementation plan in `docs/superpowers/plans/`, test-first, with review.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| **0. Record** | ADR 0047 (one campaign editor; supersedes the tracking design's §4 non-goal, D8 and D19; amends ADR 0042 adapters and D28 copy). ADR 0048 (matching policy v3: partial names, learned aliases, non-character rules, existing-campaign switch). ADR 0049 (POV eligibility and per-turn selection; extends ADR 0046). Update `CONTEXT.md` (Point-of-View Character is chosen from eligible characters) and the tracking brief. | ADRs accepted; this brief Approved. |
| **1. Shared model** | `client-core`: `fieldPolicy`, `world` / `campaign` contexts, write router over both endpoints, unified sheet builder (drop `protagonist` / `main` branches in `sheet.ts`, `sheet-changes.ts`, `editor-model.ts`, `roster-presentation.ts`), shared section components. | Policy table tests for 4 origins × 2 Play Modes × 2 hosts; existing sheet, Undo and conflict tests unchanged in behaviour. |
| **2. Readers** | Parse, carry, archive, branch and import *Available as point of view* (world roster and cast) and the submitted POV id in job input. No writers. | Archive round-trip and System Archive tests; rollback runbook entry. |
| **3. World editor** | Grouped roster and per-group Add in Nexus (off the legacy dialog) and web-next; mechanics only for playable; POV checkbox (first writer of the world field); publish validation and thin-profile warning. | One-step Add for each group; campaign creation selector and starting-cast ticks behave exactly as before (regression tests). |
| **4. Campaign editor, Nexus** | Characters from the story view; cards; read-first page; section Edit; overflow menu; POV checkbox; tracking banner. Remove `mountMainCharacterWorkspace` and `editCharacterProfileDialog` once the router covers their saves (Organize included). | No second editor reachable; journeys for all four origins; 390 / 1366 / 200 % zoom screenshots. |
| **5. Campaign editor, web-next** | Same page in the web-next design system; folio *Character* becomes a link; Characters out of Campaign Tools. | Parity checklist against Phase 4. |
| **6. Matching and review** | 6a server: field/action rules (§7.5), matching policy v3 behind a frozen identifier, partial names on, suggested targets, non-character rules, single count read, existing-campaign switch. 6b UI (Nexus, then web-next): Matched automatically feed, grouped Needs attention, bulk accept, create-from-review in the shared editor, per-campaign settings. Lands with or after tracking R1. | Every automatic attachment undoable; fixture metrics reported (review items per turn, wrong attachments); integration tests per action × origin. |
| **7. POV selector** | Story-viewer selector (Nexus, then web-next); POV id in turn submission and job freeze; commit writes `turns.pov_character_id`; POV block and switch note in context; Game mode hides it. Requires tracking R1's POV-aware context (D10). | A switched turn's prompt names the chosen POV; rewind and branch keep recorded ids; Storyteller prompts still carry no game data (D16 tests). |
| **8. Consolidate authority** | Starting Character profile into the cast journal (D-R1); migrate readers (prompt, mechanics, archives, branch, transfer); old route as a facade for one release. | Archive round-trip, branch and System Archive tests; rehearsed rollback. |
| **9. R2–R4 slots** | Flesh out, photos, Auto toggles, status behaviour land in their reserved slots as each tracking writer release ships. | Covered by those plans. |

Phase 1 and the presentation parts of Phases 3–5 need no new persisted formats and can start before tracking R1. The POV checkbox writers wait for Phase 2 readers to be deployed. Phases 6a and 7 change Starting Character write rules, admission policy and job input, so they land with or after R1.

## 10. Risks

- **Hotspots:** `apps/web-next/src/story-player-page.ts`, `services/api/src/server.ts`, `tests/unit/web-next-story-page.test.ts`, `tests/unit/story-player-ui.test.ts`, `packages/database/src/campaign-cast-repository.ts`. Run `get_risk` before each phase touches them.
- **Legacy DOM:** `mountMainCharacterWorkspace` and the `nexus.js` world dialog move controls in legacy markup; removing them must keep the generation-lock and recheck controls (`characterStatus`, `recheckCampaignCharacterGeneration`).
- **Two authorities until Phase 8:** a Starting Character section may mix profile-revision and cast-revision fields; the router must split or refuse a save spanning both.
- **Wrong automatic matches** are worse than extra review. Partial-name matching is on from its first release (D-R8), so detach must be prominent in the Matched automatically feed and fixture metrics watched after release.
- **World roster compatibility:** grouping is presentation over `campaignUse` / `startingCastDefault`; no schema change, so older readers and archives are unaffected.
- **Copy drift:** several suites assert "main character" strings; update deliberately.
